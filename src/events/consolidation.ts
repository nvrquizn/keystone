import { EmbedBuilder, type Guild } from "discord.js";
import { getGuildSettings } from "../storage/settings.js";
import { sendLog } from "../lib/logging.js";
import type { LogKind } from "../storage/schema.js";
type Entry={kind:LogKind;embed:EmbedBuilder};
type Batch={guild:Guild;destination:string;entries:Entry[];timer:ReturnType<typeof setTimeout>};
const queues=new Map<string,Batch>();
const nowStamp=()=>new Date().toISOString();
function embedSize(e:EmbedBuilder):number {
 const d=e.toJSON();return (d.title?.length??0)+(d.description?.length??0)+(d.footer?.text.length??0)+(d.author?.name.length??0)+(d.fields??[]).reduce((n,f)=>n+f.name.length+f.value.length,0);
}
function mergeJoin(entries:Entry[]):EmbedBuilder[] {
 const join=entries.find(x=>x.kind==="joinLeave"&&x.embed.data.title==="Member joined");
 if(!join)return entries.map(e=>e.embed);
 const joined=new EmbedBuilder(join.embed.toJSON());
 const remaining:EmbedBuilder[]=[];
 for(const e of entries){
  if(e===join)continue;
  if(e.embed.data.title==="Member roles changed" || e.embed.data.title==="Invite used"){
   const fields=(e.embed.data.fields??[]).filter(f=>f.name!=="Member");
   if((joined.data.fields?.length??0)+fields.length+1<=25){
    const section=e.kind==="invites"?"Invite details":"Role change";
    const candidate=new EmbedBuilder(joined.toJSON()).addFields({name:section,value:e.embed.data.timestamp??nowStamp()},...fields);
    if(embedSize(candidate)<5600){joined.setFields(candidate.data.fields??[]);continue;}
   }
  }
  remaining.push(e.embed);
 }
 return [joined,...remaining];
}
async function flush(key:string){
 const batch=queues.get(key);if(!batch)return;queues.delete(key);clearTimeout(batch.timer);
 const channel=await batch.guild.channels.fetch(batch.destination).catch(()=>null);
 if(!channel?.isSendable())return;
 const embeds=mergeJoin(batch.entries);
 let group:EmbedBuilder[]=[],size=0;
 const send=async()=>{if(!group.length)return;try{await channel.send({embeds:group,allowedMentions:{parse:[]}});}catch(e){console.error("[consolidated log]",e);for(const embed of group)await channel.send({embeds:[embed],allowedMentions:{parse:[]}}).catch(err=>console.error("[log retry]",err));}group=[];size=0;};
 for(const embed of embeds){const n=embedSize(embed);if(group.length>=10||size+n>5800)await send();group.push(embed);size+=n;}
 await send();
}
/** Buffer related routine events only, preserving separately configured destinations. */
export async function queueLog(guild:Guild,kind:LogKind,correlation:string,embed:EmbedBuilder):Promise<void>{
 const settings=await getGuildSettings(guild.id);
 if(!settings.prevention.consolidateLogs)return sendLog(guild,kind,embed);
 const destination=settings.logs[kind]??settings.logs.general;if(!destination)return;
 const key=guild.id+":"+destination+":"+correlation;
 let batch=queues.get(key);
 if(!batch){batch={guild,destination,entries:[],timer:setTimeout(()=>void flush(key).catch(e=>console.error("[log batch]",e)),8000)};batch.timer.unref();queues.set(key,batch);}
 batch.entries.push({kind,embed});
 if(batch.entries.length>=30)await flush(key);
}
