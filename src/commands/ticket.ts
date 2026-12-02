import { ChannelType, EmbedBuilder, SlashCommandBuilder } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { hasScope, requireOwner } from "../lib/permissions.js";
import { ticketPanelComponents, manageOwnerOnlyTicket, startTicketProgress, syncOpenTicketRole, recoverOpenTicket } from "../features/tickets.js";

export const ticketCommand: BotCommand = {
  data: new SlashCommandBuilder().setName("ticket").setDescription("Ticket system tools.")
    .setDefaultMemberPermissions(null)
    .setDMPermission(false)
    .addSubcommand(s=>s.setName("owner-close").setDescription("Close a confidential ticket without accessing its contents").addStringOption(o=>o.setName("channel-id").setDescription("Confidential ticket channel ID").setRequired(true).setMinLength(17).setMaxLength(20)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm closure and archive to server owner").setRequired(true)))
    .addSubcommand(s=>s.setName("owner-delete").setDescription("Delete an archived confidential ticket").addStringOption(o=>o.setName("channel-id").setDescription("Confidential ticket channel ID").setRequired(true).setMinLength(17).setMaxLength(20)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm permanent deletion").setRequired(true)))
    .addSubcommand(s=>s.setName("recover-open").setDescription("Restore chat on a standard ticket frozen by an interrupted closure").addChannelOption(o=>o.setName("channel").setDescription("Open standard ticket to recover").addChannelTypes(ChannelType.GuildText).setRequired(true)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm that this unarchived ticket should remain open").setRequired(true)))
    .addSubcommand(s=>s.setName("sync-access").setDescription("Repair a configured role’s access to standard open tickets").addRoleOption(o=>o.setName("role").setDescription("Configured ticket staff role").setRequired(true)).addBooleanOption(o=>o.setName("confirm").setDescription("Confirm channel permission repair").setRequired(true)).addChannelOption(o=>o.setName("channel").setDescription("Limit repair to one ticket; omit for all standard open tickets").addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(s => s.setName("panel").setDescription("Send the ticket panel")
      .addChannelOption(o => o.setName("channel").setDescription("Channel for the panel").addChannelTypes(ChannelType.GuildText).setRequired(true))),
  async execute(interaction) {
    if (!interaction.inCachedGuild()) return;
    const sub = interaction.options.getSubcommand();
    if (sub === "recover-open") {
      if (!(await requireOwner(interaction))) return;
      if (!interaction.options.getBoolean("confirm",true)) return void await interaction.reply({content:"Recovery cancelled.",ephemeral:true});
      const channel=interaction.options.getChannel("channel",true);
      await interaction.deferReply({ephemeral:true});
      try {const n=await recoverOpenTicket(interaction.guild,channel.id,interaction.user.id);await interaction.editReply("Recovered chat permissions for "+n+" frozen creator/staff overwrites. Ticket remains open. No archive or unrelated member permissions were modified.");}
      catch(error){await interaction.editReply(error instanceof Error?error.message:"Ticket recovery failed.");}
      return;
    }
    if (sub === "sync-access") {
      if (!(await requireOwner(interaction))) return;
      if (!interaction.options.getBoolean("confirm",true)) return void await interaction.reply({content:"Access repair cancelled.",ephemeral:true});
      const role=interaction.options.getRole("role",true), selected=interaction.options.getChannel("channel");
      await interaction.deferReply({ephemeral:true});
      try {const r=await syncOpenTicketRole(interaction.guild,role.id,selected?.id);await interaction.editReply("Ticket access repair: "+r.updated+" updated, "+r.unchanged+" already correct, "+r.skipped+" protected or busy, "+r.failed+" failed. Closed, confidential and potentially frozen tickets were not modified.");}
      catch {await interaction.editReply("Access repair could not run. Ensure the selected role has a standard ticket scope and Keystone can manage channel permissions.");}
      return;
    }
    if (sub === "owner-close" || sub === "owner-delete") {
      if (!(await hasScope(interaction,"tickets.owner.manage"))) return void await interaction.reply({content:"Explicit Owner Only ticket management permission required.",ephemeral:true});
      const id = interaction.options.getString("channel-id",true);
      if (!/^\d{17,20}$/.test(id) || !interaction.options.getBoolean("confirm",true)) return void await interaction.reply({content:"Supply a valid ticket channel ID and confirm the action.",ephemeral:true});
      await interaction.deferReply({ephemeral:true});
      const progress=startTicketProgress(text=>interaction.editReply(text),"checking confidential ticket");
      try {
        await manageOwnerOnlyTicket(interaction.guild,id,interaction.user.id,sub==="owner-close"?"close":"delete",false,progress.update);
        progress.stop();
        await interaction.editReply(sub==="owner-close"?"Confidential ticket closed; transcript archived to server owner.":"Confidential ticket deleted.");
      } catch (error) { progress.stop(); await interaction.editReply(error instanceof Error ? error.message : "Operation failed. Ticket was not deleted."); } finally {progress.stop();}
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
