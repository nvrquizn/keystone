import { requireStaff, canTarget } from "../lib/permissions.js";
import { recordAction } from "../features/moderation-workflow.js";
import {
  ChannelType, EmbedBuilder, MessageFlags, PermissionFlagsBits as P, SlashCommandBuilder,
} from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { sendLog } from "../lib/logging.js";
import {
  applyForumRestriction, configureRestrictedForums, getForumRestrictionState, liftForumRestriction,
} from "../features/forum-restrictions.js";
import { formatForumRestrictionDuration, parseForumRestrictionDuration } from "../features/forum-restrictions-core.js";

const ephemeral = MessageFlags.Ephemeral;
function when(timestamp: number): string {
  return "<t:" + Math.floor(timestamp / 1000) + ":F>";
}

export const forumRestrictCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("forumrestrict")
    .setDescription("Temporarily prevent posting and replying in Game Ideas and Bug Reports.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addSubcommand(sub => sub.setName("setup")
      .setDescription("Configure the two forums (administrators only).")
      .addChannelOption(o => o.setName("ideas")
        .setDescription("Game Ideas forum").addChannelTypes(ChannelType.GuildForum).setRequired(true))
      .addChannelOption(o => o.setName("bugs")
        .setDescription("Bug Reports forum").addChannelTypes(ChannelType.GuildForum).setRequired(true)))
    .addSubcommand(sub => sub.setName("add")
      .setDescription("Restrict a member in BOTH forums for up to 28 days.")
      .addUserOption(o => o.setName("user").setDescription("Member to restrict").setRequired(true))
      .addStringOption(o => o.setName("duration")
        .setDescription("Duration, e.g. 2h, 12h, 1d, 7d (max 28d)").setRequired(true).setMaxLength(12))
      .addStringOption(o => o.setName("reason")
        .setDescription("Explain the forum misconduct").setRequired(true).setMaxLength(500)))
    .addSubcommand(sub => sub.setName("lift")
      .setDescription("Lift a member's forum restriction early.")
      .addUserOption(o => o.setName("user").setDescription("Restricted member").setRequired(true))
      .addStringOption(o => o.setName("reason")
        .setDescription("Reason for removing the restriction").setRequired(true).setMaxLength(500)))
    .addSubcommand(sub => sub.setName("status")
      .setDescription("Check a member's forum restriction and expiry.")
      .addUserOption(o => o.setName("user").setDescription("Member to check").setRequired(true)))
    .addSubcommand(sub => sub.setName("list")
      .setDescription("List active forum restrictions and their expiry times.")),
  async execute(i) {
    if (!i.inCachedGuild()) return;
    if (!(await requireStaff(i))) return;
    const sub = i.options.getSubcommand();
    await i.deferReply(sub==="add"||sub==="lift"?{}:{ flags: ephemeral });

    if (sub === "setup") {
      if (!i.memberPermissions?.has(P.Administrator)) {
        await i.editReply("Only administrators can configure the restricted forums.");
        return;
      }
      const ideas = i.options.getChannel("ideas", true);
      const bugs = i.options.getChannel("bugs", true);
      try {
        await configureRestrictedForums(i.guild, ideas.id, bugs.id);
        await i.editReply(
          "Forum restrictions configured:\nGame Ideas: <#" + ideas.id +
          ">\nBug Reports: <#" + bugs.id +
          ">\nNew restrictions will deny creating posts and sending replies **in both forums only**.");
      } catch (error) {
        await i.editReply("Setup failed: " + (error instanceof Error ? error.message : "Check bot permissions."));
      }
      return;
    }

    if (sub === "status" || sub === "list") {
      const state = await getForumRestrictionState(i.guildId);
      if (sub === "status") {
        const user = i.options.getUser("user", true);
        const r = state.restrictions[user.id];
        await i.editReply(!r
          ? "No recorded forum restriction for " + user.tag + "."
          : "**Forum restriction for " + user.tag + "**\nReason: " + r.reason +
            "\nIssued: " + when(r.issuedAt) + "\nExpires: " + when(r.expiresAt) +
            "\nApplies to: " + r.forums.map(f => "<#" + f.channelId + ">").join(", "));
        return;
      }
      const items = Object.values(state.restrictions).sort((a,b) => a.expiresAt - b.expiresAt);
      await i.editReply(items.length
        ? "**Forum restrictions (" + items.length + ")**\n" +
          items.slice(0, 20).map(r => "<@" + r.userId + "> — until " + when(r.expiresAt)).join("\n") +
          (items.length > 20 ? "\nShowing first 20; use /forumrestrict status for a specific user." : "")
        : "No forum restrictions are recorded.");
      return;
    }

    const user = i.options.getUser("user", true);
    if (user.bot || !(await canTarget(i,user.id))) { await i.editReply("You cannot moderate that member."); return; }
    if (sub === "add") {
      const durationText = i.options.getString("duration", true);
      const durationMs = parseForumRestrictionDuration(durationText);
      if (!durationMs) {
        await i.editReply("Invalid duration. Use 1m–28d, for example 3h, 1d, 3d, or 7d.");
        return;
      }
      const reason = i.options.getString("reason", true).trim();
      if (!reason) {
        await i.editReply("A reason is required.");
        return;
      }
      const member = await i.guild.members.fetch(user.id).catch(() => null);
      if (!member) {
        await i.editReply("The user must currently be a member of FERAL.");
        return;
      }
      try {
        const record = await applyForumRestriction(i.guild, member, i.user.id, durationMs, reason);
        const sent = await user.send({
          content: "**Your posting privileges in " + i.guild.name + "'s Game Ideas and Bug Reports forums have been temporarily restricted.**\n" +
            "Reason: " + reason + "\nDuration: " + formatForumRestrictionDuration(durationMs) +
            "\nRestrictions end: " + when(record.expiresAt) +
            "\nYou can still view the forums and use other channels, subject to their usual permissions.",
          allowedMentions: { parse: [] },
        }).then(() => true).catch(() => false);
        await recordAction(i.guild.id,{actorId:i.user.id,targetId:user.id,action:"forumrestrict.add",reason:reason+" | expires "+new Date(record.expiresAt).toISOString(),outcome:"succeeded",dmDelivered:sent});
        await sendLog(i.guild, "moderation", new EmbedBuilder().setColor(0xe6a45f)
          .setTitle("Forum restriction applied")
          .addFields(
            { name: "Member", value: user.tag + " (" + user.id + ")" },
            { name: "Moderator", value: i.user.tag + " (" + i.user.id + ")" },
            { name: "Reason", value: reason },
            { name: "Duration", value: formatForumRestrictionDuration(durationMs) },
            { name: "Expires", value: when(record.expiresAt) },
            { name: "Forums", value: record.forums.map(f => "<#" + f.channelId + ">").join(", ") },
            { name: "DM delivered", value: sent ? "Yes" : "No" },
          ).setTimestamp());
        await i.editReply("Restricted **" + user.username + " ("+user.id+")** from posting and replying in both forums until " +
          when(record.expiresAt) + ". " + (sent ? "" : "Their DMs are closed."));
      } catch (error) {
        console.error("[forumrestrict] Apply failed:", error);
        await i.editReply("Could not apply restriction: " +
          (error instanceof Error ? error.message : "Check Keystone's Manage Roles permission and Railway logs.") +
          "\nIf permission restoration also failed, check /forumrestrict status and the channel overwrites.");
      }
      return;
    }

    if (sub === "lift") {
      const reason = i.options.getString("reason", true).trim();
      if (!reason) {
        await i.editReply("A reason is required.");
        return;
      }
      try {
        const lifted = await liftForumRestriction(i.guild, user.id);
        if (!lifted) {
          await i.editReply("No active forum restriction record exists for " + user.tag + ".");
          return;
        }
        const sent = await user.send({
          content: "Your temporary restriction in " + i.guild.name +
            "'s Game Ideas and Bug Reports forums has been lifted.\nReason: " + reason,
          allowedMentions: { parse: [] },
        }).then(() => true).catch(() => false);
        await recordAction(i.guild.id,{actorId:i.user.id,targetId:user.id,action:"forumrestrict.lift",reason,outcome:"succeeded",dmDelivered:sent});
        await sendLog(i.guild, "moderation", new EmbedBuilder().setColor(0x76a889)
          .setTitle("Forum restriction lifted")
          .addFields(
            { name: "Member", value: user.tag + " (" + user.id + ")" },
            { name: "Moderator", value: i.user.tag + " (" + i.user.id + ")" },
            { name: "Reason", value: reason },
            { name: "Previous restriction", value: lifted.reason },
            { name: "DM delivered", value: sent ? "Yes" : "No" },
          ).setTimestamp());
        await i.editReply("Lifted **" + user.username + " ("+user.id+")**'s forum restriction. " +
          (sent ? "" : "Their DMs are closed."));
      } catch (error) {
        console.error("[forumrestrict] Early lift failed:", error);
        await i.editReply("Could not fully lift restriction. Keystone will retry on expiry; see Railway logs.");
      }
    }
  },
};
