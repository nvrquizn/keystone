import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";

import type {
  TextChannel,
} from "discord.js";

import type {
  BotCommand,
} from "../lib/command.js";


import { ticketLocks, ticketAuthorized, hasTicketArchive } from "../features/tickets.js";
import { getGuildSettings } from "../storage/settings.js";

function looksLikeTicket(channel: TextChannel): boolean {
  return /^FERAL ticket owner:\d+/.test(channel.topic ?? "");
}

export const ticketAddCommand:
  BotCommand = {

  data: new SlashCommandBuilder()
    .setName("ticketadd")
    .setDescription(
      "Add a member to the current private ticket.",
    )
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(option =>
      option
        .setName("user")
        .setDescription(
          "Member to pull into this ticket",
        )
        .setRequired(true),
    ),

  async execute(interaction) {
    if (
      !interaction.inCachedGuild()
    ) {
      return;
    }

    const channel =
      interaction.channel;

    if (
      !channel ||
      channel.type !==
        ChannelType.GuildText
    ) {
      await interaction.reply({
        content:
          "Use this command inside a text ticket channel.",
        ephemeral: true,
      });

      return;
    }

    if (
      !looksLikeTicket(channel)
    ) {
      await interaction.reply({
        content:
          "This channel does not appear to be a private ticket.",
        ephemeral: true,
      });

      return;
    }

    const actor = await interaction.guild.members.fetch({user: interaction.user.id, force: true});
    if (!(await ticketAuthorized(actor, await getGuildSettings(interaction.guild.id), "tickets.members"))) return void await interaction.reply({content:"Ticket management permission required.",ephemeral:true});
    if (ticketLocks.has(channel.id)) return void await interaction.reply({content:"Another ticket operation is in progress.",ephemeral:true});
    ticketLocks.add(channel.id);
    try {
    await interaction.deferReply({ephemeral:true});
    await channel.fetch(true);
    if (await hasTicketArchive(channel) || channel.topic?.includes("privacy:owner-only") || channel.topic?.includes("status:closed")) {
      await interaction.editReply({content:"Members cannot be added to Owner Only or closed tickets.",});return;
    }
    const user =
      interaction.options.getUser(
        "user",
        true,
      );

    if (user.bot) {
      await interaction.editReply({
        content:
          "Bots cannot be pulled into tickets with this command.",
      });

      return;
    }

    const member =
      await interaction.guild.members
        .fetch(user.id)
        .catch(() => null);

    if (!member) {
      await interaction.editReply({
        content:
          "That user is not currently in the server.",
      });

      return;
    }

    const existing =
      channel.permissionOverwrites
        .cache
        .get(member.id);

    if (
      existing?.allow.has(
        PermissionFlagsBits.ViewChannel,
      )
    ) {
      await interaction.editReply({
        content:
          `${user.tag} already has access to this ticket.`,
      });

      return;
    }

    await channel
      .permissionOverwrites
      .edit(
        member,
        {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
          EmbedLinks: true,
        },
        {
          reason:
            `Added to ticket by ${interaction.user.tag} (${interaction.user.id})`,
        },
      );

    await channel.send({
      content:
        `<@${user.id}> has been added to this ticket by <@${interaction.user.id}>.`,

      allowedMentions: {
        users: [
          user.id,
          interaction.user.id,
        ],
      },
    });

    await interaction.editReply({
      content:
        `Added ${user.tag} to ${channel}.`,
    });
    } catch(error) { console.error("[tickets] participant addition failed",error); await interaction.editReply("Could not add member. Check bot permissions.").catch(() => undefined); } finally { ticketLocks.delete(channel.id); }
  },
};
