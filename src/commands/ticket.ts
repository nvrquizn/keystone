import { ChannelType, EmbedBuilder, SlashCommandBuilder } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { hasScope } from "../lib/permissions.js";
import { ticketPanelComponents, manageOwnerOnlyTicket } from "../features/tickets.js";

export const ticketCommand: BotCommand = {
  data: new SlashCommandBuilder().setName("ticket").setDescription("Ticket system tools.")
    .setDefaultMemberPermissions(null)
    .setDMPermission(false)
    .addSubcommand(s=>s.setName("owner-close").setDescription("Close a confidential ticket without accessing its contents").addStringOption(o=>o.setName("channel-id").setDescription("Confidential ticket channel ID").setRequired(true).setMinLength(17).setMaxLength(20)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm closure and archive to server owner").setRequired(true)))
    .addSubcommand(s=>s.setName("owner-delete").setDescription("Delete an archived confidential ticket").addStringOption(o=>o.setName("channel-id").setDescription("Confidential ticket channel ID").setRequired(true).setMinLength(17).setMaxLength(20)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm permanent deletion").setRequired(true)))
    .addSubcommand(s => s.setName("panel").setDescription("Send the ticket panel")
      .addChannelOption(o => o.setName("channel").setDescription("Channel for the panel").addChannelTypes(ChannelType.GuildText).setRequired(true))),
  async execute(interaction) {
    if (!interaction.inCachedGuild()) return;
    const sub = interaction.options.getSubcommand();
    if (sub === "owner-close" || sub === "owner-delete") {
      if (!(await hasScope(interaction,"tickets.owner.manage"))) return void await interaction.reply({content:"Explicit Owner Only ticket management permission required.",ephemeral:true});
      const id = interaction.options.getString("channel-id",true);
      if (!/^\d{17,20}$/.test(id) || !interaction.options.getBoolean("confirm",true)) return void await interaction.reply({content:"Supply a valid ticket channel ID and confirm the action.",ephemeral:true});
      await interaction.deferReply({ephemeral:true});
      try {
        await manageOwnerOnlyTicket(interaction.guild,id,interaction.user.id,sub==="owner-close"?"close":"delete");
        await interaction.editReply(sub==="owner-close"?"Confidential ticket closed; transcript archived to server owner.":"Confidential ticket deleted.");
      } catch { await interaction.editReply("Operation could not be completed. Verify the ticket ID, authorization, bot permissions and owner archive delivery."); }
      return;
    }
    if (!(await hasScope(interaction, "tickets.configure"))) return void await interaction.reply({content:"Ticket configuration permission required.",ephemeral:true});
    const selectedChannel = interaction.options.getChannel("channel", true);
    const channel = await interaction.guild?.channels.fetch(selectedChannel.id);
    if (!channel || channel.type !== ChannelType.GuildText || !channel.isSendable()) {
      return void await interaction.reply({ content: "Choose a server text channel.", ephemeral: true });
    }
    await channel.send({
      embeds: [new EmbedBuilder().setColor(0x7f9a8c).setTitle("Support tickets").setDescription("Open a ticket if you need help from server staff.")],
      components: ticketPanelComponents(),
    });
    await interaction.reply({ content: `Ticket panel sent in ${channel}.`, ephemeral: true });
  },
};
