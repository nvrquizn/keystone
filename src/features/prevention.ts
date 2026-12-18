import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, Events, PermissionFlagsBits as P, type Client, type Guild, type Message, type TextChannel } from "discord.js";
import type { GuildSettings } from "../storage/schema.js";
import { getGuildSettings, updateGuildSettings } from "../storage/settings.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { getPolicy, memberHasScope } from "../lib/permissions.js";
import { activeAt, detectContext, detectEvasion, suggestedSlowmode, type ContextMessage, type ContextRule, type RuleMode } from "./prevention-core.js";

export type Redirection={id:string; channelId:string; targetId?:string; moderatorId:string; instruction:string; messageUrl:string; issued:number; expires:number};
const redirectsDefault:Record<string,Redirection[]>={};
const ttl=30*86400_000;
export async function saveRedirection(guildId:string,record:Redirection) {
  await updateJson("redirections",redirectsDefault,d=>{d[guildId]=[...(d[guildId]??[]).filter(r=>r.expires>Date.now()-ttl),record];});
}
export async function activeRedirections(guildId:string, channelId:string, userId?:string, now=Date.now()) {
  return ((await readJson("redirections",redirectsDefault))[guildId]??[]).filter(r=>r.channelId===channelId&&activeAt(r.issued,r.expires,now)&&(!r.targetId||!userId||r.targetId===userId));
}
// A destination approval never grants Discord permissions or command scopes.
export function isPublicViewerRole(settings:GuildSettings,roleId:string,guildId:string):boolean {
  const publicRoles=new Set([guildId,...settings.selfRoles,...settings.leveling.tiers.map(t=>t.roleId)]);
  // Include roles reachable through mappings from known publicly obtainable roles.
  for(let changed=true;changed;){
    changed=false;
    for(const m of settings.roleMappings) if(publicRoles.has(m.triggerRoleId)&&!publicRoles.has(m.targetRoleId)){
      publicRoles.add(m.targetRoleId);changed=true;
    }
  }
  return publicRoles.has(roleId);
}
export function isApprovedViewerRole(settings:GuildSettings,channelId:string,roleId:string,guildId:string):boolean {
  return !isPublicViewerRole(settings,roleId,guildId) &&
    (settings.tickets.staffRoleIds.includes(roleId) || (settings.prevention.viewerRoles[channelId]??[]).includes(roleId));
}
// Never fall back to a public log. Reject explicit non-staff grants.
export async function inspectStaffChannel(guild:Guild,id?:string):Promise<{channel:TextChannel|null;problems:string[]}> {
  if (!id) return {channel:null,problems:["No destination configured."]};
  const channel=await guild.channels.fetch(id).catch(()=>null);
  if(channel?.type!==ChannelType.GuildText) return {channel:null,problems:["Select an accessible server text channel."]};
  const problems:string[]=[];
  if(channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)!==false)
    problems.push("@everyone can view this channel. Deny View Channel for @everyone.");
  const [policy,settings]=await Promise.all([getPolicy(guild.id),getGuildSettings(guild.id)]);
  for(const ow of channel.permissionOverwrites.cache.values()){
    if(!ow.allow.has(P.ViewChannel)||ow.id===guild.id) continue;
    if(ow.type===0){
      const role=guild.roles.cache.get(ow.id);
      if(!role){problems.push(`Unknown role (ID: ${ow.id}) has View Channel allowed.`);continue;}
      const label=`Role **${role.name}** (${role.id})`;
      if(isPublicViewerRole(settings,ow.id,guild.id)){
        problems.push(`${label} is obtainable through a public role, self-role or level tier. Remove its View Channel grant.`);continue;
      }
      if(!(role.permissions.has(P.Administrator)||policy.roles[ow.id]?.includes("moderation.all")||(!policy.configured&&role.permissions.has(P.ModerateMembers))||guild.members.me?.roles.cache.has(ow.id)&&role.managed||isApprovedViewerRole(settings,channel.id,ow.id,guild.id)))
        problems.push(`${label} has View Channel allowed but is not recognised as staff. If it is genuinely staff-only, use /prevention viewer to approve it for this channel.`);
    } else if(ow.id!==guild.client.user.id&&ow.id!==guild.ownerId){
      const member=await guild.members.fetch(ow.id).catch(()=>null);
      if(!member||!(await memberHasScope(member,"moderation.all")))
        problems.push(`Member ${member?.user.tag??ow.id} (${ow.id}) has an individual View Channel grant and is not an authorised moderator.`);
    }
  }
  const bot=guild.members.me;
  if(!bot||!channel.permissionsFor(bot)?.has([P.ViewChannel,P.SendMessages,P.EmbedLinks,P.AttachFiles]))
    problems.push("Keystone needs View Channel, Send Messages, Embed Links and Attach Files in this channel.");
  return {channel:problems.length?null:channel,problems};
}
export async function privateStaffChannel(guild:Guild,id?:string):Promise<TextChannel|null> {
  return (await inspectStaffChannel(guild,id)).channel;
}
type Flag={id:string; rule:string; mode:RuleMode; targetId:string; channelId:string; messageId:string; at:number; review?:string; reviewer?:string};
const emptyFlags:Record<string,Flag[]>={};
export async function flagStats(guildId:string){return ((await readJson("prevention-flags",emptyFlags))[guildId]??[]).filter(f=>Date.now()-f.at<ttl);}
const lastFlag=new Map<string,number>();
export async function flagMessage(message:Message,rule:string,mode:RuleMode,context:ContextMessage[]=[]):Promise<void>{
  if(!message.guild||!["shadow","flag"].includes(mode)) return;
  const guild=message.guild;
  const key=guild.id+":"+message.author.id+":"+message.channelId+":"+rule, now=Date.now();
  if((lastFlag.get(key)??0)+20_000>now) return;
  lastFlag.set(key,now);
  if(lastFlag.size>10000) for(const [k,v] of lastFlag) if(now-v>20_000) lastFlag.delete(k);
  const flag:Flag={id:crypto.randomUUID(),rule,mode,targetId:message.author.id,channelId:message.channelId,messageId:message.id,at:now};
  await updateJson("prevention-flags",emptyFlags,d=>{d[guild.id]=[...(d[guild.id]??[]).filter(f=>now-f.at<ttl).slice(-9999),flag];});
  if(mode==="shadow") return;
  const chan=await privateStaffChannel(guild,(await getGuildSettings(guild.id)).prevention.flagsChannelId);
  if(!chan) return;
  const redirects=await activeRedirections(guild.id,message.channelId,message.author.id,now);
  const e=new EmbedBuilder().setColor(0xe7b85c).setTitle("Potential misconduct — staff review required")
    .setDescription("A rule matched; this is not a finding of misconduct. No disciplinary action was taken.")
    .addFields({name:"Rule",value:rule},{name:"Member",value:`${message.author.tag} (${message.author.id})`},{name:"Message",value:`[Jump to message](${message.url})\n${message.content.slice(0,850)||"[No text]"}`},{name:"Recent context",value:context.slice(-5).map(c=>`<@${c.authorId}>: ${c.content.slice(0,150)}`).join("\n").slice(0,1024)||"Unavailable"})
    .setFooter({text:flag.id}).setTimestamp(now);
  if(redirects.length)e.addFields({name:"Active redirection (not proof of receipt)",value:redirects.slice(-3).map(r=>`[Instruction](${r.messageUrl}) — ${r.instruction.slice(0,180)}`).join("\n").slice(0,1024)});
  await chan.send({embeds:[e],allowedMentions:{parse:[]},components:[new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId("prevention:review:"+flag.id).setLabel("Reviewed").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("prevention:dismiss:"+flag.id).setLabel("Dismiss").setStyle(ButtonStyle.Secondary))]}).catch(e=>console.error("[prevention] flag delivery",e));
}
const recent=new Map<string,ContextMessage[]>();
const flow=new Map<string,number[]>();
type Lease={guildId:string;channelId:string;baseline:number;applied:number;changed:number};
const noLeases:Record<string,Lease>={};
const busy=new Set<string>();
export async function disableAdaptive(guildId:string,channelId:string){
  await updateGuildSettings(guildId,s=>{delete s.prevention.adaptive[channelId];});
}
async function tickAdaptive(client:Client){
  const leases=await readJson("adaptive-slowmode",noLeases);
  for(const guild of client.guilds.cache.values()){
    const settings=await getGuildSettings(guild.id);
    const ids=new Set([...Object.keys(settings.prevention.adaptive),...Object.values(leases).filter(l=>l.guildId===guild.id).map(l=>l.channelId)]);
    for(const id of ids){
      const key=guild.id+":"+id;if(busy.has(key))continue;busy.add(key);
      try{
        const ch=await guild.channels.fetch(id).catch(()=>null);
        if(ch?.type!==ChannelType.GuildText)continue;
        const now=Date.now(),lease=leases[key], enabled=settings.prevention.adaptive[id];
        if(lease&&ch.rateLimitPerUser!==lease.applied){
          // Manual change wins. Do not restore stale values.
          await disableAdaptive(guild.id,id);
          await updateJson("adaptive-slowmode",noLeases,d=>{delete d[key]});continue;
        }
        const count=(flow.get(key)??[]).filter(t=>now-t<30_000).length;
        const baseline=lease?.baseline??ch.rateLimitPerUser;
        const target=Math.max(baseline,enabled?suggestedSlowmode(count,enabled.thresholds):0);
        if(target===ch.rateLimitPerUser)continue;
        if(lease&&enabled&&target<lease.applied&&now-lease.changed<90_000)continue;
        if(lease&&enabled&&now-lease.changed<30_000)continue;
        const next:Lease={guildId:guild.id,channelId:id,baseline,applied:target,changed:now};
        await updateJson("adaptive-slowmode",noLeases,d=>{d[key]=next});
        try{await ch.setRateLimitPerUser(target,"Keystone adaptive slowmode");}
        catch(error){await updateJson("adaptive-slowmode",noLeases,d=>{if(lease)d[key]=lease;else delete d[key]});throw error;}
        if(target===baseline)await updateJson("adaptive-slowmode",noLeases,d=>{delete d[key]});
      }catch(error){console.error("[adaptive slowmode]",error);}finally{busy.delete(key);}
    }
  }
}
export async function setManualSlowmode(channel:TextChannel,seconds:number,reason:string){
  const key=channel.guild.id+":"+channel.id;
  if(busy.has(key))throw new Error("Adaptive slowmode is updating; retry in a moment.");
  busy.add(key);
  try{await channel.setRateLimitPerUser(seconds,reason);await disableAdaptive(channel.guild.id,channel.id);
    await updateJson("adaptive-slowmode",noLeases,d=>{delete d[key]});
  }finally{busy.delete(key);}
}
export function registerPrevention(client:Client){
  client.on(Events.MessageCreate, message=>{void (async()=>{
    if(!message.guild||message.author.bot||!message.member)return;
    const key=message.guild.id+":"+message.channelId,now=Date.now(),settings=await getGuildSettings(message.guild.id);
    if(settings.prevention.adaptive[message.channelId]){
      const times=(flow.get(key)??[]).filter(t=>now-t<30_000);times.push(now);flow.set(key,times.slice(-1000));
    }
    // Explicit opt-in includes verified-member chat even if @everyone cannot view it.
    // Never scan ticket channels or configured log/report destinations.
    if(!settings.prevention.flagsChannelId||!settings.prevention.contextChannels.includes(message.channelId)||message.channel.type!==ChannelType.GuildText||message.channel.topic?.startsWith("FERAL ticket owner:")||Object.values(settings.logs).includes(message.channelId)||[settings.prevention.flagsChannelId,settings.prevention.reportsChannelId].includes(message.channelId))return;
    const context=(recent.get(key)??[]).filter(c=>now-c.at<120_000);
    recent.set(key,[...context,{authorId:message.author.id,content:message.content.slice(0,1000),at:now}].slice(-12));
    const matches=detectContext(message.content,context,message.author.id);
    if(detectEvasion(message.content,settings.automod.blockedTerms))matches.push("evasion");
    for(const rule of matches){
      const mode=settings.prevention.modes[rule as ContextRule]??"shadow";
      if(mode==="shadow"||mode==="flag")await flagMessage(message,rule,mode,context);
    }
  })().catch(e=>console.error("[prevention]",e));});
  client.once(Events.ClientReady,()=>{let running=false;const run=async()=>{if(running)return;running=true;try{await tickAdaptive(client);}catch(e){console.error("[adaptive worker]",e);}finally{running=false;}};void run();setInterval(()=>{void run();const now=Date.now();for(const [k,v] of recent)if(!v.some(e=>now-e.at<120_000))recent.delete(k);for(const [k,v] of flow)if(!v.some(e=>now-e<30_000))flow.delete(k);},15_000).unref();});
  client.on(Events.InteractionCreate,i=>{void(async()=>{
    if(!i.isButton()||!i.inCachedGuild()||!i.customId.startsWith("prevention:"))return;
    if(!(await memberHasScope(i.member,"moderation.all")))return void await i.reply({content:"Staff permission required.",ephemeral:true});
    const [,action,id]=i.customId.split(":");if(!id||!["review","dismiss"].includes(action??""))return;
    let changed=false;await updateJson("prevention-flags",emptyFlags,d=>{const flag=d[i.guildId]?.find(f=>f.id===id);if(flag&&!flag.review){flag.review=action;flag.reviewer=i.user.id;changed=true;}});
    if(!changed)return void await i.reply({content:"Already reviewed or expired.",ephemeral:true});
    await i.update({components:[],content:`${action==="dismiss"?"Dismissed":"Reviewed"} by <@${i.user.id}>. No automatic disciplinary action.`,allowedMentions:{parse:[]}});
  })().catch(e=>console.error("[prevention review]",e));});
}
