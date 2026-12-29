import { EmbedBuilder, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { canTarget, memberHasScope, requireStaff } from "../lib/permissions.js";
import { sendLog } from "../lib/logging.js";
import { recordAction } from "../features/moderation-workflow.js";
import { parseForumRestrictionDuration, formatForumRestrictionDuration } from "../features/forum-restrictions-core.js";
import { addTicketRestriction, getTicketRestriction, liftTicketRestriction, listTicketRestrictions } from "../features/ticket-restrictions.js";

const when = (ms: number) => `<t:${Math.floor(ms / 1000)}:F>`;

export const ticketRestrictCommand: BotCommand = {
  data: new SlashCommandBuilder().setName("ticketrestrict").setDescription("Temporarily restrict a member from opening new tickets.")
    .setDMPermission(false).setDefaultMemberPermissions(null)
    .addSubcommand(s => s.setName("add").setDescription("Prevent a member opening tickets for up to 28 days.")
      .addUserOption(o => o.setName("user").setDescription("Member to restrict").setRequired(true))
      .addStringOption(o => o.setName("duration").setDescription("Duration (e.g. 2h, 1d, 7d; maximum 28d)").setRequired(true).setMaxLength(12))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the restriction").setRequired(true).setMaxLength(500)))
    .addSubcommand(s => s.setName("lift").setDescription("Lift a ticket restriction before it expires.")
      .addUserOption(o => o.setName("user").setDescription("Restricted member").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for lifting it").setRequired(true).setMaxLength(500)))
    .addSubcommand(s => s.setName("status").setDescription("Check a member's active ticket restriction.")
      .addUserOption(o => o.setName("user").setDescription("Member to check").setRequired(true)))
    .addSubcommand(s => s.setName("list").setDescription("List active ticket restrictions.")),
  async execute(i) {
    if (!i.inCachedGuild() || !(await requireStaff(i))) return;
    const sub = i.options.getSubcommand();
    await i.deferReply(sub === "status" || sub === "list" ? { flags: MessageFlags.Ephemeral } : {});
    if (sub === "list") {
      const records = await listTicketRestrictions(i.guildId);
      await i.editReply({ content: records.length ? `**Active ticket restrictions (${records.length})**\n` +
        records.slice(0, 20).map(r => `<@${r.userId}> — until ${when(r.expiresAt)}`).join("\n") +
        (records.length > 20 ? "\nShowing the first 20; use /ticketrestrict status for an individual member." : "") : "No active ticket restrictions.", allowedMentions: { parse: [] } });
      return;
    }
    const user = i.options.getUser("user", true);
    if (sub === "status") {
      const r = await getTicketRestriction(i.guildId, user.id);
      await i.editReply({ content: r ? `**Ticket restriction — ${user.tag}**\nReason: ${r.reason}\nIssued by: <@${r.moderatorId}>\nIssued: ${when(r.issuedAt)}\nExpires: ${when(r.expiresAt)}` : `No active ticket restriction for ${user.tag}.`, allowedMentions: { parse: [] } });
      return;
    }
    const reason = i.options.getString("reason", true).trim();
    if (!reason) { await i.editReply("A reason is required."); return; }
    if (user.bot || !(await canTarget(i, user.id))) { await i.editReply("You cannot moderate that member."); return; }
    try {
      if (sub === "add") {
        const duration = parseForumRestrictionDuration(i.options.getString("duration", true));
        if (!duration) { await i.editReply("Invalid duration. Use 1m–28d, for example 2h or 3d."); return; }
        const member = await i.guild.members.fetch({ user: user.id, force: true }).catch(() => null);
        if (!member) { await i.editReply("The user must currently be a server member."); return; }
        if (member.permissions.any([P.Administrator, P.ManageMessages, P.ModerateMembers]) || await memberHasScope(member, "moderation.all")) {
          await i.editReply("This restriction cannot be applied to moderators or administrators."); return;
        }
        const record = await addTicketRestriction(i.guildId, user.id, i.user.id, duration, reason);
        const sent = await user.send({ content: `**Your ability to open tickets in ${i.guild.name} has been temporarily restricted.**\nReason: ${reason}\nDuration: ${formatForumRestrictionDuration(duration)}\nExpires: ${when(record.expiresAt)}\nYou may still access existing tickets and other server channels, subject to their usual permissions.`, allowedMentions: { parse: [] } }).then(() => true).catch(() => false);
        await recordAction(i.guildId, { actorId: i.user.id, targetId: user.id, action: "ticketrestrict.add", reason, expiresAt: record.expiresAt, durationMs: duration, outcome: "succeeded", dmDelivered: sent }).catch(error => console.error("[ticketrestrict] Audit failed", error));
        await sendLog(i.guild, "moderation", new EmbedBuilder().setColor(0xe6a45f).setTitle("Ticket restriction applied").addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Moderator", value: `${i.user.tag} (${i.user.id})` },
          { name: "Reason", value: reason },
          { name: "Expires", value: when(record.expiresAt) },
          { name: "DM delivered", value: sent ? "Yes" : "No" },
        ).setTimestamp()).catch(error => console.error("[ticketrestrict] Log failed", error));
        await i.editReply(`Restricted **${user.tag}** from opening new tickets until ${when(record.expiresAt)}.${sent ? "" : " Their DMs could not be delivered."}`);
      } else if (sub === "lift") {
        const record = await liftTicketRestriction(i.guildId, user.id);
        if (!record) { await i.editReply(`No active ticket restriction for ${user.tag}.`); return; }
        const sent = await user.send({ content: `Your temporary ticket restriction in ${i.guild.name} has been lifted.\nReason: ${reason}`, allowedMentions: { parse: [] } }).then(() => true).catch(() => false);
        await recordAction(i.guildId, { actorId: i.user.id, targetId: user.id, action: "ticketrestrict.lift", reason, outcome: "succeeded", dmDelivered: sent }).catch(error => console.error("[ticketrestrict] Audit failed", error));
        await sendLog(i.guild, "moderation", new EmbedBuilder().setColor(0x76a889).setTitle("Ticket restriction lifted").addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Moderator", value: `${i.user.tag} (${i.user.id})` },
          { name: "Reason", value: reason },
          { name: "Previous expiry", value: when(record.expiresAt) },
          { name: "DM delivered", value: sent ? "Yes" : "No" },
        ).setTimestamp()).catch(error => console.error("[ticketrestrict] Log failed", error));
        await i.editReply(`Lifted **${user.tag}**'s ticket restriction.${sent ? "" : " Their DMs could not be delivered."}`);
      }
    } catch (error) {
      console.error("[ticketrestrict]", error);
      await i.editReply(error instanceof Error ? error.message : "Could not update the restriction.");
    }
  },
};
