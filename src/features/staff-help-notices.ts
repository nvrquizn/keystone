import { ChannelType, Events, PermissionFlagsBits as P, type Client } from "discord.js";
import { isTicketChannel } from "./personal-alerts-core.js";

export const STAFF_HELP_WINDOW_MS = 5 * 60_000;
export const STAFF_HELP_MEMBER_COOLDOWN_MS = 10 * 60_000;
export const STAFF_HELP_CHANNEL_COOLDOWN_MS = 30_000;
export const STAFF_HELP_THRESHOLD = 3;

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
  messages: Map<string, number>;
  cooldownUntil: number;
};

/** Rolling, per-member message counts across channels. One message counts once,
 * even when both staff roles are mentioned. All state is short-lived in memory. */
export class StaffHelpTracker {
  private readonly members = new Map<string, MemberState>();
  private readonly channels = new Map<string, number>();

  record(guildId: string, userId: string, channelId: string, messageId: string, now: number): boolean {
    const memberKey = guildId + ":" + userId;
    const channelKey = guildId + ":" + channelId;
    const state = this.members.get(memberKey) ?? { messages: new Map<string, number>(), cooldownUntil: 0 };
    this.members.set(memberKey, state);
    for (const [id, at] of state.messages) if (now - at > STAFF_HELP_WINDOW_MS) state.messages.delete(id);
    if (state.cooldownUntil > now || state.messages.has(messageId)) return false;
    state.messages.set(messageId, now);
    // Only the most recent three distinct messages are needed, even during channel cooldown.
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
      for (const [id, at] of state.messages) if (now - at > STAFF_HELP_WINDOW_MS) state.messages.delete(id);
      if (!state.messages.size && state.cooldownUntil <= now) this.members.delete(key);
    }
    for (const [key, until] of this.channels) if (until <= now) this.channels.delete(key);
  }
}

export function registerStaffHelpNotices(client: Client, guildId: string): void {
  const tracker = new StaffHelpTracker();
  setInterval(() => tracker.prune(Date.now()), 60_000).unref();

  client.on(Events.MessageCreate, async message => {
    if (!message.inGuild() || message.guildId !== guildId || message.author.bot || message.webhookId) return;
    // Only real Discord role mentions count, not typed role names or individual staff mentions.
    if (!message.mentions.roles.some(role => role.id !== guildId && isModeratorRoleName(role.name))) return;
    const member = message.member;
    if (!member || member.permissions.has(P.Administrator) ||
        member.roles.cache.some(role => isModeratorRoleName(role.name))) return;

    // Users already in a support ticket need not be directed to open another one.
    const source = message.channel;
    if (source.type === ChannelType.PrivateThread ||
        isTicketChannel(source.name, "topic" in source ? source.topic : undefined) ||
        isTicketPanelName(source.name)) return;
    if (source.isThread() && source.parent &&
        isTicketChannel(source.parent.name, "topic" in source.parent ? source.parent.topic : undefined)) return;

    if (!tracker.record(guildId, message.author.id, message.channelId, message.id, Date.now())) return;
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
