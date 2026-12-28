import { EmbedBuilder, SlashCommandBuilder, type Message } from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { requireOwner } from "../lib/permissions.js";
import type { LevelTier } from "../storage/schema.js";
import { getGuildSettings } from "../storage/settings.js";

const TITLE = "FERAL Leveling Tiers";

export function buildTiersEmbed(tiers: readonly LevelTier[], roleExists: (id: string) => boolean): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(0x8297ab).setTitle(TITLE);
  if (!tiers.length) return embed.setDescription("No leveling tiers have been configured yet.");
  embed.setDescription("Earn XP by being active in the server. Higher tiers unlock additional perks and access.");

  for (const tier of [...tiers].sort((a, b) => a.level - b.level)) {
    // Discord does not render role mentions in embed field names. Keep the
    // heading plain and display the actual role exactly once in the field body.
    const fallback = tier.name.replace(/<@&\d+>/g, "").trim() || "Tier role unavailable";
    const roleText = roleExists(tier.roleId) ? `<@&${tier.roleId}>` : `**${fallback}**`;
    const unlockText = tier.unlocks?.trim() || "No additional unlocks have been listed for this tier yet.";
    embed.addFields({ name: `Level ${tier.level}`, value: `${roleText}\n**Unlocks:** ${unlockText}` });
  }
  return embed;
}

export function isTiersPin(message: Pick<Message, "author" | "pinned" | "embeds">, botId: string): boolean {
  return message.pinned && message.author.id === botId && message.embeds.length === 1 && message.embeds[0]?.title === TITLE;
}

export const tiersCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("tiers")
    .setDescription("View FERAL leveling tiers and their unlocks.")
    .addBooleanOption(o => o.setName("refresh-pinned").setDescription("Administrator: update the existing pinned tier embed in this channel")),

  async execute(interaction) {
    if (!interaction.inCachedGuild()) return void await interaction.reply({ content: "This command can only be used in a server.", ephemeral: true });
    const refresh = interaction.options.getBoolean("refresh-pinned") === true;
    if (refresh && !(await requireOwner(interaction))) return;
    const settings = await getGuildSettings(interaction.guild.id);
    const embed = buildTiersEmbed(settings.leveling.tiers, id => interaction.guild.roles.cache.has(id));
    const payload = { embeds: [embed], allowedMentions: { parse: [] as [] } };

    if (!refresh) return void await interaction.reply(payload);
    const channel = interaction.channel;
    if (!channel?.isTextBased()) return void await interaction.reply({ content: "Run this in the channel containing the pinned tier message." });
    await interaction.deferReply();
    const matches: Message[] = [];
    let before: number | undefined;
    // Modern Discord pin endpoints are paginated. Never edit an unrelated pin.
    do {
      const page = await channel.messages.fetchPins({ before, cache: false });
      for (const pin of page.items) if (isTiersPin(pin.message, interaction.client.user.id)) matches.push(pin.message);
      if (!page.hasMore) break;
      const next = page.items.at(-1)?.pinnedTimestamp;
      if (next === undefined || (before !== undefined && next >= before)) throw new Error("Could not paginate pinned messages safely.");
      before = next;
    } while (true);
    if (matches.length !== 1) return void await interaction.editReply(matches.length ? "Multiple pinned tier messages found. Unpin the duplicates before refreshing." : "No pinned Keystone tier message found in this channel. Run /tiers and pin the new message.");
    const message = matches[0]!;
    // Re-check the exact target immediately before changing it.
    const fresh = await channel.messages.fetch({ message: message.id, force: true, cache: false });
    if (!isTiersPin(fresh, interaction.client.user.id)) return void await interaction.editReply("The pinned tier message changed. Please try again.");
    await fresh.edit(payload);
    await interaction.editReply(`Updated the existing pinned tier message: ${fresh.url}`);
  },
};
