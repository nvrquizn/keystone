import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type TextChannel,
} from "discord.js";
import { getGuildSettings, updateGuildSettings } from "../storage/settings.js";
import { sendLog } from "../lib/logging.js";

export const TICKET_OPEN_ID = "feral:ticket:open";
export const TICKET_CATEGORY_ID = "feral:ticket:category";
export const TICKET_CLOSE_ID = "feral:ticket:close";
export const TICKET_OWNER_ONLY_ID = "feral:ticket:owner-only";
export const TICKET_DELETE_ID = "feral:ticket:delete";
const CONFIRM_PREFIX = "feral:ticket:confirm:";
const CANCEL_PREFIX = "feral:ticket:cancel:";
const ticketLocks = new Set<string>();
const pendingClose = new Map<string, { channelId: string; userId: string; expires: number }>();

type TicketKind = "game" | "server" | "creator" | "other";

const TICKET_KINDS: Record<
  TicketKind,
  {
    label: string;
    description: string;
    emoji: string;
    categoryName: string;
  }
> = {
  game: {
    label: "Game Issues",
    description: "Bugs, exploiters, purchases, progress, or gameplay issues",
    emoji: "🎮",
    categoryName: "game issues",
  },
  server: {
    label: "Server Support",
    description: "Verification, Discord issues, reports, or moderation help",
    emoji: "🛠️",
    categoryName: "server support",
  },
  creator: {
    label: "Creator & Business",
    description: "Content creators, partnerships, press, or business inquiries",
    emoji: "🎥",
    categoryName: "creator business",
  },
  other: {
    label: "Other",
    description: "Anything that does not fit the categories above",
    emoji: "📋",
    categoryName: "other",
  },
};

function safeName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28) || "member";
}

function normalizeCategoryName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function ticketOwnerId(channel: TextChannel): string | undefined {
  return channel.topic?.match(/owner:(\d+)/)?.[1];
}

function ticketNumber(channel: TextChannel): string | undefined {
  return channel.topic?.match(/number:(\d+)/)?.[1];
}

function isClosed(channel: TextChannel): boolean {
  return channel.topic?.includes("status:closed") ?? false;
}

function isOwnerOnly(channel: TextChannel): boolean {
  return channel.topic?.includes("privacy:owner-only") ?? false;
}

function buildTopic(
  ownerId: string,
  number: number,
  closed = false,
  ownerOnly = false,
): string {
  return `FERAL ticket owner:${ownerId} number:${number} status:${
    closed ? "closed" : "open"
  } privacy:${ownerOnly ? "owner-only" : "staff"}`;
}

function openControls(ownerOnly = false) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_CLOSE_ID)
        .setLabel("Close")
        .setStyle(ButtonStyle.Danger),

      new ButtonBuilder()
        .setCustomId(TICKET_OWNER_ONLY_ID)
        .setLabel(ownerOnly ? "Owner Only Enabled" : "Owner Only")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(ownerOnly),
    ),
  ];
}

function closedControls() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_DELETE_ID)
        .setLabel("Delete")
        .setStyle(ButtonStyle.Danger),
    ),
  ];
}

export function ticketPanelComponents() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_OPEN_ID)
        .setLabel("Open a ticket")
        .setStyle(ButtonStyle.Primary),
    ),
  ];
}

function ticketCategoryPicker() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(TICKET_CATEGORY_ID)
    .setPlaceholder("What is your ticket about?")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      Object.entries(TICKET_KINDS).map(([value, config]) => ({
        label: config.label,
        description: config.description,
        emoji: config.emoji,
        value,
      })),
    );

  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ];
}

async function nextTicketNumber(guildId: string): Promise<number> {
  let number = 1;

  await updateGuildSettings(guildId, settings => {
    number = settings.tickets.nextNumber ?? 1;
    settings.tickets.nextNumber = number + 1;
  });

  return number;
}

function findCategoryForKind(
  guild: Guild,
  kind: TicketKind,
): string | undefined {
  const expected = TICKET_KINDS[kind].categoryName;

  const category = guild.channels.cache.find(channel => {
    if (channel.type !== ChannelType.GuildCategory) return false;

    return normalizeCategoryName(channel.name) === expected;
  });

  return category?.id;
}

async function createTicket(
  guild: Guild,
  member: GuildMember,
  kind: TicketKind,
): Promise<TextChannel> {
  const settings = await getGuildSettings(guild.id);

  const existing = guild.channels.cache.find(
    c =>
      c.type === ChannelType.GuildText &&
      c.topic?.includes(`FERAL ticket owner:${member.id}`) &&
      !c.topic?.includes("status:closed"),
  ) as TextChannel | undefined;

  if (existing) return existing;

  const categoryId = findCategoryForKind(guild, kind);

  if (!categoryId) {
    throw new Error(
      `I could not find the Discord category for "${TICKET_KINDS[kind].label}". Please tell staff.`,
    );
  }

  const number = await nextTicketNumber(guild.id);
  const numberText = String(number).padStart(4, "0");

  const overwrites: any[] = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];

  for (const roleId of settings.tickets.staffRoleIds) {
    overwrites.push({
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }

  // The guild owner always retains access, including Owner Only tickets.
  overwrites.push({
    id: guild.ownerId,
    allow: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.ManageMessages,
    ],
  });

  const channel = await guild.channels.create({
    name: `ticket-${numberText}-${safeName(member.user.username)}`,
    type: ChannelType.GuildText,
    parent: categoryId,
    topic: buildTopic(member.id, number),
    permissionOverwrites: overwrites,
  });

  const ticketKind = TICKET_KINDS[kind];

  await channel.send({
    content: `${member}`,
    embeds: [
      new EmbedBuilder()
        .setColor(0x7f9a8c)
        .setTitle(`Ticket #${numberText}`)
        .setDescription(
          "Describe what you need help with. Staff will respond here when available.",
        )
        .addFields({
          name: "Ticket type",
          value: `${ticketKind.emoji} ${ticketKind.label}`,
        }),
    ],
    components: openControls(),
  });

  return channel;
}

async function transcript(channel: TextChannel): Promise<string> {
  const all: any[] = [];
  let before: string | undefined;

  while (all.length < 1000) {
    const batch = await channel.messages.fetch({ limit: 100, before });

    if (!batch.size) break;

    all.push(...batch.values());
    before = batch.last()?.id;

    if (batch.size < 100) break;
  }

  return all
    .reverse()
    .map(m => {
      const attachments = [...m.attachments.values()]
        .map((a: any) => a.url)
        .join(" ");

      const line = `[${new Date(m.createdTimestamp).toISOString()}] ${
        m.author.tag
      }: ${m.cleanContent}`;

      return attachments ? `${line} ${attachments}` : line;
    })
    .join("\n")
    .slice(0, 900_000);
}

async function isTicketStaff(
  interaction: ButtonInteraction<"cached">,
  settings: Awaited<ReturnType<typeof getGuildSettings>>,
): Promise<boolean> {
  const member = interaction.member as GuildMember;

  return (
    interaction.user.id === interaction.guild.ownerId ||
    settings.tickets.staffRoleIds.some(id =>
      member.roles.cache.has(id),
    ) ||
    member.permissions.has(PermissionFlagsBits.ManageChannels)
  );
}

export function registerTicketInteractions(client: Client): void {
  client.on("interactionCreate", async interaction => {
    if (!interaction.inCachedGuild()) return;

    /*
     * OPEN BUTTON
     *
     * This no longer immediately creates a ticket.
     * It only shows the category selector.
     */
    if (
      interaction.isButton() &&
      interaction.customId === TICKET_OPEN_ID
    ) {
      await interaction.reply({
        content: "What is your ticket about?",
        components: ticketCategoryPicker(),
        ephemeral: true,
      });

      return;
    }

    /*
     * CATEGORY SELECTOR
     *
     * Only new tickets pass through this path.
     * Existing ticket channels are not moved or modified.
     */
    if (
      interaction.isStringSelectMenu() &&
      interaction.customId === TICKET_CATEGORY_ID
    ) {
      const selected = interaction.values[0] as TicketKind | undefined;

      if (!selected || !(selected in TICKET_KINDS)) {
        await interaction.reply({
          content: "That ticket category is not valid.",
          ephemeral: true,
        });

        return;
      }

      const member = interaction.member as GuildMember;

      await interaction.deferReply({ ephemeral: true });

      try {
        const channel = await createTicket(
          interaction.guild,
          member,
          selected,
        );

        await interaction.editReply({
          content: `Your ticket is ${channel}.`,
          components: [],
        });
      } catch (error) {
        await interaction.editReply({
          content:
            error instanceof Error
              ? error.message
              : "Could not create the ticket.",
          components: [],
        });
      }

      return;
    }

    /*
     * Everything below here is the existing ticket-management system.
     * It intentionally continues to work with old tickets.
     */
    if (!interaction.isButton()) return;

    const channel = interaction.channel;

    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      !channel.topic?.startsWith("FERAL ticket owner:")
    ) {
      return;
    }

    const ownerId = ticketOwnerId(channel);
    const number = Number(ticketNumber(channel) ?? "0");
    const settings = await getGuildSettings(interaction.guild.id);
    const staff = await isTicketStaff(interaction, settings);

    if (interaction.customId === TICKET_OWNER_ONLY_ID) {
      if (isClosed(channel) || ticketLocks.has(channel.id) || interaction.user.id !== ownerId) {
        return void await interaction.reply({
          content: "Only the ticket owner can enable Owner Only mode.",
          ephemeral: true,
        });
      }

      if (isOwnerOnly(channel)) {
        return void await interaction.reply({
          content: "This ticket is already Owner Only.",
          ephemeral: true,
        });
      }

      // Remove all extra access grants, including individually added members.
      for (const overwrite of channel.permissionOverwrites.cache.values()) {
        if ([ownerId, interaction.guild.ownerId, interaction.guild.members.me?.id, interaction.guild.roles.everyone.id].includes(overwrite.id)) continue;
        await channel.permissionOverwrites.delete(overwrite.id);
      }
      await channel.permissionOverwrites.edit(interaction.guild.roles.everyone.id, { ViewChannel: false });

      await channel.permissionOverwrites.edit(
        interaction.guild.ownerId,
        {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          ManageMessages: true,
        },
      );

      await channel.setTopic(
        buildTopic(ownerId!, number, false, true),
      );

      await interaction.update({
        components: openControls(true),
      });

      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x8297ab)
            .setDescription(
              "Owner Only mode enabled. Access is restricted to the ticket creator and server owner (Discord administrators retain platform-level access).",
            ),
        ],
      });

      return;
    }

    const privateTicket = isOwnerOnly(channel);
    const serverOwner = interaction.user.id === interaction.guild.ownerId;
    const canClose = interaction.user.id === ownerId || (privateTicket ? serverOwner : staff);
    const canDelete = privateTicket ? serverOwner : staff;
    const deny = (content: string) => interaction.reply({ content, ephemeral: true });
    if (interaction.customId === TICKET_CLOSE_ID) {
      if (!canClose || isClosed(channel)) {
        await deny("You cannot close this ticket, or it is already closed.");
        return;
      }
      const token = crypto.randomUUID();
      pendingClose.set(token, { channelId: channel.id, userId: interaction.user.id, expires: Date.now() + 60_000 });
      setTimeout(() => pendingClose.delete(token), 60_000).unref();
      await interaction.reply({
        content: "Are you sure you want to close this ticket? A transcript will be archived before closure.",
        ephemeral: true,
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(CONFIRM_PREFIX + token).setLabel("Close").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(CANCEL_PREFIX + token).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        )],
      });
      return;
    }
    if (interaction.customId.startsWith(CONFIRM_PREFIX) || interaction.customId.startsWith(CANCEL_PREFIX)) {
      const cancel = interaction.customId.startsWith(CANCEL_PREFIX);
      const token = interaction.customId.slice((cancel ? CANCEL_PREFIX : CONFIRM_PREFIX).length);
      const request = pendingClose.get(token);
      if (!request || request.expires < Date.now() || request.channelId !== channel.id || request.userId !== interaction.user.id || !canClose) {
        await deny("This confirmation is expired or unauthorized. Press Close again.");
        return;
      }
      pendingClose.delete(token);
      if (cancel) {
        await interaction.update({ content: "Closure cancelled.", components: [] });
        return;
      }
      if (isClosed(channel) || ticketLocks.has(channel.id) || !ownerId) {
        await deny("This ticket is already closed or being processed.");
        return;
      }
      ticketLocks.add(channel.id);
      try {
        await interaction.update({ content: "Archiving transcript…", components: [] });
        const text = await transcript(channel);
        const file = new AttachmentBuilder(Buffer.from(text || "No transcript content.", "utf8"), { name: `ticket-${number}.txt` });
        // Owner Only transcripts must never be sent to the public staff archive.
        if (privateTicket) {
          const owner = await interaction.guild.fetchOwner();
          await owner.send({ content: `Confidential ticket #${number} transcript.`, files: [file] });
        } else {
          const logId = settings.logs.tickets;
          const archive = logId ? await interaction.guild.channels.fetch(logId) : null;
          if (!archive?.isSendable() || archive.id === channel.id) throw new Error("Ticket archive is unavailable.");
          await archive.send({ content: `Ticket #${number} transcript. Closed by ${interaction.user.id}.`, files: [file], allowedMentions: { parse: [] } });
        }
        // Mark the archive before exposing deletion controls.
        await channel.permissionOverwrites.edit(ownerId, { SendMessages: false, AddReactions: false });
        await channel.setTopic(buildTopic(ownerId, number, true, privateTicket) + " transcript:archived");
        await channel.setName(`closed-${channel.name.replace(/^(ticket|closed)-/, "")}`.slice(0, 100)).catch(() => undefined);
        await channel.send({
          embeds: [new EmbedBuilder().setColor(0x8297ab).setTitle(`Ticket #${String(number).padStart(4,"0")} closed`).setDescription(`Closed by ${interaction.user}. Transcript archived.`).setTimestamp()],
          components: closedControls(),
          allowedMentions: { parse: [] },
        });
        await interaction.editReply("Ticket closed. Transcript archived.");
      } catch (error) {
        console.error("[tickets] closure failed", error);
        await interaction.editReply("Closure could not be completed. Check the transcript destination and permissions. The ticket will not be deleted.").catch(() => undefined);
      } finally {
        ticketLocks.delete(channel.id);
      }
      return;
    }
    if (interaction.customId === TICKET_DELETE_ID) {
      if (!canDelete || !isClosed(channel) || ticketLocks.has(channel.id)) {
        await deny("Only authorized staff may delete a closed ticket (server owner only for Owner Only tickets).");
        return;
      }
      if (!channel.topic?.includes("transcript:archived")) {
        await deny("This legacy ticket has no verified transcript marker. Export its transcript and ask the server owner to review it before manual deletion.");
        return;
      }
      ticketLocks.add(channel.id);
      try {
        await interaction.reply({ content: "Deleting ticket…", ephemeral: true });
        if (!privateTicket) await sendLog(interaction.guild, "tickets", new EmbedBuilder().setColor(0xc45c5c).setTitle("Ticket deleted").setDescription(`${interaction.user} deleted ${channel.name}.`).setTimestamp());
        await channel.delete(`Ticket deleted by ${interaction.user.tag}`);
      } catch (error) {
        console.error("[tickets] deletion failed", error);
        await interaction.editReply("Could not delete the ticket. Check my permissions.").catch(() => undefined);
      } finally {
        ticketLocks.delete(channel.id);
      }
    }
  });
}
