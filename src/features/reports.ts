import { ApplicationCommandType, AttachmentBuilder, ContextMenuCommandBuilder, EmbedBuilder, Events, FileUploadBuilder, LabelBuilder, ModalBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle, type Attachment, type Client, type Guild } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { privateStaffChannel } from "./prevention.js";
import { getGuildSettings } from "../storage/settings.js";
import { messageLinkValid } from "./prevention-core.js";
const categories=["harassment","discrimination","sexual-content","threats","spam","advertising","game-misconduct","other"];
const maxBytes=10*1024*1024;
const inProgress=new Set<string>(),lastReport=new Map<string,number>();
type Submission={guild:Guild; reporterId:string; targetId:string; category:string; description:string; link?:string; attachments:Attachment[]};
async function submit(s:Submission):Promise<string>{
 const key=s.guild.id+":"+s.reporterId;
 if(inProgress.has(key)||(lastReport.get(key)??0)+60_000>Date.now())throw new Error("Please wait one minute between reports.");
 if(!categories.includes(s.category))throw new Error("Choose a valid category: "+categories.join(", "));
 if(s.targetId===s.reporterId||!s.description.trim())throw new Error("Provide a description and another member's ID.");
 if(s.link&&!messageLinkValid(s.link,s.guild.id))throw new Error("Optional message link must refer to this server.");
 if(!s.attachments.length||s.attachments.length>3||s.attachments.reduce((n,a)=>n+a.size,0)>maxBytes)throw new Error("Attach 1–3 evidence files, up to 10 MiB combined.");
 inProgress.add(key);
 try{
 const dest=await privateStaffChannel(s.guild,(await getGuildSettings(s.guild.id)).prevention.reportsChannelId);
 if(!dest)throw new Error("A private staff report channel has not been configured. Please open a support ticket.");
  const files:AttachmentBuilder[]=[];let total=0;
  for(const a of s.attachments){
   const u=new URL(a.url);
   if(u.protocol!=="https:"||u.port||u.username||u.password||!["cdn.discordapp.com","media.discordapp.net"].includes(u.hostname)||!/^\/(?:ephemeral-)?attachments\//.test(u.pathname))throw new Error("Evidence must be a Discord-uploaded attachment.");
   // Only image/video/audio evidence; no executable documents or archives.
   if(!/^(image|video|audio)\//.test(a.contentType??"")&&!/\.(png|jpe?g|webp|gif|mp4|mov|webm|mp3|wav|m4a|ogg)$/i.test(a.name))throw new Error("Evidence must be an image, video or audio recording.");
   const res=await fetch(u,{redirect:"error",signal:AbortSignal.timeout(25_000)});
   if(!res.ok||!res.body)throw new Error("Could not download the evidence. Re-upload it.");
   const chunks:Uint8Array[]=[];let received=0;const reader=res.body.getReader();
   try{while(true){const {done,value}=await reader.read();if(done)break;received+=value.length;total+=value.length;if(received>a.size||total>maxBytes)throw new Error("Evidence exceeds the upload limit.");chunks.push(value);}}finally{await reader.cancel().catch(()=>undefined);}
   if(received!==a.size)throw new Error("Incomplete download; re-upload the evidence.");
   files.push(new AttachmentBuilder(Buffer.concat(chunks),{name:a.name.replace(/[^a-zA-Z0-9._-]/g,"_").slice(-120)||"evidence"}));
  }
  const id=crypto.randomUUID();
  const embed=new EmbedBuilder().setTitle("Member report — pending review").setColor(0xe7b85c)
    .addFields({name:"Reporter",value:`<@${s.reporterId}> (${s.reporterId})`},{name:"Reported member",value:`<@${s.targetId}> (${s.targetId})`},{name:"Category",value:s.category},{name:"Description",value:s.description.slice(0,1024)},{name:"Message",value:s.link||"Not provided (e.g. voice or in game)"})
    .setFooter({text:id}).setTimestamp();
  // Recheck destination before uploading; do not forward reports to the reported member.
  if(!(await privateStaffChannel(s.guild,dest.id)))throw new Error("Report destination is no longer private. Contact staff.");
  await dest.send({embeds:[embed],files,allowedMentions:{parse:[]}});
  lastReport.set(key,Date.now());for(const [k,v] of lastReport)if(Date.now()-v>60_000)lastReport.delete(k);
  return id;
 }finally{inProgress.delete(key);}
}
export const reportCommand:BotCommand={
 data:new SlashCommandBuilder().setName("report").setDescription("Privately report misconduct to staff.").setDMPermission(false)
 .addUserOption(o=>o.setName("user").setDescription("Reported member").setRequired(true))
 .addStringOption(o=>o.setName("category").setDescription("Type of misconduct").setRequired(true).addChoices(...categories.map(c=>({name:c,value:c}))))
 .addStringOption(o=>o.setName("description").setDescription("Describe what happened").setRequired(true).setMaxLength(1000))
 .addAttachmentOption(o=>o.setName("evidence").setDescription("Required screenshot, video or audio evidence").setRequired(true))
 .addStringOption(o=>o.setName("message-link").setDescription("Optional Discord message link").setMaxLength(200))
 .addAttachmentOption(o=>o.setName("evidence-2").setDescription("Additional evidence"))
 .addAttachmentOption(o=>o.setName("evidence-3").setDescription("Additional evidence")),
 async execute(i){if(!i.inCachedGuild())return;await i.deferReply({ephemeral:true});try{const id=await submit({guild:i.guild,reporterId:i.user.id,targetId:i.options.getUser("user",true).id,category:i.options.getString("category",true),description:i.options.getString("description",true),link:i.options.getString("message-link")??undefined,attachments:["evidence","evidence-2","evidence-3"].flatMap(n=>{const a=i.options.getAttachment(n);return a?[a]:[];})});await i.editReply(`Report submitted privately for staff review. Reference: ${id}`);}catch(e){await i.editReply(e instanceof Error?e.message:"Could not submit report.");}}
};
export const reportMessageData=new ContextMenuCommandBuilder().setName("Report Message").setType(ApplicationCommandType.Message).setDMPermission(false);
const pending=new Map<string,{reporterId:string;guildId:string;targetId:string;link:string;expires:number}>();
export function registerReports(client:Client){
 client.on(Events.InteractionCreate,i=>{void(async()=>{
  if(!i.inCachedGuild())return;
  if(i.isMessageContextMenuCommand()&&i.commandName==="Report Message"){
   if(i.targetMessage.author.bot||i.targetMessage.author.id===i.user.id)return void await i.reply({content:"Select another member's message.",ephemeral:true});
   const id=crypto.randomUUID();for(const [k,v] of pending)if(v.expires<Date.now())pending.delete(k);
   pending.set(id,{reporterId:i.user.id,guildId:i.guildId,targetId:i.targetMessage.author.id,link:i.targetMessage.url,expires:Date.now()+15*60_000});
   const modal=new ModalBuilder().setCustomId("report-message:"+id).setTitle("Report message privately").addLabelComponents(
    new LabelBuilder().setLabel("Category").setDescription(categories.join(", ").slice(0,100)).setTextInputComponent(new TextInputBuilder().setCustomId("category").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(32)),
    new LabelBuilder().setLabel("Description").setTextInputComponent(new TextInputBuilder().setCustomId("description").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)),
    new LabelBuilder().setLabel("Evidence (1–3 files, 10 MiB total)").setFileUploadComponent(new FileUploadBuilder().setCustomId("evidence").setMinValues(1).setMaxValues(3).setRequired(true)));
   await i.showModal(modal);return;
  }
  if(i.isModalSubmit()&&i.customId.startsWith("report-message:")){
   const id=i.customId.slice("report-message:".length),p=pending.get(id);
   if(!p||p.reporterId!==i.user.id||p.guildId!==i.guildId||p.expires<Date.now())return void await i.reply({content:"Report form expired. Select the message again.",ephemeral:true});
   pending.delete(id);await i.deferReply({ephemeral:true});
   try{const ref=await submit({guild:i.guild,reporterId:i.user.id,targetId:p.targetId,link:p.link,description:i.fields.getTextInputValue("description"),category:i.fields.getTextInputValue("category").trim().toLowerCase(),attachments:[...i.fields.getUploadedFiles("evidence",true).values()]});await i.editReply(`Report submitted privately for staff review. Reference: ${ref}`);}catch(e){await i.editReply(e instanceof Error?e.message:"Could not submit report.");}
  }
 })().catch(e=>console.error("[report interaction]",e));});
}
