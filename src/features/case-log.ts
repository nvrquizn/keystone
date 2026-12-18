import { AttachmentBuilder, PermissionFlagsBits, type Client, type Guild } from "discord.js";
import { getGuildSettings } from "../storage/settings.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { getAudit } from "./moderation-workflow.js";
import { collectCases, formatCase } from "./case-log-core.js";
import { listEvidence, evidenceFile } from "./case-evidence.js";

type Publication = { channelId: string; messageId: string; revision: string };
type State = { guilds: Record<string, Record<string, Publication>> };
const empty: State = { guilds: {} };
async function publishGuild(guild: Guild): Promise<void> {
  const settings = await getGuildSettings(guild.id);
  if (!settings.logs.cases || !settings.caseLogEnabledAt) return;
  const channel = await guild.channels.fetch(settings.logs.cases).catch(()=>null);
  if (!channel?.isSendable() || !("permissionsFor" in channel) || channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) return;
  const audit = await getAudit(guild.id);
  const published = (await readJson<State>("case-log-publications",empty)).guilds[guild.id] ?? {};
  for (const [id,records] of collectCases(audit)) {
    if (!records[0]?.groupId || !records.some(a=>a.at>=settings.caseLogEnabledAt!)) continue;
    const actionIds = new Set(records.map(a=>a.id));
    const updates = audit.filter(a=>a.action==="case.evidence-add" && a.linkedCase && actionIds.has(a.linkedCase));
    const revision = [...records,...updates].map(a=>a.id).join(":");
    const before = published[id];
    if (before?.channelId === channel.id && before.revision === revision) continue;
    const list = (await Promise.all(records.map(async a => (await listEvidence(guild.id,a.id)).map(e=>({actionId:a.id,entry:e}))))).flat();
    const files: AttachmentBuilder[] = [];
    let bytes = 0;
    const full = formatCase(records);
    let content = full;
    if (full.length > 1700) {
      const detail = Buffer.from(full);
      files.push(new AttachmentBuilder(detail,{name:"case-details.txt"})); bytes += detail.length;
      content = full.slice(0,1550)+"\n… Full record in case-details.txt.";
    }
    let included = 0;
    for (const item of list) {
      if (files.length >= 10 || bytes + item.entry.size > 10*1024*1024) continue;
      files.push(evidenceFile(guild.id,item.actionId,item.entry)); bytes += item.entry.size; included++;
    }
    if (included < list.length) content += "\nAdditional evidence available via /case view and /case evidence.";
    const payload = {content,files,allowedMentions:{parse:[] as never[]}};
    // Recheck the current destination before publishing potentially sensitive staff material.
    const latest = await getGuildSettings(guild.id);
    if (latest.logs.cases !== channel.id || channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) return;
    let messageId: string;
    if (before?.channelId === channel.id) {
      try { messageId = (await channel.messages.edit(before.messageId,{...payload,attachments:[]})).id; }
      catch (err) {
        if ((err as {code?:number}).code !== 10008) throw err;
        messageId = (await channel.send(payload)).id;
      }
    } else messageId = (await channel.send(payload)).id;
    await updateJson<State>("case-log-publications",empty,data=>{
      (data.guilds[guild.id] ??= {})[id]={channelId:channel.id,messageId,revision};
    });
  }
}
export function registerCaseLogWorker(client: Client): void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { for (const guild of client.guilds.cache.values()) await publishGuild(guild).catch(e=>console.error("[case-log]", e instanceof Error?e.name:"error")); }
    finally { running = false; }
  };
  client.once("clientReady",()=>{void tick();setInterval(()=>void tick(),10_000).unref();});
}
