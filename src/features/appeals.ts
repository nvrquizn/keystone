import type { Guild } from "discord.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { getAudit, recordAction } from "./moderation-workflow.js";
import { getModNotes } from "./modnotes.js";

export type AppealStatus="pending"|"reviewing"|"information-requested"|"escalated"|"approved-manual"|"accepting"|"accepted"|"denied";
export type AppealMessage={at:number;from:"applicant"|"staff";text:string};
export interface Appeal {
 id:string; userId:string; caseId:string; originalModerator:string; banReason:string;
 markerVerified:boolean; createdAt:number; updatedAt:number; status:AppealStatus;
 reviewerId?:string; messages:AppealMessage[]; decision?:string;
}
type AppealSettings={channelId?:string; invite?:string; cooldownDays?:number};
type Store={guilds:Record<string,{settings:AppealSettings; appeals:Record<string,Appeal>}>};
const empty:Store={guilds:{}};
export const moderationLocks=new Set<string>();
export const appealLocks=new Set<string>();
export const openAppeal=(a:Appeal)=>!["accepted","denied"].includes(a.status);
export async function getAppeals(guildId:string){return (await readJson("appeals",empty)).guilds[guildId]??{settings:{},appeals:{}};}
export async function configureAppeals(guildId:string,settings:AppealSettings){
 await updateJson("appeals",empty,data=>{const g=data.guilds[guildId]??={settings:{},appeals:{}};g.settings={...g.settings,...settings};});
}
export async function changeAppeal(guildId:string,id:string,fn:(a:Appeal)=>void){
 await updateJson("appeals",empty,data=>{const a=data.guilds[guildId]?.appeals[id];if(!a)throw new Error("Appeal not found.");fn(a);a.updatedAt=Date.now();});
}
export function markedBanReason(reason:string,caseId:string):string{
 const marker="[Keystone case "+caseId+"] ";
 return marker+reason.slice(0,512-marker.length);
}
export async function currentBan(guild:Guild,userId:string){
 return guild.bans.fetch({user:userId,force:true}).catch((error:unknown)=>{
  if((error as {code?:number}).code===10026)return null;
  throw error;
 });
}
export async function eligibleBan(guild:Guild,userId:string){
 const actual=await currentBan(guild,userId);
 if(!actual)return {eligible:false as const,reason:"No active Discord ban was found."};
 const history=(await getAudit(guild.id)).filter(a=>a.targetId===userId&&a.outcome==="succeeded"&&["ban","ban.automatic","unban","softban"].includes(a.action)).sort((a,b)=>b.at-a.at);
 const last=history[0];
 if(!last||!["ban","ban.automatic"].includes(last.action))return {eligible:false as const,reason:"This ban has no verified Keystone case. Contact FERAL management through an official external contact."};
 let allowed=last.appealable;
 if(allowed===undefined&&last.linkedCase){
   const note=(await getModNotes(guild.id,userId)).find(n=>n.id===last.linkedCase);
   if(note?.text.endsWith("\nAppealable: Yes"))allowed=true;
   if(note?.text.endsWith("\nAppealable: No"))allowed=false;
 }
 if(allowed!==true)return {eligible:false as const,reason:"This ban is not marked as appealable."};
 const markerVerified=actual.reason?.startsWith("[Keystone case "+last.id+"] ")===true;
 // Older records are accepted for manual review only when the stored reason matches.
 if(!markerVerified&&actual.reason!==last.reason)return {eligible:false as const,reason:"The current ban does not match the recorded case. Management must review it manually."};
 return {eligible:true as const,caseId:last.id,originalModerator:last.actorId,banReason:last.reason,markerVerified};
}
export async function submitAppeal(guild:Guild,userId:string,text:string){
 const key=guild.id+":"+userId;
 if(moderationLocks.has(key))throw new Error("Moderation is in progress; try again shortly.");
 moderationLocks.add(key);
 try{
  const ban=await eligibleBan(guild,userId);
  if(!ban.eligible)throw new Error(ban.reason);
  const now=Date.now();
  const item:Appeal={id:crypto.randomUUID(),userId,caseId:ban.caseId,originalModerator:ban.originalModerator,banReason:ban.banReason,markerVerified:ban.markerVerified,createdAt:now,updatedAt:now,status:"pending",messages:[{at:now,from:"applicant",text}]};
  await updateJson("appeals",empty,data=>{
   const g=data.guilds[guild.id]??={settings:{},appeals:{}};
   const related=Object.values(g.appeals).filter(a=>a.userId===userId&&a.caseId===ban.caseId);
   if(related.some(openAppeal))throw new Error("You already have an unresolved appeal for this ban.");
   const cooldown=(g.settings.cooldownDays??30)*86_400_000;
   if(related.some(a=>a.status==="denied"&&a.updatedAt+cooldown>now))throw new Error("The appeal cooldown has not expired.");
   g.appeals[item.id]=item;
  });
  await recordAction(guild.id,{actorId:userId,targetId:userId,action:"appeal.submit",reason:item.id,outcome:"succeeded",linkedCase:ban.caseId}).catch(e=>console.error("[appeals] audit write failed",e));
  await notifyReviewers(guild,item.id);
  return item;
 }finally{moderationLocks.delete(key);}
}
export async function notifyReviewers(guild:Guild,id:string){
 try{
  const channelId=(await getAppeals(guild.id)).settings.channelId;
  if(!channelId)return;
  const channel=await guild.channels.fetch(channelId);
  if(channel?.isTextBased()&&"permissionsFor" in channel&&!channel.permissionsFor(guild.roles.everyone)?.has("ViewChannel")&&channel.isSendable()){
    await channel.send({content:"Appeal requires review. ID: `"+id+"` — use /appeal view.",allowedMentions:{parse:[]}});
  }
 }catch(e){console.error("[appeals] notification failed",e);}
}
