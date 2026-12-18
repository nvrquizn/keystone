import { collectCases, caseKey, actionLabel, formatCase } from "../features/case-log-core.js";
import { archiveEvidence, listEvidence, evidenceFile, logEvidence } from "../features/case-evidence.js";
import { AttachmentBuilder, PermissionFlagsBits as P, SlashCommandBuilder, type ChatInputCommandInteraction } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { changePolicy, getPolicy, hasScope, memberHasScope, requireOwner, requireStaff, type Scope } from "../lib/permissions.js";
import { activeWarnings, getAudit, recordAction, roleIsSafe, syncGuildWarnings } from "../features/moderation-workflow.js";
import { hasTicketArchive, ticketLocks } from "../features/tickets.js";
import { ChannelType } from "discord.js";
import { getModNotes } from "../features/modnotes.js";

const choices = [
  {name:"All moderation",value:"moderation.all"}, {name:"Audit reader",value:"audit.read"},
  {name:"Event host",value:"events.host"}, {name:"Event manager",value:"events.manage"},
  {name:"Staff availability",value:"availability.self"},
  {name:"Ticket access",value:"tickets.access"}, {name:"Ticket management",value:"tickets.manage"}, {name:"Ticket participants",value:"tickets.members"}, {name:"Ticket deletion",value:"tickets.delete"}, {name:"Ticket configuration",value:"tickets.configure"}, {name:"Owner-only ticket management",value:"tickets.owner.manage"}, {name:"Owner-only ticket management (Discord administrators)",value:"tickets.owner.admin-manage"},
  {name:"Appeal reviewer",value:"appeals.review"}, {name:"Appeal resolver",value:"appeals.resolve"}, {name:"Appeal manager",value:"appeals.manage"},
];
const quiet = {ephemeral:true, allowedMentions:{parse:[] as never[]}};
async function showFile(i:ChatInputCommandInteraction, title:string, body:string, name:string):Promise<void> {
  const payload = body.length<1700 ? {content:title+"\n"+body,allowedMentions:quiet.allowedMentions} : {content:title,files:[new AttachmentBuilder(Buffer.from(body),{name})],allowedMentions:quiet.allowedMentions};
  if (i.deferred || i.replied) await i.editReply(payload); else await i.reply({...quiet,...payload});
}
export const permissionsCommand:BotCommand={
  data:new SlashCommandBuilder().setName("permissions").setDescription("Configure Keystone role scopes").setDMPermission(false)
    .setDefaultMemberPermissions(P.Administrator)
    .addSubcommand(s=>s.setName("add").setDescription("Grant a role a scope").addRoleOption(o=>o.setName("role").setDescription("Role").setRequired(true)).addStringOption(o=>o.setName("scope").setDescription("Permission scope").setRequired(true).addChoices(...choices)))
    .addSubcommand(s=>s.setName("remove").setDescription("Remove a role from whitelist").addRoleOption(o=>o.setName("role").setDescription("Role").setRequired(true)))
    .addSubcommand(s=>s.setName("list").setDescription("View role scopes"))
    .addSubcommand(s=>s.setName("check").setDescription("Inspect member scopes").addUserOption(o=>o.setName("member").setDescription("Member").setRequired(true)))
    .addSubcommand(s=>s.setName("reset").setDescription("Reset to native permission fallback").addBooleanOption(o=>o.setName("confirm").setDescription("Confirm reset").setRequired(true))),
  async execute(i){
    if(!i.inCachedGuild()||!(await requireOwner(i)))return;
    const sub=i.options.getSubcommand(), guild=i.guild, policy=await getPolicy(guild.id);
    if(sub==="list"||sub==="check"){
      const member=sub==="check"?await guild.members.fetch({user:i.options.getUser("member",true).id,force:true}):null;
      const roles=Object.entries(policy.roles).filter(([id])=>!member||member.roles.cache.has(id));
      if(member){
        const permitted=await memberHasScope(member,"moderation.all");
        const currentChannel=i.channelId?await guild.channels.fetch(i.channelId):null;
        const channelPerms=currentChannel&&"permissionsFor" in currentChannel?currentChannel.permissionsFor(member):null;
        const channelDetails:string[]=[];
        if(currentChannel?.type===ChannelType.GuildText){
          const state=(id:string)=>{const o=currentChannel.permissionOverwrites.cache.get(id);return o?.deny.has(P.SendMessages)?"DENY":o?.allow.has(P.SendMessages)?"ALLOW":"INHERIT";};
          channelDetails.push("Base role Send Messages: "+member.permissions.has(P.SendMessages),"@everyone overwrite: "+state(guild.id),...member.roles.cache.filter(r=>r.id!==guild.id).map(r=>"Role "+r.name+" ("+r.id+"): "+state(r.id)),"Member-specific overwrite: "+state(member.id));
          if(currentChannel.topic?.startsWith("FERAL ticket owner:")){
            const creator=currentChannel.topic.match(/owner:(\d+)/)?.[1];
            channelDetails.push("Ticket status: "+(currentChannel.topic.includes("status:closed")?"closed":"open"),"Ticket privacy: "+(currentChannel.topic.includes("privacy:owner-only")?"owner-only":"standard"),"Creator Send Messages overwrite: "+(creator?state(creator):"unknown"),"Archive receipt or marker present: "+await hasTicketArchive(currentChannel),"Ticket operation in progress: "+ticketLocks.has(currentChannel.id));
          }
        }
        const bot=await guild.members.fetchMe();
        const commands=await guild.commands.fetch();
        const core=["ban","kick","timeout","warn","unwarn","unban","softban","purge","slowmode","lockdown","unlockdown","ticketadd","sticky","embed"];
        const commandLines=core.map(name=>{const command=commands.find(c=>c.name===name);return "/"+name+": "+(!command?"not registered":command.defaultMemberPermissions===null?"no native permission requirement":"native permission mask "+command.defaultMemberPermissions.bitfield.toString());});
        const report=["Keystone moderation.all: "+(permitted?"ALLOWED":"DENIED"),"Matching role scopes: "+(roles.map(([id,scopes])=>id+": "+scopes.join(", ")).join("; ")||"none"),"Current channel: "+(currentChannel?.name??"unknown"),"Member can view channel: "+(channelPerms?.has(P.ViewChannel)??"unknown"),"Member can send messages: "+(channelPerms?.has(P.SendMessages)??"unknown"),"Member can read message history: "+(channelPerms?.has(P.ReadMessageHistory)??"unknown"),"Member currently timed out: "+member.isCommunicationDisabled(),"Member Use Application Commands: "+(channelPerms?.has(P.UseApplicationCommands)??"unknown"),"Keystone bot permissions — Ban Members: "+bot.permissions.has(P.BanMembers)+"; Kick Members: "+bot.permissions.has(P.KickMembers)+"; Moderate Members: "+bot.permissions.has(P.ModerateMembers),...channelDetails,"Registered commands:",...commandLines,"Discord Integrations role/channel overrides are separate; review them if a permitted member cannot invoke a command."].join("\n");
        await showFile(i,"Permission diagnostics for "+member.user.tag,report,"permissions.txt");return;
      }
      await showFile(i,"Configured role scopes",roles.map(([id,scopes])=>"<@&"+id+">: "+scopes.join(", ")).join("\n")||"No matching role scopes. "+(!policy.configured?"Native moderation fallback is enabled.":"Whitelist is enforced; administrators and owner retain access."),"permissions.txt");return;
    }
    if(sub==="reset"){
      if(!i.options.getBoolean("confirm",true)){await i.reply({...quiet,content:"Reset cancelled."});return;}
      await changePolicy(guild.id,p=>{p.roles={};p.configured=false;});
    }else{
      const role=i.options.getRole("role",true);
      if(sub==="add"){
        const scope=i.options.getString("scope",true) as Scope;
        if(scope==="tickets.owner.admin-manage"&&i.user.id!==guild.ownerId){const actor=await guild.members.fetch({user:i.user.id,force:true});if(!actor.permissions.has(P.Administrator)||!actor.roles.cache.has(role.id)){await i.reply({...quiet,content:"Choose an existing role you hold. This scope only works while the delegate retains native Administrator permission."});return;}}
        if(scope==="tickets.owner.manage"&&i.user.id!==guild.ownerId){await i.reply({...quiet,content:"Only the server owner may grant owner-only ticket management."});return;}
        if(!choices.some(c=>c.value===scope)||policy.warningRoleId===role.id||!(await roleIsSafe(guild,role))){await i.reply({...quiet,content:"This role is not safe to whitelist; remove it from public/automatic role systems first."});return;}
        await changePolicy(guild.id,p=>{p.configured=true;p.roles[role.id]=[...new Set([...(p.roles[role.id]??[]),scope])];});
      }else await changePolicy(guild.id,p=>{p.configured=true;delete p.roles[role.id];});
    }
    await recordAction(guild.id,{actorId:i.user.id,action:"permissions."+sub,reason:sub==="reset"?"Reset":i.options.getRole("role",true).id+(sub==="add"?" | Scope: "+i.options.getString("scope",true):""),outcome:"succeeded"});
    await i.reply({...quiet,content:"Permission configuration updated. Discord command visibility is controlled separately in Server Settings → Integrations."});
  }
};
export const warningRoleCommand:BotCommand={
 data:new SlashCommandBuilder().setName("warningrole").setDescription("Manage the two-active-warning role").setDMPermission(false).setDefaultMemberPermissions(P.Administrator)
 .addSubcommand(s=>s.setName("set").setDescription("Configure warning role").addRoleOption(o=>o.setName("role").setDescription("Warning role").setRequired(true)))
 .addSubcommand(s=>s.setName("remove").setDescription("Disable warning role and remove it from holders"))
 .addSubcommand(s=>s.setName("status").setDescription("View configuration"))
 .addSubcommand(s=>s.setName("sync").setDescription("Reconcile active warning roles")),
 async execute(i){
   if(!i.inCachedGuild()||!(await requireOwner(i)))return;
   const sub=i.options.getSubcommand(), guild=i.guild, policy=await getPolicy(guild.id);
   if(sub==="status"){await i.reply({...quiet,content:"Warning role: "+(policy.warningRoleId?"<@&"+policy.warningRoleId+">":"Not configured")+"\n2 active warnings = role; 3 = ban."});return;}
   await i.deferReply({ephemeral:true});
   if(sub==="set"){
     const role=i.options.getRole("role",true);
     if(!(await roleIsSafe(guild,role,true))){await i.editReply("Choose a non-privileged role below Keystone's role, not used by self roles, mappings, staff or leveling.");return;}
     if(policy.warningRoleId&&policy.warningRoleId!==role.id){await i.editReply("Remove the existing warning role first.");return;}
     await changePolicy(guild.id,p=>{p.warningRoleId=role.id;});
   }
   if(sub==="remove"){
     if(policy.warningRoleId){
       const role=await guild.roles.fetch(policy.warningRoleId);
       if(role){
         if(!(await roleIsSafe(guild,role,true))){await i.editReply("Role no longer safe to manage. Server owner must review its permissions.");return;}
         await guild.members.fetch();
         let failed=0;
         for(const member of role.members.values())await member.roles.remove(role,"Warning role disabled").catch(()=>{failed++;});
         if(failed){await i.editReply("Could not remove the role from "+failed+" members. Configuration retained; retry after checking permissions.");return;}
       }
       await changePolicy(guild.id,p=>{delete p.warningRoleId;});
     }
   }
   const failures=sub==="remove"?0:await syncGuildWarnings(guild);
   await recordAction(guild.id,{actorId:i.user.id,action:"warningrole."+sub,reason:"Warning role configuration",outcome:failures?"failed":"succeeded"});
   await i.editReply("Warning role "+sub+" complete. Reconciliation failures: "+failures+".");
 }
};
const line=(a:Awaited<ReturnType<typeof getAudit>>[number])=>new Date(a.at).toISOString()+" | "+a.id+" | "+a.action+" | "+a.outcome+" | staff "+a.actorId+" | target "+(a.targetId??"—")+" | "+a.reason+(a.dmDelivered===undefined?"":" | DM delivered: "+a.dmDelivered)+(a.groupId?" | Case: "+a.groupId:"")+(a.durationMs?" | Duration: "+actionLabel(a):"")+(a.expiresAt===undefined?"":" | Expires: "+(a.expiresAt===null?"Never":new Date(a.expiresAt).toISOString()))+(a.appealable===undefined?"":" | Appealable: "+(a.appealable?"Yes":"No"));
export const historyCommand:BotCommand={
 data:new SlashCommandBuilder().setName("history").setDescription("View private moderation history").setDMPermission(false)
 .addUserOption(o=>o.setName("user").setDescription("Member"))
 .addStringOption(o=>o.setName("user-id").setDescription("Discord user ID"))
 .addStringOption(o=>o.setName("type").setDescription("Filter action (e.g. warning, timeout, note, dm)"))
 .addStringOption(o=>o.setName("status").setDescription("Filter warning status").addChoices({name:"Active",value:"active"},{name:"Expired",value:"expired"},{name:"Revoked",value:"revoked"})),
 async execute(i){
  if(!i.inCachedGuild()||!(await requireStaff(i)))return;
  const id=i.options.getUser("user")?.id??i.options.getString("user-id");
  if(!id||!/^\d{17,20}$/.test(id)){await i.reply({...quiet,content:"Supply a valid member or Discord user ID."});return;}
  const type=i.options.getString("type")?.toLowerCase(), status=i.options.getString("status");
  const notes=await getModNotes(i.guild.id,id), active=new Set(activeWarnings(notes).map(n=>n.id));
  const audit=await getAudit(i.guild.id);
  const rows: {at:number;type:string;status:string;text:string}[]=notes.filter(n=>!audit.some(a=>a.linkedCase===n.id&&a.targetId===id)).map(n=>{
    const state=n.kind==="warning"?(active.has(n.id)?"active":notes.some(x=>x.kind==="note"&&x.text.startsWith("Revoked warning "+n.id+". Reason:"))?"revoked":"expired"):"recorded";
    return {at:n.createdAt,type:n.kind,status:state,text:new Date(n.createdAt).toISOString()+" | "+n.id+" | "+n.kind+" | "+state+" | staff "+n.moderatorId+" | "+n.text};
  });
  for(const a of audit.filter(a=>a.targetId===id)){
    const note=notes.find(n=>n.id===a.linkedCase&&n.kind==="warning");
    const state=note?(active.has(note.id)?"active":notes.some(x=>x.text.startsWith("Revoked warning "+note.id+". Reason:"))?"revoked":"expired"):a.outcome;
    rows.push({at:a.at,type:a.action,status:state,text:line(a)+(note?" | "+state+" | "+note.text:"")});
  }
  const result=rows.filter(r=>(!type||r.type===type||r.type.startsWith(type+"."))&&(!status||r.status===status)).sort((a,b)=>b.at-a.at);
  await showFile(i,"**Moderation history for "+id+"** — "+active.size+" active warnings; "+result.length+" matching records",result.map(r=>r.text).join("\n\n")||"No matching records.","history-"+id+".txt");
 }
};
export const caseCommand:BotCommand={
 data:new SlashCommandBuilder().setName("case").setDescription("Inspect and search recorded moderation cases").setDMPermission(false)
 .addSubcommand(s=>s.setName("search").setDescription("Search disciplinary cases and staff DMs")
   .addUserOption(o=>o.setName("user").setDescription("Member"))
   .addStringOption(o=>o.setName("user-id").setDescription("Discord user ID"))
   .addUserOption(o=>o.setName("staff").setDescription("Staff member"))
   .addStringOption(o=>o.setName("type").setDescription("Action type, e.g. warning, timeout, ban, dm"))
   .addStringOption(o=>o.setName("query").setDescription("Username, case ID or text in reason/message")))
 .addSubcommand(s=>s.setName("view").setDescription("View case details").addStringOption(o=>o.setName("id").setDescription("Case or record ID").setRequired(true)))
 .addSubcommand(s=>s.setName("evidence").setDescription("Retrieve one archived evidence attachment privately").addStringOption(o=>o.setName("id").setDescription("Case ID or warning record ID").setRequired(true)).addIntegerOption(o=>o.setName("index").setDescription("Evidence number shown by case view").setMinValue(1).setRequired(true)))
 .addSubcommand(s=>s.setName("evidence-add").setDescription("Archive additional staff-only evidence for an existing case").addStringOption(o=>o.setName("id").setDescription("Case ID or warning record ID").setRequired(true)).addAttachmentOption(o=>o.setName("evidence").setDescription("Evidence attachment").setRequired(true)).addAttachmentOption(o=>o.setName("evidence-2").setDescription("Additional attachment")).addAttachmentOption(o=>o.setName("evidence-3").setDescription("Additional attachment"))),
 async execute(i){
   if(!i.inCachedGuild())return;
   await i.deferReply({ephemeral:true});
   if(!(await hasScope(i,"moderation.all"))){await i.editReply("Staff access required.");return;}
   const sub=i.options.getSubcommand(), audit=await getAudit(i.guild.id);
   const groups=collectCases(audit);
   if (sub==="search") {
     const id=i.options.getUser("user")?.id??i.options.getString("user-id");
     if (id&&!/^\d{17,20}$/.test(id)){await i.editReply("Supply a valid Discord user ID.");return;}
     const staff=i.options.getUser("staff")?.id,type=i.options.getString("type")?.toLowerCase(),query=i.options.getString("query")?.toLowerCase().trim();
     const matches=[...groups.values()].filter(g=>g.some(a=>(!id||a.targetId===id)&&(!staff||a.actorId===staff)&&(!type||a.action===type||a.action.startsWith(type+"."))&&(!query||[a.id,a.groupId,a.linkedCase,a.targetId,a.targetUsername,a.reason].some(v=>v?.toLowerCase().includes(query))))).sort((a,b)=>b[0]!.at-a[0]!.at);
     await showFile(i,"**Case search — "+matches.length+" matching cases** (latest 25)",matches.slice(0,25).map(g=>formatCase(g)).join("\n\n")||"No matches.","case-search.txt");return;
   }
   const id=i.options.getString("id",true), record=audit.find(a=>a.id===id)||audit.find(a=>a.linkedCase===id&&a.action==="warning")||audit.find(a=>a.linkedCase===id);
   if(!record?.targetId||!/^(warn|warning|unwarn|timeout|kick|ban|unban|softban|dm|note|forumrestrict|appeal\.unban)/.test(record.action)){await i.editReply("No matching moderation case. Legacy notes can be viewed with /history.");return;}
   const records=groups.get(caseKey(record))??[record];
   if (sub==="evidence-add") {
     try {
       const files=await archiveEvidence(i,record.id);
       const logged=await logEvidence(i.guild,record.id,files);
       await recordAction(i.guild.id,{actorId:i.user.id,targetId:record.targetId,action:"case.evidence-add",reason:`Archived ${files.length} attachment(s)`,outcome:"succeeded",linkedCase:record.id});
       await i.editReply(`Archived ${files.length} attachment(s) for case ${caseKey(record)}.`+(logged?"":" Private log delivery unavailable; use /case evidence."));
     } catch(error) { console.error("[case-evidence] add failed",error instanceof Error?error.name:"error"); await i.editReply("Evidence could not be added. Check the files, case limit and bot storage."); }
     return;
   }
   const evidence=(await Promise.all(records.map(async a=>(await listEvidence(i.guild.id,a.id)).map(e=>({entry:e,actionId:a.id}))))).flat();
   if (sub==="evidence") {
     const item=evidence[i.options.getInteger("index",true)-1];
     if (!item) { await i.editReply("No evidence at that index. Use /case view."); return; }
     await i.editReply({content:`Evidence for case ${caseKey(record)}.`,files:[evidenceFile(i.guild.id,item.actionId,item.entry)],allowedMentions:quiet.allowedMentions});
     return;
   }
   const details=evidence.length?"\n\nEvidence (use /case evidence):\n"+evidence.map(({entry:e},n)=>`${n+1}. ${e.name} — ${e.size} bytes | added by ${e.actorId}`).join("\n"):"\nNo archived evidence.";
   await showFile(i,"**Moderation case**",formatCase(records)+"\n\nIndividual records:\n"+records.map(line).join("\n")+details,"case.txt");
 }
};
export const auditCommand:BotCommand={
 data:new SlashCommandBuilder().setName("audit").setDescription("View recorded staff actions").setDMPermission(false)
 .addUserOption(o=>o.setName("staff").setDescription("Filter by staff member"))
 .addStringOption(o=>o.setName("action").setDescription("Filter by action")),
 async execute(i){
   if(!i.inCachedGuild())return;
   if(!(await hasScope(i,"audit.read"))){await i.reply({...quiet,content:"Audit access required."});return;}
   const staff=i.options.getUser("staff")?.id,action=i.options.getString("action");
   const records=(await getAudit(i.guild.id)).filter(a=>(!staff||a.actorId===staff)&&(!action||a.action===action)).reverse();
   await showFile(i,"**Staff audit — "+records.length+" entries**",records.map(line).join("\n\n")||"No matching entries.","audit.txt");
 }
};
