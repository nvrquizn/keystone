import { ChannelType, Events, PermissionFlagsBits as P, type Client } from "discord.js";
import { isTicketChannel } from "./personal-alerts-core.js";

export const STAFF_HELP_WINDOW_MS = 5 * 60_000;
export const STAFF_HELP_MEMBER_COOLDOWN_MS = 10 * 60_000;
export const STAFF_HELP_CHANNEL_COOLDOWN_MS = 30_000;
export const STAFF_HELP_THRESHOLD = 2;

function normalizedName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function isModeratorRoleName(name: string): boolean {
  return /^(?:trial )?(?:mod|mods|moderator|moderators)$/.test(normalizedName(name));
}

export function isTicketPanelName(name: string): boolean {
  return normalizedName(name) === "open a ticket";
}

export function staffHelpNotice(ticketChannelId?: string): string {
  const ticket = ticketChannelId ? "<#" + ticketChannelId + ">" : "#open-a-ticket";
  return "Moderators may be unavailable at this time. If you require assistance, please open a ticket in " + ticket + " or use `/report` to report a rule violation instead of repeatedly pinging staff.";
}

type MemberState = {
  messages: Map<string, { at: number; channelKey: string }>;
  cooldownUntil: number;
};

/** Rolling, per-member message counts across channels. One message counts once,
 * even when both staff roles are mentioned. All state is short-lived in memory. */
export class StaffHelpTracker {
  private readonly members = new Map<string, MemberState>();
  private readonly channels = new Map<string, number>();
  private readonly staffActivity = new Map<string, number>();

  /** Any recent staff message in the same channel counts as availability, not
   * necessarily a reply. Activity in unrelated channels does not suppress help. */
  staffSpoke(guildId: string, channelId: string, now: number): void {
    this.staffActivity.set(guildId + ":" + channelId, now);
  }

  private staffRecentlyActive(channelKey: string, now: number): boolean {
    const at = this.staffActivity.get(channelKey);
    return at !== undefined && now - at <= STAFF_HELP_WINDOW_MS;
  }

  private pruneMessages(state: MemberState, now: number): void {
    for (const [id, ping] of state.messages) {
      const staffAt = this.staffActivity.get(ping.channelKey);
      if (now - ping.at > STAFF_HELP_WINDOW_MS || (staffAt !== undefined && staffAt >= ping.at))
        state.messages.delete(id);
    }
  }

  record(guildId: string, userId: string, channelId: string, messageId: string, now: number): boolean {
    const memberKey = guildId + ":" + userId;
    const channelKey = guildId + ":" + channelId;
    if (this.staffRecentlyActive(channelKey, now)) return false;
    const state = this.members.get(memberKey) ?? { messages: new Map<string, {at: number; channelKey: string}>(), cooldownUntil: 0 };
    this.members.set(memberKey, state);
    this.pruneMessages(state, now);
    if (state.cooldownUntil > now || state.messages.has(messageId)) return false;
    state.messages.set(messageId, { at: now, channelKey });
    // Only the most recent two distinct messages are needed, even during channel cooldown.
    while (state.messages.size > STAFF_HELP_THRESHOLD) state.messages.delete(state.messages.keys().next().value!);
    if (state.messages.size < STAFF_HELP_THRESHOLD || (this.channels.get(channelKey) ?? 0) > now) return false;

    // Reserve both cooldowns synchronously before sending the asynchronous reply.
    state.messages.clear();
    state.cooldownUntil = now + STAFF_HELP_MEMBER_COOLDOWN_MS;
    this.channels.set(channelKey, now + STAFF_HELP_CHANNEL_COOLDOWN_MS);
    return true;
  }

  prune(now: number): void {
    for (const [key, state] of this.members) {
      this.pruneMessages(state, now);
      if (!state.messages.size && state.cooldownUntil <= now) this.members.delete(key);
    }
    for (const [key, until] of this.channels) if (until <= now) this.channels.delete(key);
    for (const [key, at] of this.staffActivity) if (now - at > STAFF_HELP_WINDOW_MS) this.staffActivity.delete(key);
  }
}

export function registerStaffHelpNotices(client: Client, guildId: string): void {
  const tracker = new StaffHelpTracker();
  setInterval(() => tracker.prune(Date.now()), 60_000).unref();

  client.on(Events.MessageCreate, async message => {
    if (!message.inGuild() || message.guildId !== guildId || message.author.bot || message.webhookId) return;
    const member = message.member;
    if (!member) return;
    const isModerator = member.roles.cache.some(role => isModeratorRoleName(role.name));
    // Only real Discord role mentions count, not typed role names or individual staff mentions.
    // Moderator messages are checked even when they contain no role mentions.
    if (!isModerator && (member.permissions.has(P.Administrator) ||
        !message.mentions.roles.some(role => role.id !== guildId && isModeratorRoleName(role.name)))) return;

    // Users already in a support ticket need not be directed to open another one.
    const source = message.channel;
    if (source.type === ChannelType.PrivateThread ||
        isTicketChannel(source.name, "topic" in source ? source.topic : undefined) ||
        isTicketPanelName(source.name)) return;
    if (source.isThread() && source.parent &&
        isTicketChannel(source.parent.name, "topic" in source.parent ? source.parent.topic : undefined)) return;

    const now = Date.now();
    if (isModerator) {
      tracker.staffSpoke(guildId, message.channelId, now);
      return;
    }
    if (!tracker.record(guildId, message.author.id, message.channelId, message.id, now)) return;
    try {
      const panels = message.guild.channels.cache.filter(channel =>
        channel.type === ChannelType.GuildText && isTicketPanelName(channel.name) &&
        channel.permissionsFor(member)?.has(P.ViewChannel) === true);
      // Only link an unambiguous, accessible ticket panel.
      await message.reply({
        content: staffHelpNotice(panels.size === 1 ? panels.first()?.id : undefined),
        allowedMentions: { parse: [], repliedUser: false },
      });
    } catch (error) {
      console.warn("[staff help notice] Reply failed", error instanceof Error ? error.name : "unknown error");
    }
  });
}
