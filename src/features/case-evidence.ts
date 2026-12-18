import fs from "node:fs/promises";
import path from "node:path";
import { AttachmentBuilder, PermissionFlagsBits, type ChatInputCommandInteraction, type Guild, type User, type DMChannel } from "discord.js";
import { config } from "../config.js";
import { getGuildSettings } from "../storage/settings.js";

export const evidenceOptions = ["evidence", "evidence-2", "evidence-3"] as const;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 30;
type Evidence = { id: string; name: string; size: number; actorId: string; addedAt: number };
function directory(guildId: string, caseId: string): string {
  if (!/^\d{17,20}$/.test(guildId) || !/^[a-f0-9-]{8,36}$/i.test(caseId)) throw new Error("Invalid evidence case ID.");
  return path.join(config.DATA_DIR, "case-evidence", guildId, caseId);
}
export async function listEvidence(guildId: string, caseId: string): Promise<Evidence[]> {
  const dir = directory(guildId,caseId);
  try {
    const names = (await fs.readdir(dir)).filter(n=>/^[a-f0-9-]{36}\.json$/.test(n));
    const items = await Promise.all(names.map(async n => JSON.parse(await fs.readFile(path.join(dir,n),"utf8")) as Evidence));
    return items.sort((a,b)=>a.addedAt-b.addedAt || a.id.localeCompare(b.id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
function safeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._ -]/g,"_").slice(0,120) || "evidence";
}
export function evidenceFile(guildId: string, caseId: string, entry: Evidence): AttachmentBuilder {
  if (!/^[a-f0-9-]{36}$/.test(entry.id)) throw new Error("Invalid evidence file ID.");
  return new AttachmentBuilder(path.join(directory(guildId,caseId),entry.id+".bin"),{name:entry.name});
}

const locks = new Set<string>();
export async function archiveEvidence(i: ChatInputCommandInteraction, caseId: string): Promise<AttachmentBuilder[]> {
  if (!i.guildId) throw new Error("Evidence requires a server.");
  // Only read options declared on this command/subcommand.
  const incoming = evidenceOptions.flatMap(name => { const a = i.options.getAttachment(name); return a ? [a] : []; });
  if (!incoming.length) return [];
  if (incoming.reduce((n,a)=>n+a.size,0)>MAX_BYTES) throw new Error("Evidence exceeds 10 MiB combined. Compress the media or attach it separately.");
  const guildId = i.guildId, dir = directory(guildId,caseId);
  if (locks.has(dir)) throw new Error("Evidence is already being added to this case.");
  locks.add(dir);
  const created:string[] = [];
  try {
    if ((await listEvidence(guildId,caseId)).length + incoming.length > MAX_FILES) throw new Error("Case evidence limit reached (30 files).");
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const result: AttachmentBuilder[] = [];
    let total=0;
    for (const attachment of incoming) {
      const url = new URL(attachment.url);
      // Slash-command uploads may use Discord's short-lived ephemeral attachment route.
      const attachmentPath = url.pathname.startsWith("/attachments/") || url.pathname.startsWith("/ephemeral-attachments/");
      if (url.protocol !== "https:" || url.port || url.username || url.password || !["cdn.discordapp.com","media.discordapp.net"].includes(url.hostname) || !attachmentPath) throw new Error("Evidence must be a Discord-uploaded attachment.");
      const response = await fetch(url,{redirect:"error",signal:AbortSignal.timeout(30_000)});
      if (!response.ok || !response.body) throw new Error("Could not download evidence. Please upload it again.");
      const reader=response.body.getReader(), chunks:Uint8Array[]=[];
      let size=0;
      try {
        while (true) {
          const {done,value}=await reader.read();
          if (done) break;
          size+=value.byteLength; total+=value.byteLength;
          if (total>MAX_BYTES || size>attachment.size) throw new Error("Evidence download exceeds the allowed size.");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(()=>undefined); }
      if (size!==attachment.size) throw new Error("Evidence download was incomplete.");
      const entry = {id:crypto.randomUUID(), name:safeName(attachment.name), size, actorId:i.user.id, addedAt:Date.now()};
      const file=path.join(dir,entry.id+".bin"), manifest=path.join(dir,entry.id+".json");
      created.push(file,manifest);
      await fs.writeFile(file,Buffer.concat(chunks),{mode:0o600,flag:"wx"});
      await fs.writeFile(manifest,JSON.stringify(entry),{mode:0o600,flag:"wx"});
      result.push(evidenceFile(guildId,caseId,entry));
    }
    return result;
  } catch (error) {
    await Promise.all(created.map(file=>fs.unlink(file).catch(()=>undefined)));
    throw error;
  } finally {locks.delete(dir);}
}

/** Do not mirror evidence into the general log fallback or a public moderation log. */
export async function logEvidence(guild: Guild, caseId: string, files: AttachmentBuilder[]): Promise<boolean> {
  if (!files.length) return true;
  const id=(await getGuildSettings(guild.id)).logs.moderation;
  const channel=id ? await guild.channels.fetch(id).catch(()=>null) : null;
  if (!channel?.isSendable() || !("permissionsFor" in channel) || channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)!==false) return false;
  return channel.send({content:`Evidence for moderation case \`${caseId}\`.`,files,allowedMentions:{parse:[]}}).then(()=>true).catch(()=>false);
}

export async function deliverNotice(user: User | DMChannel, content: string, files: AttachmentBuilder[] = []): Promise<boolean> {
  try { await user.send({content,files,allowedMentions:{parse:[]}}); return true; }
  catch {
    // A text-only notification is better than silence if Discord rejects the upload.
    if (files.length) await user.send({content:content+"\n\nEvidence could not be attached. Please contact staff to request it.",allowedMentions:{parse:[]}}).catch(()=>undefined);
    return false;
  }
}
