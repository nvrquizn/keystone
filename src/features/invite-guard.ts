import { ChannelType, EmbedBuilder, PermissionFlagsBits as P, type Message } from "discord.js";
import { config } from "../config.js";
import { memberHasScope } from "../lib/permissions.js";
import type { GuildSettings } from "../storage/schema.js";
import { privateStaffChannel } from "./prevention.js";
import { recordAction } from "./moderation-workflow.js";

// Match the invite hosts, not an unrelated lookalike domain or URL path.
// Discord's alternate invite URLs are equivalent to discord.gg invites.
export function discordInviteLinks(content: string): string[] {
  return [...new Set(content.match(/(?<![a-z0-9_./@%+\-])(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)[a-z0-9-]+/gi) ?? [])];
}

export function inviteEvidenceChannel(type: ChannelType, topic?: string | null, parentTopic?: string | null): boolean {
  return type === ChannelType.PrivateThread ||
    !!topic?.startsWith("FERAL ticket owner:") || !!parentTopic?.startsWith("FERAL ticket owner:");
}

const processing = new Set<string>();

// A matched invitation is a moderation alert, not an automatic warning or ban.
export async function handleInviteGuard(message: Message, settings: GuildSettings): Promise<boolean> {
  const guild = message.guild;
  const member = message.member;
  if (!guild || guild.id !== config.GUILD_ID || !settings.automod.inviteLinks ||
      !member || message.author.bot || message.webhookId || message.system) return false;
  const links = discordInviteLinks(message.content);
  if (!links.length) return false;
  const channel = message.channel;
  const topic = "topic" in channel ? channel.topic : undefined;
  const parentTopic = channel.isThread() && channel.parent && "topic" in channel.parent ? channel.parent.topic : undefined;
  if (inviteEvidenceChannel(channel.type, topic, parentTopic)) return false;
  if ([...Object.values(settings.logs), settings.prevention.flagsChannelId, settings.prevention.reportsChannelId].includes(message.channelId)) return false;
  if (member.permissions.has(P.ManageMessages) || await memberHasScope(member, "moderation.all")) return false;
  if (processing.has(message.id)) return true;
  processing.add(message.id);
  try {
    const deleted = await message.delete().then(() => true).catch(error => {
      console.warn("[inviteguard] Deletion failed", message.id, error);
      return false;
    });
    const evidence = new EmbedBuilder().setColor(deleted ? 0xe86767 : 0xe7b85c)
      .setTitle(deleted ? "AutoMod: Discord invite removed" : "AutoMod: Discord invite detected — deletion failed")
      .setDescription("Staff review required. No automatic warning or ban was issued.")
      .addFields(
        { name: "Member", value: `${message.author.tag} (${message.author.id})` },
        { name: "Channel", value: `<#${message.channelId}>` },
        { name: "Message ID", value: message.id },
        { name: "Invite link(s)", value: links.join("\n").slice(0, 1000) },
        { name: "Original message", value: message.content.slice(0, 1000) || "[No text]" },
        ...(message.content.length > 1000 ? [{ name: "Original message (continued)", value: message.content.slice(1000, 2000) }] : []),
      ).setTimestamp();
    // Only approved private destinations; never fall back to a public log channel.
    let delivered = false;
    for (const id of new Set([settings.prevention.flagsChannelId, settings.logs.moderation, settings.logs.messages])) {
      if (!id) continue;
      try {
        const destination = await privateStaffChannel(guild, id);
        if (!destination) continue;
        await destination.send({ embeds: [evidence], allowedMentions: { parse: [] } });
        delivered = true;
        break;
      } catch (error) { console.error("[inviteguard] Alert delivery failed", id, error); }
    }
    if (!delivered) console.error("[inviteguard] No approved private alert destination for message", message.id);
    await recordAction(guild.id, {
      actorId: guild.client.user.id, targetId: message.author.id, action: "automod.invite",
      reason: `Discord invitation in channel ${message.channelId}; staff alert ${delivered ? "delivered" : "not delivered"}`,
      outcome: deleted ? "succeeded" : "failed", incident: message.id,
    }).catch(error => console.error("[inviteguard] Audit failed", error));
    if (deleted && channel.isSendable()) {
      const reply = await channel.send({
        content: `<@${message.author.id}> please do not share Discord server invitations here.`,
        allowedMentions: { users: [message.author.id], parse: [] },
      }).catch(() => null);
      if (reply) setTimeout(() => void reply.delete().catch(() => undefined), 15_000).unref();
    }
    return true;
  } finally { processing.delete(message.id); }
}
