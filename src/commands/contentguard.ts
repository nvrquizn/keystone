// Keystone contentguard v1
import fs from "node:fs";
import path from "node:path";
import {
  ChannelType,
  Events,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { Client, Message } from "discord.js";
import { countMedia, contentItems, newContentItemCount, gifUrl, isExempt, MediaWindow, rateKinds, type RateKind, type GuardRule, type Exemptions, type Rate } from "../features/contentguard-core.js";
import type { BotCommand } from "../lib/command.js";

type GuildGuard = {
  gifs: Record<string, string>;
  textwalls: Record<string, number>;
  exemptions?: Exemptions;
  rates?: Record<string, Partial<Record<RateKind, Rate>>>;
};
type GuardStore = { guilds: Record<string, GuildGuard> };

let cache: GuardStore | undefined;

const file = () => path.join(
  process.env.DATA_DIR || path.join(process.cwd(), "data"),
  "contentguard.json"
);

function store(): GuardStore {
  if (cache) return cache;
  if (!fs.existsSync(file())) return cache = { guilds: {} };

  const parsed: unknown = JSON.parse(
    fs.readFileSync(file(), "utf8")
  );

  if (!parsed || typeof parsed !== "object" ||
      !("guilds" in parsed) ||
      !parsed.guilds ||
      typeof parsed.guilds !== "object" ||
      Array.isArray(parsed.guilds)) {
    throw new Error("Invalid contentguard.json; refusing to replace it.");
  }

  return cache = parsed as GuardStore;
}

function settings(guildId: string): GuildGuard {
  const data = store().guilds[guildId];
  return {
    gifs: data?.gifs ?? {},
    textwalls: data?.textwalls ?? {},
    exemptions: data?.exemptions ?? {},
    rates: data?.rates ?? {},
  };
}

function modify(
  guildId: string,
  update: (config: GuildGuard) => void
): void {
  const next: GuardStore = structuredClone(store());
  const current = next.guilds[guildId] ?? {
    gifs: {},
    textwalls: {},
  };

  current.gifs ??= {};
  current.textwalls ??= {};
  current.exemptions ??= {};
  current.rates ??= {};

  update(current);
  next.guilds[guildId] = current;

  const dest = file();
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const tmp = dest + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, dest);

  cache = next;
}

const channelOption = (o: any) => o
  .setName("channel")
  .setDescription("Channel to configure (also covers its threads)")
  .addChannelTypes(
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildForum
  )
  .setRequired(true);

const rules: GuardRule[] = ["heading", "text", "gif-role", "blocked-term", "spam", ...rateKinds.map(k => `rate-${k}` as GuardRule)];
const ruleOption = (o: any) => o.setName("rule").setDescription("Restriction to exempt").setRequired(true)
  .addChoices(...rules.map(rule => ({name: rule, value: rule})));
const kindOption = (o: any) => o.setName("media").setDescription("Media type; all combines non-text content").setRequired(true)
  .addChoices(...rateKinds.map(kind => ({name: kind === "all" ? "all (combined content)" : kind, value: kind})));

export function contentGuardExempt(guildId: string, rule: GuardRule, channel: string, parent: string, roles: readonly string[]): boolean {
  return isExempt(settings(guildId).exemptions ?? {}, rule, channel, parent, roles);
}

export const contentGuardCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("contentguard")
    .setDescription("Configure content filters, exemptions and channel media limits.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)

    .addSubcommand(s => s
      .setName("gif-set")
      .setDescription("Require a role for GIFs in a channel")
      .addChannelOption(channelOption)
      .addRoleOption(o => o
        .setName("role")
        .setDescription("Required role / minimum role position")
        .setRequired(true)))

    .addSubcommand(s => s
      .setName("gif-remove")
      .setDescription("Disable GIF filtering in a channel")
      .addChannelOption(channelOption))

    .addSubcommand(s => s
      .setName("text-set")
      .setDescription("Remove text walls exceeding a word limit")
      .addChannelOption(channelOption)
      .addIntegerOption(o => o
        .setName("words")
        .setDescription("Maximum words (default: 1000)")
        .setMinValue(20)
        .setMaxValue(1500)))

    .addSubcommand(s => s
      .setName("text-remove")
      .setDescription("Disable text-wall filtering in a channel")
      .addChannelOption(channelOption))

    .addSubcommand(s => s.setName("exempt-role").setDescription("Add or remove a role exemption for one restriction")
      .addStringOption(ruleOption).addRoleOption(o => o.setName("role").setDescription("Role to exempt").setRequired(true))
      .addBooleanOption(o => o.setName("enabled").setDescription("True to exempt; false to remove exemption").setRequired(true)))
    .addSubcommand(s => s.setName("exempt-channel").setDescription("Add or remove a channel exemption for one restriction")
      .addStringOption(ruleOption).addChannelOption(channelOption)
      .addBooleanOption(o => o.setName("enabled").setDescription("True to exempt; false to remove exemption").setRequired(true)))
    .addSubcommand(s => s.setName("rate-set").setDescription("Set a shared channel-wide content or media rate limit")
      .addChannelOption(channelOption).addStringOption(kindOption)
      .addIntegerOption(o => o.setName("count").setDescription("Maximum messages (all) or media items (specific type) in the rolling window").setRequired(true).setMinValue(1).setMaxValue(100))
      .addIntegerOption(o => o.setName("seconds").setDescription("Rolling window in seconds").setRequired(true).setMinValue(1).setMaxValue(300)))
    .addSubcommand(s => s.setName("rate-remove").setDescription("Remove a content or media rate limit")
      .addChannelOption(channelOption).addStringOption(kindOption))
    .addSubcommand(s => s
      .setName("status")
      .setDescription("Show all configured filters")),

  async execute(interaction) {
    if (!interaction.inCachedGuild()) return;

    if (!interaction.memberPermissions?.has(
      PermissionFlagsBits.Administrator
    )) {
      await interaction.reply({
        content: "Administrator permission required.",
        ephemeral: true,
      });
      return;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === "status") {
      const cfg = settings(interaction.guildId);

      const gifs = Object.entries(cfg.gifs)
        .map(([id, role]) => `<#${id}>: <@&${role}>`)
        .join("\n") || "None";

      const texts = Object.entries(cfg.textwalls)
        .map(([id, n]) => `<#${id}>: ${n} words`)
        .join("\n") || "None";

      const rates = Object.entries(cfg.rates ?? {}).flatMap(([id, values]) => Object.entries(values).map(([kind, rate]) => `<#${id}>: ${kind === "all" ? "all (combined content)" : kind} — ${rate.count}/${rate.seconds}s`)).join("\n") || "None";
      const exemptions = Object.entries(cfg.exemptions ?? {}).map(([rule, e]) => `${rule}: ${e.roles.map(id => `<@&${id}>`).concat(e.channels.map(id => `<#${id}>`)).join(", ") || "None"}`).join("\n") || "None";
      await interaction.reply({
        content: (
          `**GIF restrictions**\n${gifs}\n\n` +
          `**Text-wall restrictions**\n${texts}\n\n**Media limits**\n${rates}\n\n**Exemptions**\n${exemptions}`
        ).slice(0, 1900),
        allowedMentions: { parse: [] },
        ephemeral: true,
      });
      return;
    }

    if (sub === "exempt-role" || sub === "exempt-channel") {
      const rule = interaction.options.getString("rule", true) as GuardRule;
      const role = sub === "exempt-role";
      const id = role ? interaction.options.getRole("role", true).id : interaction.options.getChannel("channel", true).id;
      const enabled = interaction.options.getBoolean("enabled", true);
      if (role && id === interaction.guildId) {
        await interaction.reply({content:"Use a specific role, not @everyone.",ephemeral:true}); return;
      }
      modify(interaction.guildId, cfg => {
        const e = (cfg.exemptions![rule] ??= {roles:[],channels:[]});
        const key = role ? "roles" : "channels";
        e[key] = enabled ? [...new Set([...e[key], id])] : e[key].filter(x => x !== id);
      });
      await interaction.reply({content:`${rule} exemption ${enabled ? "added" : "removed"} for ${role ? `<@&${id}>` : `<#${id}>`}.`,allowedMentions:{parse:[]},ephemeral:true}); return;
    }
    const channel = interaction.options.getChannel(
      "channel", true
    );

    if (sub === "rate-set" || sub === "rate-remove") {
      const kind = interaction.options.getString("media", true) as RateKind;
      modify(interaction.guildId, cfg => {
        const rates = (cfg.rates![channel.id] ??= {});
        if (sub === "rate-remove") delete rates[kind];
        else rates[kind] = {count:interaction.options.getInteger("count",true),seconds:interaction.options.getInteger("seconds",true)};
      });
      await interaction.reply({content:`${kind === "all" ? "Combined content" : kind} rate limit ${sub === "rate-set" ? "configured" : "removed"} in <#${channel.id}>.`,allowedMentions:{parse:[]},ephemeral:true}); return;
    }
    if (sub === "gif-set") {
      const role = interaction.options.getRole("role", true);

      if (role.id === interaction.guildId) {
        await interaction.reply({
          content: "Select a role other than @everyone.",
          ephemeral: true,
        });
        return;
      }

      modify(interaction.guildId, s => {
        s.gifs[channel.id] = role.id;
      });

      await interaction.reply({
        content: (
          `GIF filtering enabled in <#${channel.id}>. ` +
          `Members need <@&${role.id}> or a higher-positioned role.`
        ),
        allowedMentions: { parse: [] },
        ephemeral: true,
      });
      return;
    }

    if (sub === "gif-remove") {
      modify(interaction.guildId, s => {
        delete s.gifs[channel.id];
      });
      await interaction.reply({
        content: `GIF filtering disabled in <#${channel.id}>.`,
        ephemeral: true,
      });
      return;
    }

    if (sub === "text-set") {
      const words = interaction.options.getInteger("words") ?? 1000;

      modify(interaction.guildId, s => {
        s.textwalls[channel.id] = words;
      });

      await interaction.reply({
        content: (
          `Text walls over **${words} words** ` +
          `will be removed in <#${channel.id}>.`
        ),
        ephemeral: true,
      });
      return;
    }

    if (sub === "text-remove") {
      modify(interaction.guildId, s => {
        delete s.textwalls[channel.id];
      });
      await interaction.reply({
        content: `Text-wall filtering disabled in <#${channel.id}>.`,
        ephemeral: true,
      });
      return;
    }
  },
};

function media(message: Message) {
  const gifEmbeds = message.embeds.filter(e => e.data.type === "gifv" ||
    [e.url,e.image?.url,e.thumbnail?.url,e.video?.url].some(u => !!u && gifUrl.test(u))).length;
  return countMedia(message.content, message.attachments.values(), message.stickers.size, gifEmbeds);
}

function combinedItems(message: Message): string[] {
  return contentItems(message.content, message.attachments.keys(), message.stickers.keys(),
    message.embeds.map(e => e.url ?? e.image?.url ?? e.video?.url ?? e.thumbnail?.url ?? e.data.type ?? "rich"),
    !!message.poll, message.messageSnapshots.keys());
}

function cleanName(name: string): string {
  return name.replace(/[`*_~@\\]/g, "").slice(0, 80);
}

async function removeAndNotify(
  message: Message<true>,
  reason: string
): Promise<void> {
  try {
    await message.delete();
  } catch (error) {
    console.error("[contentguard] Could not delete message:", error);
    return;
  }

  try {
    const notice = await message.channel.send({
      content: `<@${message.author.id}> ${reason}`,
      allowedMentions: {
        users: [message.author.id],
        parse: [],
      },
    });

    const timeout = setTimeout(() => {
      void notice.delete().catch(() => undefined);
    }, 15_000);

    timeout.unref();
  } catch (error) {
    console.error("[contentguard] Could not send notice:", error);
  }
}


function containsBigFontHeading(content: string): boolean {
  let insideCodeBlock = false;

  for (const line of content.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      insideCodeBlock = !insideCodeBlock;
      continue;
    }

    if (insideCodeBlock) continue;

    if (/^#{1,2}(?!#)[ \t]+\S/u.test(line)) {
      return true;
    }
  }

  return false;
}

const pendingBigFont = new Set<string>();

async function notifyBigFont(message: Message<true>): Promise<void> {
  if (pendingBigFont.has(message.id)) return;
  pendingBigFont.add(message.id);

  try {
    const notice = await message.channel.send({
      content:
        `<@${message.author.id}>, please avoid using oversized ` +
        `text formatting (\`#\` or \`##\`) in this channel. ` +
        `Your message will be removed in 10 seconds unless ` +
        `you edit it to use regular text. Thank you!`,
      allowedMentions: {
        users: [message.author.id],
        parse: [],
      },
    });

    setTimeout(() => void notice.delete().catch(() => undefined), 15_000).unref();
    const timer = setTimeout(async () => {
      try {
        const latest = await message.fetch();

        if (!containsBigFontHeading(latest.content) || await headingExempt(latest)) {
          await notice.delete().catch(() => undefined);
          return;
        }

        await latest.delete();
      } catch (error) {
        console.error("[contentguard] Big-font cleanup:", error);
        await notice.delete().catch(() => undefined);
      } finally {
        pendingBigFont.delete(message.id);
      }
    }, 10_000);

    timer.unref();
  } catch (error) {
    pendingBigFont.delete(message.id);
    console.error("[contentguard] Big-font notice:", error);
  }
}

const limits = new MediaWindow();
const parentOf = (message: Message<true>) => "parentId" in message.channel ? message.channel.parentId ?? "" : "";
async function headingExempt(message: Message<true>): Promise<boolean> {
  const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
  return !member || member.permissions.has(PermissionFlagsBits.ManageMessages) ||
    message.channel.type === ChannelType.GuildAnnouncement ||
    contentGuardExempt(message.guildId, "heading", message.channelId, parentOf(message), [...member.roles.cache.keys()]);
}

async function inspect(message: Message<true>, previous?: Message): Promise<void> {
  if (message.author.bot || message.webhookId) return;
  const cfg = settings(message.guildId), parent = parentOf(message);
  const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
  if (!member || member.permissions.has(PermissionFlagsBits.ManageMessages)) return;
  const roles = [...member.roles.cache.keys()];
  const exempt = (rule: GuardRule) => isExempt(cfg.exemptions ?? {}, rule, message.channelId, parent, roles);
  const wordLimit = cfg.textwalls[message.channelId] ?? cfg.textwalls[parent];
  const requiredRole = cfg.gifs[message.channelId] ?? cfg.gifs[parent];
  const words = message.content.trim().match(/\S+/gu)?.length ?? 0;
  if (wordLimit !== undefined && words > wordLimit && !exempt("text")) {
    await removeAndNotify(message, `please don't send text walls. Your message exceeded the **${wordLimit}-word limit** for this channel.`); return;
  }
  const counts = media(message);
  if (requiredRole && counts.gif && !exempt("gif-role")) {
    const role = message.guild.roles.cache.get(requiredRole);
    if (role && member.roles.highest.comparePositionTo(role) < 0) {
      await removeAndNotify(message, `your GIF was removed because you don't meet the required level (**${cleanName(role.name)}**).`); return;
    }
  }
  const old = previous ? media(previous) : undefined;
  const now = Date.now();
  const accepted: {key:string;count:number}[] = [];
  for (const kind of rateKinds) {
    const rate = cfg.rates?.[message.channelId]?.[kind] ?? cfg.rates?.[parent]?.[kind];
    if (!rate || exempt(`rate-${kind}`)) continue;
    // The combined rule limits the number of times content is sent, not the
    // number of attachments inside one message. An edit adding or replacing
    // content is a single send, while preview-only updates do not count.
    const count = kind === "all"
      ? Number(newContentItemCount(combinedItems(message), previous ? combinedItems(previous) : []) > 0)
      : Math.max(0, counts[kind] - (old?.[kind] ?? 0));
    if (!count) continue;
    const key = `${message.guildId}:${message.channelId}:${kind}`;
    if (!limits.check(key,count,rate,now)) {
      const unit = kind === "all" ? "content messages" : `${kind} items`;
      const reason = count > rate.count
        ? `your message adds ${count} ${unit}, exceeding the channel's limit of ${rate.count} per ${rate.seconds}s. Please send fewer items in one message.`
        : `the channel's ${kind === "all" ? "combined content" : kind} limit (${rate.count} ${unit} per ${rate.seconds}s) has been reached. Please try again shortly.`;
      await removeAndNotify(message, reason); return;
    }
    accepted.push({key,count});
  }
  for (const item of accepted) limits.add(item.key,item.count,now);
  if (containsBigFontHeading(message.content) && !exempt("heading") && message.channel.type !== ChannelType.GuildAnnouncement) {
    await notifyBigFont(message); return;
  }

}

export function registerContentGuard(client: Client): void {
  setInterval(() => limits.clearExpired(Date.now()),60_000).unref();
  client.on(Events.MessageCreate, async message => {
    try { if (message.inGuild()) await inspect(message); }
    catch (error) { console.error("[contentguard] Message handler error:",error); }
  });
  client.on(Events.MessageUpdate, async (before, updated) => {
    try {
      const message = updated.partial ? await updated.fetch().catch(() => null) : updated;
      if (message?.inGuild() && !before.partial && (before.content !== message.content || before.attachments.size !== message.attachments.size || before.stickers.size !== message.stickers.size || media(before).gif !== media(message).gif || newContentItemCount(combinedItems(message), combinedItems(before)) > 0)) await inspect(message,before);
      else if (message?.inGuild() && before.partial && containsBigFontHeading(message.content) && !(await headingExempt(message))) await notifyBigFont(message);
    } catch (error) { console.error("[contentguard] Message edit error:",error); }
  });
}
