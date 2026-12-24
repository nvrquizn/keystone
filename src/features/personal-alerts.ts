import { ChannelType, EmbedBuilder, Events, PermissionFlagsBits as P, type Client, type Guild, type GuildBasedChannel, type GuildMember, type Message, type PartialMessage, type TextChannel } from "discord.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { getGuildSettings } from "../storage/settings.js";
import { channelNameKey, INACTIVITY_MS, isTicketChannel, matchPersonalKeywords, recentPings, shouldSendCheckIn } from "./personal-alerts-core.js";

type Alert = { messageId: string; channelId: string; author: string; url: string; content: string; keywords: string[]; at: number };
type PingRecords = Record<string, number[]>;
const EMPTY_PINGS: PingRecords = {};
const QUEUE_LIMIT = 5000;
const QUEUE_TTL = 24 * 60 * 60_000;
const DM_WINDOW = 20_000;
const RETRY_DELAY = 5 * 60_000;
const snowflake = /^\d{17,20}$/;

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

async function resolveGeneral(guild: Guild, configuredId: string | undefined): Promise<TextChannel | undefined> {
  // The server uses decorative emoji prefixes, so match the normalized name
  // exactly. Never guess if more than one eligible channel is named general.
  const settings = await getGuildSettings(guild.id);
  const publicRoles = [...guild.roles.cache.values()].filter(role =>
    !role.permissions.has(P.Administrator) &&
    (role.id === guild.id || ["verified","adventurer","member","members"].includes(channelNameKey(role.name)) ||
      settings.leveling.tiers.some(tier => tier.roleId === role.id)));
  const candidates = [...guild.channels.cache.values()].filter((ch): ch is TextChannel =>
    ch.type === ChannelType.GuildText && !hasTicketMetadata(ch) &&
    (configuredId ? ch.id === configuredId : channelNameKey(ch.name) === "general") &&
    !Object.values(settings.logs).includes(ch.id) &&
    ![settings.prevention.flagsChannelId, settings.prevention.reportsChannelId].includes(ch.id) &&
    publicRoles.some(role => ch.permissionsFor(role)?.has(P.ViewChannel)) &&
    Boolean(guild.members.me && ch.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages])));
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function registerPersonalAlerts(client: Client, guildId: string): void {
  const userId = process.env.KEYSTONE_PERSONAL_ALERT_USER_ID?.trim();
  const channelId = process.env.KEYSTONE_PERSONAL_GENERAL_CHANNEL_ID?.trim() || undefined;
  if (!userId) return; // Opt-in per deployment; never hard-code a Discord user ID.
  if (!snowflake.test(userId) || (channelId && !snowflake.test(channelId))) {
    console.warn("[personal alerts] invalid configuration; feature disabled");
    return;
  }

  const key = `${guildId}:${userId}`;
  const queue = new Map<string, Alert>();
  const seen = new Map<string, number>();
  let dropped = 0;
  let lastActivity = Date.now(); // After any restart, wait for a fresh inactivity interval.
  let nextDmAttempt = 0;
  let dmRunning = false, pingRunning = false, firstDmDelivered = false;
  let generalUnavailable = false;
  let stateReady = false;
  const active = () => { lastActivity = Date.now(); };

  const capture = (message: Message | PartialMessage) => {
    if (message.guildId !== guildId || !message.author || message.author.bot || message.webhookId) return;
    if (message.author.id === userId) { active(); return; }
    if (!message.content || !message.guild || seen.has(message.id)) return;
    const keywords = matchPersonalKeywords(message.content, userId);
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
  client.on(Events.InteractionCreate, interaction => {
    if (interaction.guildId === guildId && interaction.user.id === userId) active();
  });
  client.on(Events.MessageReactionAdd, (reaction, user) => {
    if (reaction.message.guildId === guildId && user.id === userId) active();
  });
  client.on(Events.VoiceStateUpdate, (_old, state) => {
    if (state.guild.id === guildId && state.id === userId) active();
  });

  async function recipient(): Promise<GuildMember | undefined> {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) return;
    return guild.members.cache.get(userId!) ?? await guild.members.fetch(userId!).catch(() => undefined);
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
        console.info("[personal alerts] first keyword DM delivered successfully");
        firstDmDelivered = true;
      }
      for (const alert of batch) queue.delete(alert.messageId);
      dropped = Math.max(0,dropped-missed);
      // Drain backlog faster than the ordinary batch window without flooding Discord.
      if (queue.size) nextDmAttempt = Date.now()+1500;
    } catch (error) {
      nextDmAttempt = Date.now()+RETRY_DELAY;
      console.warn("[personal alerts] DM delivery failed; retrying later", error instanceof Error ? error.name : "unknown error");
    } finally {dmRunning=false;}
  };

  const checkIn = async () => {
    if (!stateReady || pingRunning || !client.isReady()) return;
    pingRunning=true;
    try {
      const member = await recipient();
      if (!member) return;
      const now=Date.now();
      const records=await readJson("personal-alert-checkins",EMPTY_PINGS);
      if (!shouldSendCheckIn(now,lastActivity,records[key]??[],Boolean(member.voice.channelId))) return;
      const general = await resolveGeneral(member.guild,channelId);
      if (!general || !canRead(general,member)) {
        if (!generalUnavailable) console.warn("[personal alerts] no unique eligible general channel; check-ins suspended");
        generalUnavailable=true; return;
      }
      generalUnavailable=false;
      let reserved=false;
      // Persist the reservation before sending, so restarts and failures never
      // allow a burst of retry pings. A failed send consumes that attempt.
      await updateJson("personal-alert-checkins",EMPTY_PINGS,records=>{
        const at=Date.now();
        if (shouldSendCheckIn(at,lastActivity,records[key]??[],Boolean(member.voice.channelId))) {
          records[key]=[...recentPings(records[key]??[],at),at];
          reserved=true;
        }
      });
      if (!reserved || Date.now()-lastActivity < INACTIVITY_MS || member.voice.channelId) return;
      await general.send({content:`Hey <@${userId}> — quick check-in!`,allowedMentions:{parse:[],users:[userId!]}});
      console.info("[personal alerts] inactivity check-in delivered");
    } catch (error) {
      console.warn("[personal alerts] check-in not delivered",error instanceof Error?error.name:"unknown error");
    } finally {pingRunning=false;}
  };

  client.once(Events.ClientReady, () => {
    void (async()=>{
      await recipient(); // Populate the member cache even if the recipient is initially offline.
      await readJson("personal-alert-checkins",EMPTY_PINGS);
      stateReady=true;
      console.info("[personal alerts] keyword DMs enabled; inactivity check-in timer enabled");
      // Verify the destination early without posting a test ping.
      const guild=client.guilds.cache.get(guildId);
      if (guild) {
        const general=await resolveGeneral(guild,channelId);
        console.info(general ? "[personal alerts] general check-in destination resolved" : "[personal alerts] general destination not uniquely eligible; no ping will be sent");
      }
    })().catch(error=>console.warn("[personal alerts] startup check failed",error instanceof Error?error.name:"unknown error"));
    let lastFlush=0;
    setInterval(()=>{
      const now=Date.now();
      if (now-lastFlush>=DM_WINDOW || (queue.size>4 && now-lastFlush>=1500)) {
        lastFlush=now; void flush();
      }
    },1500).unref();
    setInterval(()=>{void checkIn();},60_000).unref();
  });
}
