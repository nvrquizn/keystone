import { AttachmentBuilder, ChannelType, Events, PermissionFlagsBits, SlashCommandBuilder, type Client, type Guild } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { getPolicy, hasScope } from "../lib/permissions.js";
import { recordAction } from "../features/moderation-workflow.js";
import { readJson, updateJson } from "../storage/json-store.js";

const quiet={ephemeral:true,allowedMentions:{parse:[] as never[]}};
type Availability={userId:string;since:number;until?:number;note?:string};
type StaffFile={guilds:Record<string,Record<string,Availability>>};
const staffEmpty:StaffFile={guilds:{}};
function dateInput(raw:string):number|null {
  // Require an explicit timezone to avoid interpreting dates in Railway's timezone.
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/.test(raw))return null;
  const value=Date.parse(raw);return Number.isFinite(value)&&value>Date.now()?value:null;
}
// Staff leave durations are elapsed time; "mo" means 30 days.
export function parseLeaveDuration(raw:string):number|null {
  const match=raw.trim().toLowerCase().match(/^([1-9]\d*)\s*(mo|m|h|d|w)$/);
  if(!match)return null;
  const units:Record<string,number>={m:60_000,h:3_600_000,d:86_400_000,w:604_800_000,mo:2_592_000_000};
  const amount=Number(match[1]), unit=units[match[2]!]!;
  const ms=amount*unit;
  return Number.isSafeInteger(ms)&&ms>0&&ms<=365*86_400_000?ms:null;
}
const timestamp=(n:number)=>"<t:"+Math.floor(n/1000)+":F>";
export const staffCommand:BotCommand={
 data:new SlashCommandBuilder().setName("staff").setDescription("Manage voluntary staff availability").setDMPermission(false)
 .addSubcommand(s=>s.setName("leave").setDescription("Mark yourself temporarily unavailable").addStringOption(o=>o.setName("duration").setDescription("Optional: 30m, 6h, 3d, 2w, 1mo; blank for indefinite").setMaxLength(20)).addStringOption(o=>o.setName("note").setDescription("Optional note").setMaxLength(500)))
 .addSubcommand(s=>s.setName("return").setDescription("Mark yourself available"))
 .addSubcommand(s=>s.setName("status").setDescription("View your availability"))
 .addSubcommand(s=>s.setName("roster").setDescription("List current staff absences")),
 async execute(i){
  if(!i.inCachedGuild())return;
  if(!(await hasScope(i,"availability.self"))){await i.reply({...quiet,content:"Staff availability permission required."});return;}
  const guildId=i.guild.id,sub=i.options.getSubcommand();
  if(sub==="leave"){
    const raw=i.options.getString("duration"),duration=raw?.trim()?parseLeaveDuration(raw):undefined;
    if(raw?.trim()&&!duration){await i.reply({...quiet,content:"Use a positive duration up to 365 days: 30m, 6h, 3d, 2w, or 1mo (30 days). Leave blank for indefinite leave."});return;}
    const until=duration?Date.now()+duration:undefined;
    const note=i.options.getString("note")??undefined;
    await updateJson("staff-availability",staffEmpty,data=>{(data.guilds[guildId]??={})[i.user.id]={userId:i.user.id,since:Date.now(),until:until??undefined,note};});
    await recordAction(guildId,{actorId:i.user.id,action:"staff.leave",reason:"Voluntary absence"+(until?" until "+new Date(until).toISOString():""),outcome:"succeeded"});
    await i.reply({...quiet,content:"Marked unavailable."+(until?" Return: "+timestamp(until):" Use /staff return when available.")});return;
  }
  if(sub==="return"){
    await updateJson("staff-availability",staffEmpty,data=>{delete (data.guilds[guildId]??={})[i.user.id];});
    await recordAction(guildId,{actorId:i.user.id,action:"staff.return",reason:"Returned to availability",outcome:"succeeded"});
    await i.reply({...quiet,content:"Marked available."});return;
  }
  const data=(await readJson("staff-availability",staffEmpty)).guilds[guildId]??{};
  const current=Object.values(data).filter(a=>!a.until||a.until>Date.now());
  const fmt=(a:Availability)=>"<@"+a.userId+"> — away since "+timestamp(a.since)+(a.until?"; returns "+timestamp(a.until):"")+(a.note?" — "+a.note:"");
  if(sub==="status"){const a=current.find(x=>x.userId===i.user.id);await i.reply({...quiet,content:a?fmt(a):"You are available."});return;}
  const body=current.map(fmt).join("\n")||"No active recorded absences.";
  if(body.length<1900)await i.reply({...quiet,content:"**Current staff absences**\n"+body});
  else await i.reply({...quiet,content:"Current staff absences ("+current.length+")",files:[new AttachmentBuilder(Buffer.from(body),{name:"staff-availability.txt"})]});
 }
};

// Public notices contain availability only, never the private leave note or return date.
export function registerAvailabilityMentionNotices(client: Client): void {
  const channelCooldown = new Map<string, number>();
  const senderCooldown = new Map<string, number>();
  const prune = (now: number) => {
    for (const map of [channelCooldown, senderCooldown]) {
      for (const [key, until] of map) if (until <= now) map.delete(key);
    }
  };
  const timer = setInterval(() => prune(Date.now()), 60_000);
  timer.unref();
  client.on(Events.MessageCreate, async message => {
    if (!message.guild || message.author.bot || message.webhookId || !message.mentions.users.size) return;
    const guild = message.guild;
    // Ignore role mentions, everyone/here, and implicit reply mentions.
    const directIds = [...new Set([...message.content.matchAll(/<@!?(\d+)>/g)].map(m => m[1]!))]
      .filter(id => id !== message.author.id && message.mentions.users.has(id));
    if (!directIds.length) return;
    const channelKey = guild.id + ":" + message.channelId;
    const senderKey = channelKey + ":" + message.author.id;
    const cooling = (now: number) => (channelCooldown.get(channelKey) ?? 0) > now ||
      (senderCooldown.get(senderKey) ?? 0) > now;
    if (cooling(Date.now())) return;
    try {
      const records = (await readJson("staff-availability", staffEmpty)).guilds[guild.id] ?? {};
      const candidates = directIds.filter(id => {
        const record = records[id];
        return record && (!record.until || record.until > Date.now());
      });
      if (!candidates.length) return;
      const policy = await getPolicy(guild.id);
      const unavailable: string[] = [];
      for (const id of candidates) {
        const member = guild.members.cache.get(id) ?? await guild.members.fetch(id).catch(() => null);
        if (!member || member.user.bot) continue;
        const authorized = id === guild.ownerId ||
          member.permissions.has(PermissionFlagsBits.Administrator) ||
          (!policy.configured && member.permissions.has(PermissionFlagsBits.ModerateMembers)) ||
          member.roles.cache.some(role => policy.roles[role.id]?.some(scope => scope === "availability.self" || scope === "moderation.all"));
        if (authorized) unavailable.push(id);
      }
      if (!unavailable.length) return;
      // Re-read before responding in case a staff member returned while the lookup was running.
      const latest = (await readJson("staff-availability", staffEmpty)).guilds[guild.id] ?? {};
      const active = unavailable.filter(id => latest[id] && (!latest[id].until || latest[id].until! > Date.now()));
      const now = Date.now();
      if (!active.length || cooling(now)) return;
      channelCooldown.set(channelKey, now + 15_000);
      senderCooldown.set(senderKey, now + 120_000);
      const displayed = active.slice(0, 10).map(id => "<@" + id + ">").join(", ") + (active.length > 10 ? " and others" : "");
      await message.reply({
        content: displayed + (active.length === 1 ? " is" : " are") + " currently on leave and may be unable to respond. If you require assistance, please contact another available staff member or moderator.",
        allowedMentions: { parse: [], repliedUser: false },
      });
    } catch (error) {
      console.error("[staff availability notice]", error);
    }
  });
}

type EventStatus="proposed"|"approved"|"rejected"|"scheduled"|"announcing"|"announced"|"announcement-failed"|"cancelled"|"completed";
type EventRecord={id:string;hostId:string;title:string;description:string;status:EventStatus;createdAt:number;scheduledAt?:number;channelId?:string;auto?:boolean;results?:string;decision?:string;announcementId?:string};
type EventFile={guilds:Record<string,Record<string,EventRecord>>};
const eventEmpty:EventFile={guilds:{}};
const eventLocks=new Set<string>();
async function events(guildId:string){return (await readJson("community-events",eventEmpty)).guilds[guildId]??{};}
async function changeEvent(guildId:string,id:string,fn:(event:EventRecord)=>void){
 await updateJson("community-events",eventEmpty,data=>{const event=data.guilds[guildId]?.[id];if(!event)throw new Error("Event not found.");fn(event);});
}
async function announce(guild:Guild,id:string,actorId:string):Promise<void>{
 const key=guild.id+":"+id;if(eventLocks.has(key))throw new Error("Announcement already in progress.");
 eventLocks.add(key);
 try{
   const event=(await events(guild.id))[id];
   if(!event||!["scheduled","announcement-failed"].includes(event.status)||!event.channelId)throw new Error("Event must be scheduled first.");
   const channel=await guild.channels.fetch(event.channelId);
   if(!channel||!(channel.type===ChannelType.GuildText||channel.type===ChannelType.GuildAnnouncement))throw new Error("Announcement channel unavailable.");
   await changeEvent(guild.id,id,e=>{if(!["scheduled","announcement-failed"].includes(e.status))throw new Error("Event state changed.");e.status="announcing";});
   try{
     const sent=await channel.send({content:("**"+event.title+"**\n"+event.description+"\n"+(event.scheduledAt?"Event date: "+timestamp(event.scheduledAt)+"\n":"")+"Host: <@"+event.hostId+">").slice(0,1990),allowedMentions:{parse:[]}});
     await changeEvent(guild.id,id,e=>{e.status="announced";e.announcementId=sent.id;});
   }catch(error){
     await changeEvent(guild.id,id,e=>{e.status="announcement-failed";e.auto=false;});
     throw error;
   }
   await recordAction(guild.id,{actorId,action:"event.announce",reason:id,outcome:"succeeded"});
 }finally{eventLocks.delete(key);}
}
export function registerEventWorker(client:Client):void{
 let busy=false;
 const tick=async()=>{
  if(busy)return;busy=true;
  try{for(const guild of client.guilds.cache.values()){
    for(const e of Object.values(await events(guild.id))){
      if(e.status==="scheduled"&&e.auto&&e.scheduledAt&&e.scheduledAt<=Date.now())await announce(guild,e.id,client.user!.id).catch(err=>console.error("[event announcement]",err));
    }
  }}catch(error){console.error("[event worker]",error);}finally{busy=false;}
 };
 client.once(Events.ClientReady,()=>{void tick();setInterval(()=>void tick(),60_000).unref();});
}
const idOption=(o:import("discord.js").SlashCommandStringOption)=>o.setName("id").setDescription("Event ID").setRequired(true);
export const eventCommand:BotCommand={
 data:new SlashCommandBuilder().setName("event").setDescription("Propose, approve, schedule and manage Discord events").setDMPermission(false)
 .addSubcommand(s=>s.setName("propose").setDescription("Propose a Discord event").addStringOption(o=>o.setName("name").setDescription("Event title").setRequired(true).setMaxLength(100)).addStringOption(o=>o.setName("details").setDescription("Format, rules, duration, requirements and proposed rewards").setRequired(true).setMaxLength(1500)))
 .addSubcommand(s=>s.setName("approve").setDescription("Approve a proposed event").addStringOption(idOption))
 .addSubcommand(s=>s.setName("reject").setDescription("Reject a proposed event").addStringOption(idOption).addStringOption(o=>o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(500)))
 .addSubcommand(s=>s.setName("schedule").setDescription("Schedule an approved event").addStringOption(idOption).addStringOption(o=>o.setName("time").setDescription("ISO 8601 with timezone").setRequired(true)).addChannelOption(o=>o.setName("channel").setDescription("Announcement channel").addChannelTypes(ChannelType.GuildText,ChannelType.GuildAnnouncement).setRequired(true)).addBooleanOption(o=>o.setName("auto-announce").setDescription("Automatically announce at the scheduled time (default false)")))
 .addSubcommand(s=>s.setName("announce").setDescription("Announce a scheduled event now").addStringOption(idOption))
 .addSubcommand(s=>s.setName("cancel").setDescription("Cancel an event").addStringOption(idOption).addStringOption(o=>o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(500)))
 .addSubcommand(s=>s.setName("results").setDescription("Record results for an announced event").addStringOption(idOption).addStringOption(o=>o.setName("results").setDescription("Event results").setRequired(true).setMaxLength(1500)))
 .addSubcommand(s=>s.setName("list").setDescription("List event proposals and schedules")),
 async execute(i){
  if(!i.inCachedGuild())return;
  const manager=await hasScope(i,"events.manage"),host=manager||await hasScope(i,"events.host");
  if(!host){await i.reply({...quiet,content:"Event staff permission required."});return;}
  const guild=i.guild,sub=i.options.getSubcommand();
  if(sub==="list"){
    const list=Object.values(await events(guild.id)).sort((a,b)=>b.createdAt-a.createdAt);
    const body=list.map(e=>e.id+" | "+e.status+" | "+e.title+" | host "+e.hostId+(e.scheduledAt?" | "+new Date(e.scheduledAt).toISOString():"")+(e.decision?" | "+e.decision:"")+(e.results?" | Results: "+e.results:"")+"\n"+e.description).join("\n\n");
    await i.reply({...quiet,content:"**Event records ("+list.length+")**",files:[new AttachmentBuilder(Buffer.from(body||"No events recorded."),{name:"events.txt"})]});return;
  }
  if(sub==="propose"){
    const e:EventRecord={id:crypto.randomUUID().slice(0,12),hostId:i.user.id,title:i.options.getString("name",true),description:i.options.getString("details",true),createdAt:Date.now(),status:"proposed"};
    await updateJson("community-events",eventEmpty,data=>{(data.guilds[guild.id]??={})[e.id]=e;});
    await recordAction(guild.id,{actorId:i.user.id,action:"event.propose",reason:e.id,outcome:"succeeded"});
    await i.reply({...quiet,content:"Proposal recorded: **"+e.title+"**\nEvent ID: "+e.id+"\nManager approval required; rewards are not automatically authorized."});return;
  }
  const id=i.options.getString("id",true),e=(await events(guild.id))[id];
  if(!e){await i.reply({...quiet,content:"Event not found."});return;}
  if(!manager&&!(sub==="results"&&e.hostId===i.user.id)){await i.reply({...quiet,content:"Event Manager permission required."});return;}
  await i.deferReply({ephemeral:true});
  try{
    if(sub==="announce"){await announce(guild,id,i.user.id);await i.editReply("Event announced.");return;}
    if(eventLocks.has(guild.id+":"+id))throw new Error("Event announcement is in progress.");
    const time=sub==="schedule"?dateInput(i.options.getString("time",true)):null;
    if(sub==="schedule"&&!time)throw new Error("Use a future ISO date with timezone.");
    await changeEvent(guild.id,id,record=>{
      if(sub==="approve"||sub==="reject"){
        if(record.status!=="proposed")throw new Error("Only proposed events may be approved or rejected.");
        record.status=sub==="approve"?"approved":"rejected";record.decision=i.options.getString("reason")??undefined;
      }else if(sub==="schedule"){
        if(!["approved","scheduled","announcement-failed"].includes(record.status))throw new Error("Approve the event first.");
        record.status="scheduled";record.scheduledAt=time!;record.channelId=i.options.getChannel("channel",true).id;record.auto=i.options.getBoolean("auto-announce")??false;
      }else if(sub==="cancel"){
        if(["completed","rejected","cancelled","announcing"].includes(record.status))throw new Error("This event cannot be cancelled in its current state.");
        record.status="cancelled";record.decision=i.options.getString("reason",true);
      }else if(sub==="results"){
        if(record.status!=="announced")throw new Error("Only announced events can be completed.");
        record.results=i.options.getString("results",true);record.status="completed";
      }
    });
    await recordAction(guild.id,{actorId:i.user.id,action:"event."+sub,reason:id,outcome:"succeeded"});
    await i.editReply("Event "+sub+" recorded for "+id+".");
  }catch(error){console.error("[events]",error);await i.editReply("Event action failed: "+(error instanceof Error?error.message:"Check logs."));}
 }
};
