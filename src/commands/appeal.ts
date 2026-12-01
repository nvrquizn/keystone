import { AttachmentBuilder, ChannelType, PermissionFlagsBits as P, SlashCommandBuilder, type SlashCommandStringOption } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { config } from "../config.js";
import { hasScope, requireOwner } from "../lib/permissions.js";
import { appealLocks, changeAppeal, configureAppeals, currentBan, eligibleBan, getAppeals, moderationLocks, openAppeal } from "../features/appeals.js";
import { activePortalUrl } from "../features/appeal-portal.js";
import { getAudit, recordAction } from "../features/moderation-workflow.js";
import { getModNotes } from "../features/modnotes.js";

const idOpt=(o:SlashCommandStringOption)=>o.setName("id").setDescription("Appeal ID").setRequired(true);
const reasonOpt=(o:SlashCommandStringOption)=>o.setName("reason").setDescription("Public decision or question for applicant").setRequired(true).setMaxLength(1500);
const quiet={ephemeral:true,allowedMentions:{parse:[] as never[]}};
function validInvite(raw:string):boolean{
 try{const u=new URL(raw);return u.protocol==="https:"&&!u.username&&!u.password&&!u.search&&!u.hash&&((u.hostname==="discord.gg"&&/^\/[a-zA-Z0-9-]+$/.test(u.pathname))||(u.hostname==="discord.com"&&/^\/invite\/[a-zA-Z0-9-]+$/.test(u.pathname)));}catch{return false;}
}
export const appealCommand:BotCommand={
 data:new SlashCommandBuilder().setName("appeal").setDescription("Manage FERAL Discord ban appeals").setDMPermission(false)
 .addSubcommand(s=>s.setName("setup").setDescription("Configure private reviewer channel and optional rejoin invite").addChannelOption(o=>o.setName("channel").setDescription("Private staff channel").addChannelTypes(ChannelType.GuildText).setRequired(true)).addStringOption(o=>o.setName("invite").setDescription("Official Discord invite for accepted applicants")).addIntegerOption(o=>o.setName("cooldown-days").setDescription("Days after denial before a new appeal (default 30)").setMinValue(1).setMaxValue(365)))
 .addSubcommand(s=>s.setName("list").setDescription("List appeals").addStringOption(o=>o.setName("status").setDescription("Filter status")))
 .addSubcommand(s=>s.setName("view").setDescription("View appeal and relevant moderation history").addStringOption(idOpt))
 .addSubcommand(s=>s.setName("claim").setDescription("Assign yourself as reviewer").addStringOption(idOpt))
 .addSubcommand(s=>s.setName("unclaim").setDescription("Release your assigned appeal").addStringOption(idOpt))
 .addSubcommand(s=>s.setName("transfer").setDescription("Transfer an appeal to another reviewer").addStringOption(idOpt).addUserOption(o=>o.setName("reviewer").setDescription("New reviewer").setRequired(true)))
 .addSubcommand(s=>s.setName("requestinfo").setDescription("Ask the applicant for additional information").addStringOption(idOpt).addStringOption(reasonOpt))
 .addSubcommand(s=>s.setName("accept").setDescription("Approve appeal and lift a verified matching ban").addStringOption(idOpt).addStringOption(reasonOpt).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm approval and possible unban").setRequired(true)))
 .addSubcommand(s=>s.setName("deny").setDescription("Deny appeal with explanation").addStringOption(idOpt).addStringOption(reasonOpt))
 .addSubcommand(s=>s.setName("escalate").setDescription("Send case to senior management").addStringOption(idOpt).addStringOption(reasonOpt))
 .addSubcommand(s=>s.setName("complete").setDescription("Finalize manual approval after verifying ban was lifted").addStringOption(idOpt))
 .addSubcommand(s=>s.setName("history").setDescription("List previous appeals for a Discord user ID").addStringOption(o=>o.setName("user-id").setDescription("Discord user ID").setRequired(true))),
 async execute(i){
  if(!i.inCachedGuild()||i.guild.id!==config.GUILD_ID){await i.reply({...quiet,content:"Appeal management is restricted to the configured FERAL server."});return;}
  const guild=i.guild,sub=i.options.getSubcommand();
  if(sub==="setup"){
   if(!(await requireOwner(i)))return;
   const channel=i.options.getChannel("channel",true),invite=i.options.getString("invite"),cooldownDays=i.options.getInteger("cooldown-days");
   const actual=await guild.channels.fetch(channel.id);
   if(actual?.type!==ChannelType.GuildText||actual.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)!==false){await i.reply({...quiet,content:"Choose a private staff text channel where @everyone cannot view."});return;}
   if(invite&&!validInvite(invite)){await i.reply({...quiet,content:"Use a valid HTTPS discord.gg or discord.com/invite link."});return;}
   if(invite){
    const verified=await i.client.fetchInvite(invite).catch(()=>null);
    if(verified?.guild?.id!==guild.id){await i.reply({...quiet,content:"Invite must belong to this FERAL server."});return;}
   }
   await configureAppeals(guild.id,{channelId:channel.id,...(invite?{invite}:{}),...(cooldownDays?{cooldownDays}:{})});
   await recordAction(guild.id,{actorId:i.user.id,action:"appeal.setup",reason:"Reviewer channel configured",outcome:"succeeded"});
   await i.reply({...quiet,content:"Appeals configured. Portal: "+(activePortalUrl()??"OAuth not configured")});return;
  }
  const manager=await hasScope(i,"appeals.manage"),resolver=manager||await hasScope(i,"appeals.resolve"),reviewer=resolver||await hasScope(i,"appeals.review");
  if(!reviewer){await i.reply({...quiet,content:"Appeal reviewer permission required."});return;}
  await i.deferReply({ephemeral:true});
  const records=await getAppeals(guild.id);
  if(sub==="list"||sub==="history"){
   const status=sub==="list"?i.options.getString("status"):null,user=sub==="history"?i.options.getString("user-id",true):null;
   const rows=Object.values(records.appeals).filter(a=>(!status||a.status===status)&&(!user||a.userId===user)).sort((a,b)=>b.createdAt-a.createdAt);
   const body=rows.map(a=>a.id+" | "+a.status+" | user "+a.userId+" | case "+a.caseId+" | reviewer "+(a.reviewerId??"unassigned")).join("\n");
   await i.editReply({content:"Appeals: "+rows.length,files:[new AttachmentBuilder(Buffer.from(body||"No matching appeals."),{name:"appeals.txt"})]});return;
  }
  const id=i.options.getString("id",true);const initial=records.appeals[id];
  if(!initial){await i.editReply("Appeal not found.");return;}
   let a=initial;
  if(sub==="view"){
   const history=(await getAudit(guild.id)).filter(x=>x.targetId===a.userId);
   const notes=await getModNotes(guild.id,a.userId);
   const body="Appeal: "+a.id+"\nApplicant: "+a.userId+"\nBan case: "+a.caseId+"\nOriginal moderator: "+a.originalModerator+"\nBan reason: "+a.banReason+"\nStatus: "+a.status+"\nReviewer: "+(a.reviewerId??"unassigned")+"\nDecision: "+(a.decision??"—")+"\n\nCORRESPONDENCE\n"+a.messages.map(m=>new Date(m.at).toISOString()+" | "+m.from+"\n"+m.text).join("\n\n")+"\n\nMODERATION HISTORY\n"+history.map(x=>new Date(x.at).toISOString()+" | "+x.action+" | "+x.outcome+" | "+x.reason+" | "+x.actorId).join("\n")+"\n\nLEGACY NOTES\n"+notes.map(n=>new Date(n.createdAt).toISOString()+" | "+n.kind+" | "+n.text).join("\n");
   await i.editReply({content:"Private appeal record: "+a.id,files:[new AttachmentBuilder(Buffer.from(body),{name:"appeal-"+a.id+".txt"})]});return;
  }
  if(!openAppeal(a)){await i.editReply("This appeal is already resolved.");return;}
  if(["accept","deny","complete"].includes(sub)&&!resolver){await i.editReply("Appeal resolution permission required.");return;}
  if(["transfer","escalate"].includes(sub)&&!manager){await i.editReply("Appeal manager permission required.");return;}
  if(["accept","deny","complete","claim","requestinfo"].includes(sub)&&a.originalModerator===i.user.id){await i.editReply("A different staff member must review and decide this appeal.");return;}
  if(["accept","deny","requestinfo"].includes(sub)&&a.reviewerId!==i.user.id&&!manager){await i.editReply("Claim this appeal before taking action.");return;}
  const lock=guild.id+":"+id,memberLock=guild.id+":"+a.userId;
  if(appealLocks.has(lock)||moderationLocks.has(memberLock)){await i.editReply("An action is already in progress.");return;}
  appealLocks.add(lock);moderationLocks.add(memberLock);
  try{
   const fresh=(await getAppeals(guild.id)).appeals[id];
   if(!fresh||!openAppeal(fresh))throw new Error("This appeal is already resolved.");
   a=fresh;
   if(["accept","deny","requestinfo"].includes(sub)&&a.reviewerId!==i.user.id&&!manager)throw new Error("Reviewer assignment changed; claim the appeal first.");
   if(sub==="accept"){
    if(!i.options.getBoolean("confirm",true))throw new Error("Approval cancelled.");
    if(!["pending","reviewing","information-requested","escalated"].includes(a.status))throw new Error("This appeal is not awaiting approval.");
    const reason=i.options.getString("reason",true);
    const current=await eligibleBan(guild,a.userId);
    if(!current.eligible||current.caseId!==a.caseId)throw new Error("Current ban does not match the appeal. Review it manually.");
    if(!current.markerVerified){
     await changeAppeal(guild.id,id,r=>{r.status="approved-manual";r.decision=reason;r.reviewerId=i.user.id;});
     await i.editReply("Approved, but legacy ban requires manual verification and /unban. Then run /appeal complete.");
    }else{
     await changeAppeal(guild.id,id,r=>{r.status="accepting";r.decision=reason;r.reviewerId=i.user.id;});
     try{await guild.bans.remove(a.userId,"Accepted appeal "+id);}catch(error){
      await changeAppeal(guild.id,id,r=>{r.status="reviewing";delete r.decision;});throw error;
     }
     await changeAppeal(guild.id,id,r=>{r.status="accepted";});
     await recordAction(guild.id,{actorId:i.user.id,targetId:a.userId,action:"unban",reason:"Accepted appeal "+id,outcome:"succeeded",linkedCase:a.caseId});
     await i.editReply("Appeal accepted. Discord ban lifted; the applicant can see the decision in the portal.");
    }
   }else if(sub==="complete"){
    if(!["approved-manual","accepting"].includes(a.status))throw new Error("Only manual or interrupted approvals may be completed.");
    if(await currentBan(guild,a.userId))throw new Error("The Discord ban is still active.");
    await changeAppeal(guild.id,id,r=>{r.status="accepted";});
    await i.editReply("Approval finalized. Applicant can see the decision.");
   }else{
    const transfer=sub==="transfer"?i.options.getUser("reviewer",true):null;
    if(transfer){
     if(transfer.id===a.originalModerator||transfer.bot)throw new Error("Choose an independent human reviewer.");
     const member=await guild.members.fetch({user:transfer.id,force:true});
     const {getPolicy}=await import("../lib/permissions.js");const policy=await getPolicy(guild.id);
     if(member.id!==guild.ownerId&&!member.permissions.has(P.Administrator)&&!member.roles.cache.some(r=>policy.roles[r.id]?.some(s=>["appeals.review","appeals.resolve","appeals.manage"].includes(s))))throw new Error("The selected member lacks appeal access.");
    }
    await changeAppeal(guild.id,id,r=>{
     if(["approved-manual","accepting"].includes(r.status))throw new Error("An approved case must be completed first.");
     if(sub==="claim"){if(r.reviewerId&&r.reviewerId!==i.user.id)throw new Error("Already assigned.");r.reviewerId=i.user.id;if(r.status!=="information-requested")r.status="reviewing";}
     else if(sub==="unclaim"){if(r.reviewerId!==i.user.id&&!manager)throw new Error("Only the assigned reviewer can release this case.");delete r.reviewerId;if(r.status!=="information-requested")r.status="pending";}
     else if(sub==="transfer"){r.reviewerId=transfer!.id;if(r.status!=="information-requested")r.status="reviewing";}
     else if(sub==="requestinfo"){if(r.messages.length>=100)throw new Error("Message limit reached.");r.messages.push({from:"staff",at:Date.now(),text:i.options.getString("reason",true)});r.status="information-requested";}
     else if(sub==="deny"){r.status="denied";r.decision=i.options.getString("reason",true);r.reviewerId=i.user.id;}
     else if(sub==="escalate"){r.status="escalated";delete r.reviewerId;}
    });
    await i.editReply("Appeal "+sub+" recorded.");
   }
   await recordAction(guild.id,{actorId:i.user.id,targetId:a.userId,action:"appeal."+sub,reason:id+(sub==="escalate"?" | "+i.options.getString("reason",true):""),outcome:"succeeded",linkedCase:a.caseId});
  }catch(error){console.error("[appeal command]",error instanceof Error?error.name:"error");await i.editReply("Appeal action could not be completed. "+(error instanceof Error?error.message:"Review logs."));}
  finally{appealLocks.delete(lock);moderationLocks.delete(memberLock);}
 }
};
