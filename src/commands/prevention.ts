import { ChannelType, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { requireOwner, hasScope, canTarget } from "../lib/permissions.js";
import { getGuildSettings, updateGuildSettings } from "../storage/settings.js";
import { contextualRules, type ContextRule, type RuleMode } from "../features/prevention-core.js";
import { activeRedirections, disableAdaptive, flagStats, inspectStaffChannel, isPublicViewerRole, privateStaffChannel, saveRedirection } from "../features/prevention.js";
import { recordAction } from "../features/moderation-workflow.js";
const rules=[...contextualRules,"blocked-term","spam"] as const;
export const preventionCommand:BotCommand={
 data:new SlashCommandBuilder().setName("prevention").setDescription("Configure preventative moderation.").setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
 .addSubcommand(s=>s.setName("destination").setDescription("Set a private staff channel for reports or flags")
  .addStringOption(o=>o.setName("type").setDescription("Destination").setRequired(true).addChoices({name:"Reports",value:"reports"},{name:"Contextual flags",value:"flags"}))
  .addChannelOption(o=>o.setName("channel").setDescription("Private staff-only channel").addChannelTypes(ChannelType.GuildText).setRequired(true)))
 .addSubcommand(s=>s.setName("viewer").setDescription("Approve or remove an existing staff-only role grant for one destination")
  .addChannelOption(o=>o.setName("channel").setDescription("Private staff-only channel").addChannelTypes(ChannelType.GuildText).setRequired(true))
  .addRoleOption(o=>o.setName("role").setDescription("Role already restricted to trusted staff").setRequired(true))
  .addBooleanOption(o=>o.setName("allowed").setDescription("Approve this existing viewer role").setRequired(true)))
 .addSubcommand(s=>s.setName("mode").setDescription("Configure an individual detection rule")
  .addStringOption(o=>o.setName("rule").setDescription("Detection rule").setRequired(true).addChoices(...rules.map(r=>({name:r,value:r}))))
  .addStringOption(o=>o.setName("mode").setDescription("Mode; contextual rules cannot enforce").setRequired(true).addChoices(...["disabled","shadow","flag","enforce"].map(r=>({name:r,value:r})))))
 .addSubcommand(s=>s.setName("monitor").setDescription("Opt a community text channel into contextual detection")
  .addChannelOption(o=>o.setName("channel").setDescription("Community text channel").addChannelTypes(ChannelType.GuildText).setRequired(true))
  .addBooleanOption(o=>o.setName("enabled").setDescription("Monitor this channel").setRequired(true)))
 .addSubcommand(s=>s.setName("adaptive").setDescription("Configure adaptive slowmode for a public channel")
  .addChannelOption(o=>o.setName("channel").setDescription("Public text channel").addChannelTypes(ChannelType.GuildText).setRequired(true))
  .addBooleanOption(o=>o.setName("enabled").setDescription("Enable adaptive slowmode").setRequired(true))
  .addIntegerOption(o=>o.setName("threshold-5").setDescription("Messages in 30s for 5s delay (default 30)").setMinValue(5).setMaxValue(999))
  .addIntegerOption(o=>o.setName("threshold-10").setDescription("10s delay (default 60)").setMinValue(6).setMaxValue(1000))
  .addIntegerOption(o=>o.setName("threshold-15").setDescription("15s delay (default 100)").setMinValue(7).setMaxValue(1000))
  .addIntegerOption(o=>o.setName("threshold-30").setDescription("30s delay (default 150)").setMinValue(8).setMaxValue(1000)))
 .addSubcommand(s=>s.setName("logging").setDescription("Toggle consolidated event logging").addBooleanOption(o=>o.setName("enabled").setDescription("Enabled").setRequired(true)))
 .addSubcommand(s=>s.setName("duplicates").setDescription("Check overlapping ticket categories").addBooleanOption(o=>o.setName("enabled").setDescription("Enabled").setRequired(true)))
 .addSubcommand(s=>s.setName("samples").setDescription("Review recent shadow/flag detections privately")
  .addStringOption(o=>o.setName("rule").setDescription("Optional rule filter").addChoices(...rules.map(r=>({name:r,value:r})))))
 .addSubcommand(s=>s.setName("status").setDescription("View settings and recent detection counts")),
 async execute(i){
  if(!i.inCachedGuild()||!(await requireOwner(i)))return;
  await i.deferReply({ephemeral:true});
  const sub=i.options.getSubcommand(), gid=i.guildId;
  if(sub==="destination"){
    const type=i.options.getString("type",true),ch=i.options.getChannel("channel",true);
    const inspection=await inspectStaffChannel(i.guild,ch.id);
    if(!inspection.channel)return void await i.editReply({content:("Cannot configure this destination:\n"+inspection.problems.map(p=>"- "+p).join("\n")).slice(0,1950),allowedMentions:{parse:[]}});
    await updateGuildSettings(gid,s=>{if(type==="reports")s.prevention.reportsChannelId=ch.id;else s.prevention.flagsChannelId=ch.id;});
    return void await i.editReply(`${type} destination set to <#${ch.id}>.`);
  }
  if(sub==="viewer"){
    const ch=i.options.getChannel("channel",true),role=i.options.getRole("role",true),allowed=i.options.getBoolean("allowed",true);
    if(allowed){
      const channel=await i.guild.channels.fetch(ch.id).catch(()=>null),settings=await getGuildSettings(gid);
      if(channel?.type!==ChannelType.GuildText||channel.permissionsFor(i.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)!==false)
        return void await i.editReply("Select a private text channel with @everyone denied View Channel.");
      if(role.id===gid||isPublicViewerRole(settings,role.id,gid))return void await i.editReply("Cannot approve @everyone, a self-role, a level tier or a role mapped from a publicly obtainable role.");
      if(!channel.permissionOverwrites.cache.get(role.id)?.allow.has(PermissionFlagsBits.ViewChannel))
        return void await i.editReply("This role must already have an explicit View Channel grant. This command never adds Discord permissions.");
    }
    await updateGuildSettings(gid,s=>{
      const ids=s.prevention.viewerRoles[ch.id]??[];
      const next=allowed?[...new Set([...ids,role.id])]:ids.filter(id=>id!==role.id);
      if(next.length)s.prevention.viewerRoles[ch.id]=next;else delete s.prevention.viewerRoles[ch.id];
    });
    return void await i.editReply({content:`${allowed?"Approved":"Removed additional approval for"} <@&${role.id}> in <#${ch.id}>. No Discord permissions or moderation scopes were changed. ${allowed?"Retry /prevention destination.":"Existing moderator or ticket-staff authorisations are unaffected."}`,allowedMentions:{parse:[]}});
  }
  if(sub==="mode"){
    const rule=i.options.getString("rule",true) as ContextRule|"blocked-term"|"spam",mode=i.options.getString("mode",true) as RuleMode;
    if(mode==="enforce"&&rule!=="blocked-term"&&rule!=="spam")return void await i.editReply("Contextual rules are review-only. Use shadow or flag.");
    if(mode==="flag" && !(await privateStaffChannel(i.guild,(await getGuildSettings(gid)).prevention.flagsChannelId)))return void await i.editReply("Configure a private flags destination first.");
    await updateGuildSettings(gid,s=>{s.prevention.modes[rule]=mode;});return void await i.editReply(`${rule}: ${mode}.`);
  }
  if(sub==="monitor"){
    const ch=i.options.getChannel("channel",true),enabled=i.options.getBoolean("enabled",true),settings=await getGuildSettings(gid);
    const channel=await i.guild.channels.fetch(ch.id);
    if(channel?.type!==ChannelType.GuildText||channel.topic?.startsWith("FERAL ticket owner:")||Object.values(settings.logs).includes(ch.id)||[settings.prevention.flagsChannelId,settings.prevention.reportsChannelId].includes(ch.id))return void await i.editReply("Select a community discussion channel, not a ticket or log.");
    await updateGuildSettings(gid,s=>{s.prevention.contextChannels=enabled?[...new Set([...s.prevention.contextChannels,ch.id])]:s.prevention.contextChannels.filter(id=>id!==ch.id);});
    return void await i.editReply(`Contextual detection ${enabled?"enabled":"disabled"} in <#${ch.id}>. Configure a private flags destination and review shadow samples before enabling flags.`);
  }
  if(sub==="adaptive"){
    const ch=i.options.getChannel("channel",true),enabled=i.options.getBoolean("enabled",true);
    const channel=await i.guild.channels.fetch(ch.id);
    if(channel?.type!==ChannelType.GuildText||channel.topic?.startsWith("FERAL ticket owner:"))return void await i.editReply("Choose a community text channel, not a ticket.");
    if(!enabled){await disableAdaptive(gid,ch.id);return void await i.editReply("Adaptive slowmode disabled; Keystone will restore its previous baseline if it still owns the active slowmode.");}
    const thresholds=[5,10,15,30].map((n,j)=>i.options.getInteger("threshold-"+n)??[30,60,100,150][j]!);
    if(thresholds.some((n,j)=>j>0&&n<=thresholds[j-1]!))return void await i.editReply("Thresholds must be strictly increasing.");
    await updateGuildSettings(gid,s=>{s.prevention.adaptive[ch.id]={thresholds};});
    return void await i.editReply(`Adaptive slowmode enabled in <#${ch.id}>. Thresholds: ${thresholds.join(", ")} messages per 30 seconds. Manual changes take precedence.`);
  }
  if(sub==="logging"||sub==="duplicates"){
    const enabled=i.options.getBoolean("enabled",true);await updateGuildSettings(gid,s=>{if(sub==="logging")s.prevention.consolidateLogs=enabled;else s.prevention.duplicateTickets=enabled;});
    return void await i.editReply(`${sub}: ${enabled?"enabled":"disabled"}.`);
  }
  const s=(await getGuildSettings(gid)).prevention,f=await flagStats(gid);
  if(sub==="samples"){
    const rule=i.options.getString("rule");
    const selected=f.filter(x=>!rule||x.rule===rule).slice(-10).reverse();
    return void await i.editReply({content:selected.map(x=>`${x.mode} · ${x.rule} · <@${x.targetId}> — [Message](https://discord.com/channels/${gid}/${x.channelId}/${x.messageId}) <t:${Math.floor(x.at/1000)}:R>${x.review?" · "+x.review:""}`).join("\n").slice(0,1900)||"No matching detections.",allowedMentions:{parse:[]}});
  }
  const summary=rules.map(r=>`${r}: ${s.modes[r]??(r==="blocked-term"||r==="spam"?"enforce":"shadow")} — ${f.filter(x=>x.rule===r&&x.mode==="shadow").length} shadow, ${f.filter(x=>x.rule===r&&x.mode==="flag"&&!x.review).length} pending`);
  await i.editReply({content:[`Reports: ${s.reportsChannelId?`<#${s.reportsChannelId}>`:"not configured"}; flags: ${s.flagsChannelId?`<#${s.flagsChannelId}>`:"not configured"}`,`Monitored channels: ${s.contextChannels.map(id=>`<#${id}>`).join(", ")||"none"}`,`Adaptive channels: ${Object.keys(s.adaptive).map(id=>`<#${id}>`).join(", ")||"none"}`,`Consolidated logs: ${s.consolidateLogs}; duplicate checks: ${s.duplicateTickets}`,"Detection counts (retained up to 30 days):",...summary].join("\n").slice(0,1900),allowedMentions:{parse:[]}});
 }
};
export const redirectCommand:BotCommand={
 data:new SlashCommandBuilder().setName("redirect").setDescription("Document a moderator instruction (not a formal warning).").setDefaultMemberPermissions(null)
 .addStringOption(o=>o.setName("instruction").setDescription("Instruction for the member or channel").setRequired(true).setMaxLength(1000))
 .addUserOption(o=>o.setName("user").setDescription("Omit for a channel-wide instruction"))
 .addChannelOption(o=>o.setName("channel").setDescription("Defaults to current text channel").addChannelTypes(ChannelType.GuildText))
 .addIntegerOption(o=>o.setName("minutes").setDescription("Monitoring window (default 30)").setMinValue(1).setMaxValue(120)),
 async execute(i){
  if(!i.inCachedGuild()||!(await hasScope(i,"moderation.all")))return void await i.reply({content:"Moderator permission required.",ephemeral:true});
  const target=i.options.getUser("user"),ch=i.options.getChannel("channel")??i.channel;
  if(ch?.type!==ChannelType.GuildText||target&&!(await canTarget(i,target.id)))return void await i.reply({content:"Invalid channel or target.",ephemeral:true});
  if(!ch.permissionsFor(i.member)?.has(PermissionFlagsBits.ViewChannel))return void await i.reply({content:"You cannot access that channel.",ephemeral:true});
  await i.deferReply({ephemeral:true});
  const instruction=i.options.getString("instruction",true),issued=Date.now(),expires=issued+(i.options.getInteger("minutes")??30)*60_000;
  const m=await ch.send({content:`${target?`<@${target.id}> `:""}**Moderator instruction:** ${instruction}\n— <@${i.user.id}>`,allowedMentions:{parse:[],users:target?[target.id]:[]}});
  const id=crypto.randomUUID();await saveRedirection(i.guildId,{id,channelId:ch.id,targetId:target?.id,moderatorId:i.user.id,instruction,messageUrl:m.url,issued,expires});
  await recordAction(i.guildId,{actorId:i.user.id,targetId:target?.id,action:"redirection",reason:instruction,outcome:"succeeded",incident:m.id,expiresAt:expires},id);
  await i.editReply(`Instruction recorded: ${m.url}. Monitoring expires <t:${Math.floor(expires/1000)}:R>. This does not count as a warning.`);
 }
};
export const redirectionsCommand:BotCommand={
 data:new SlashCommandBuilder().setName("redirections").setDescription("View active moderator instructions in a channel.").setDefaultMemberPermissions(null)
 .addChannelOption(o=>o.setName("channel").setDescription("Text channel").addChannelTypes(ChannelType.GuildText))
 .addUserOption(o=>o.setName("user").setDescription("Only instructions applicable to this member")),
 async execute(i){if(!i.inCachedGuild()||!(await hasScope(i,"moderation.all")))return void await i.reply({content:"Moderator permission required.",ephemeral:true});const channel=i.options.getChannel("channel")??i.channel;if(!channel||!("permissionsFor" in channel)||!channel.permissionsFor(i.member)?.has(PermissionFlagsBits.ViewChannel))return void await i.reply({content:"Invalid channel.",ephemeral:true});const r=await activeRedirections(i.guildId,channel.id,i.options.getUser("user")?.id);await i.reply({content:r.slice(-8).map(x=>`${x.targetId?`<@${x.targetId}>`:"Channel-wide"} — <@${x.moderatorId}>: ${x.instruction.slice(0,160)} [Instruction](${x.messageUrl}) · expires <t:${Math.floor(x.expires/1000)}:R>`).join("\n").slice(0,1900)||"No active instructions.",ephemeral:true,allowedMentions:{parse:[]}});}
};
