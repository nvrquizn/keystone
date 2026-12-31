import { ChannelType, EmbedBuilder, Events, PermissionFlagsBits as P, type Client, type GuildBasedChannel, type GuildMember, type Message, type PartialMessage } from "discord.js";
import { getGuildSettings } from "../storage/settings.js";
import { isTicketChannel, matchPersonalKeywords, personalAlertRecipients, type PersonalAlertRecipient } from "./personal-alerts-core.js";

type Alert = { messageId: string; channelId: string; author: string; url: string; content: string; keywords: string[]; at: number };
const QUEUE_LIMIT = 5000;
const QUEUE_TTL = 24 * 60 * 60_000;
const DM_WINDOW = 20_000;
const RETRY_DELAY = 5 * 60_000;

function hasTicketMetadata(channel: GuildBasedChannel): boolean {
  return isTicketChannel(channel.name, "topic" in channel ? channel.topic : undefined);
}

// Never forward ticket content or private threads. Check the recipient's existing
// Discord permissions rather than treating bot or administrator access as a grant.
function canRead(channel: GuildBasedChannel | undefined, member: GuildMember): boolean {
  if (!channel || hasTicketMetadata(channel) || channel.type === ChannelType.PrivateThread) return false;
  if (!channel.permissionsFor(member)?.has([P.ViewChannel, P.ReadMessageHistory])) return false;
  if (channel.isThread()) {
    const parent = channel.parent;
    if (!parent || hasTicketMetadata(parent) || !parent.permissionsFor(member)?.has([P.ViewChannel, P.ReadMessageHistory])) return false;
  }
  return true;
}

export function registerPersonalAlerts(client: Client, guildId: string): void {
  for (const recipient of personalAlertRecipients(process.env)) {
    registerRecipientAlerts(client, guildId, recipient);
  }
}

function registerRecipientAlerts(client: Client, guildId: string, {userId, profile}: PersonalAlertRecipient): void {
  const queue = new Map<string, Alert>();
  const seen = new Map<string, number>();
  let dropped = 0;
  let nextDmAttempt = 0;
  let dmRunning = false, firstDmDelivered = false;

  const capture = (message: Message | PartialMessage) => {
    if (message.guildId !== guildId || !message.author || message.author.bot || message.webhookId) return;
    if (message.author.id === userId) return;
    if (!message.content || !message.guild || seen.has(message.id)) return;
    const keywords = matchPersonalKeywords(message.content, userId, profile);
    if (!keywords.length) return;
    // A missing member or source permission fails closed.
    const member = message.guild.members.cache.get(userId);
    const source = message.guild.channels.cache.get(message.channelId);
    if (!member || !canRead(source, member)) return;
    seen.set(message.id, Date.now());
    if (queue.size >= QUEUE_LIMIT) {
      const oldest = queue.keys().next().value;
      if (oldest !== undefined) { queue.delete(oldest); dropped++; }
    }
    queue.set(message.id, {messageId:message.id,channelId:message.channelId,author:message.author.tag.slice(0,100),
      url:message.url,content:message.content,keywords,at:Date.now()});
  };

  client.on(Events.MessageCreate, capture);
  client.on(Events.MessageUpdate, (_old, message) => capture(message));
  async function recipient(): Promise<GuildMember | undefined> {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) return;
    return guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch(() => undefined);
  }

  const flush = async () => {
    if (dmRunning || !client.isReady() || Date.now() < nextDmAttempt) return;
    dmRunning = true;
    try {
      const now = Date.now();
      for (const [id, time] of seen) if (now-time > QUEUE_TTL) seen.delete(id);
      for (const [id, item] of queue) if (now-item.at > QUEUE_TTL) {queue.delete(id); dropped++;}
      if (!queue.size && !dropped) return;
      const member = await recipient();
      if (!member) return;
      const settings = await getGuildSettings(member.guild.id);
      const excluded = new Set([...Object.values(settings.logs),settings.prevention.flagsChannelId,settings.prevention.reportsChannelId]);
      // Recheck scope at delivery; do not DM content from a subsequently restricted channel.
      for (const [id, alert] of queue) {
        const source = member.guild.channels.cache.get(alert.channelId);
        if (!canRead(source, member) || excluded.has(alert.channelId) ||
          (source?.isThread() && source.parentId && excluded.has(source.parentId))) queue.delete(id);
      }
      if (!queue.size && !dropped) return;
      // Keep the total embed text comfortably under Discord's aggregate limit.
      // Distinct matching messages are not coalesced or suppressed.
      const batch = [...queue.values()].slice(0, 4);
      const missed = dropped;
      const embeds = batch.map(alert => {
        const excerpt = alert.content.length > 950 ? alert.content.slice(0, 950).trimEnd() + "…" : alert.content;
        return new EmbedBuilder().setColor(0x8297ab).setTitle("Keyword alert")
          .setDescription(`**Member:** ${alert.author}\n**Channel:** <#${alert.channelId}>\n**Matched:** ${alert.keywords.join(", ").slice(0,200)}\n\n${excerpt}\n\n[Jump to message](${alert.url})`)
          .setTimestamp(alert.at);
      });
      await member.send({
        content: `**Keystone • ${batch.length} matched message${batch.length === 1 ? "" : "s"}**` +
          (missed ? `\n${missed} older alert(s) expired or exceeded the pending queue while delivery was unavailable or backlogged.` : ""),
        embeds, allowedMentions:{parse:[]},
      });
      if (!firstDmDelivered) {
        console.info(`[personal alerts] ${profile}: first keyword DM delivered successfully`);
        firstDmDelivered = true;
      }
      for (const alert of batch) queue.delete(alert.messageId);
      dropped = Math.max(0,dropped-missed);
      // Drain backlog faster than the ordinary batch window without flooding Discord.
      if (queue.size) nextDmAttempt = Date.now()+1500;
    } catch (error) {
      nextDmAttempt = Date.now()+RETRY_DELAY;
      console.warn(`[personal alerts] ${profile}: DM delivery failed; retrying later`, error instanceof Error ? error.name : "unknown error");
    } finally {dmRunning=false;}
  };

  client.once(Events.ClientReady, () => {
    void (async()=>{
      await recipient(); // Populate the member cache even if the recipient is initially offline.
      console.info(`[personal alerts] ${profile}: keyword DMs enabled; no scheduled public pings`);
    })().catch(error=>console.warn("[personal alerts] startup check failed",error instanceof Error?error.name:"unknown error"));
    let lastFlush=0;
    setInterval(()=>{
      const now=Date.now();
      if (now-lastFlush>=DM_WINDOW || (queue.size>4 && now-lastFlush>=1500)) {
        lastFlush=now; void flush();
      }
    },1500).unref();
  });
}
