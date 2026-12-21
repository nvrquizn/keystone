import { queueLog } from "./consolidation.js";
import { AuditLogEvent, EmbedBuilder, Events, type Client, type Guild } from "discord.js";
import { sendLog } from "../lib/logging.js";
import { deletedEntityActor } from "./deletion-attribution.js";

const cache = new Map<string, Map<string, number>>();
const pending = new Map<string,Promise<void>>();

async function snapshot(guild: Guild): Promise<void> {
  const invites = await guild.invites.fetch().catch(() => null);
  if (!invites) return;
  cache.set(guild.id, new Map(invites.map(i => [i.code, i.uses ?? 0])));
}

export function registerInviteTracking(client: Client): void {
  client.once(Events.ClientReady, () => {
    for (const guild of client.guilds.cache.values()) void snapshot(guild);
  });

  client.on(Events.InviteCreate, invite => {
    const guild = invite.guild ? client.guilds.cache.get(invite.guild.id) : undefined;
    if (!guild) return;
    void sendLog(guild, "invites", new EmbedBuilder().setColor(0x6ff098).setTitle("Invite created").addFields(
      { name: "Code", value: invite.code, inline: true },
      { name: "Channel", value: invite.channelId ? `<#${invite.channelId}>` : "Unknown", inline: true },
      { name: "Creator", value: invite.inviter ? `${invite.inviter.tag} (${invite.inviter.id})` : "Unknown" },
      { name: "Max uses", value: invite.maxUses ? String(invite.maxUses) : "Unlimited", inline: true },
      { name: "Expires", value: invite.expiresTimestamp ? `<t:${Math.floor(invite.expiresTimestamp / 1000)}:R>` : "Never", inline: true },
    ).setTimestamp());
    void snapshot(guild);
  });

  client.on(Events.InviteDelete, async invite => {
    const guild = invite.guild ? client.guilds.cache.get(invite.guild.id) : undefined;
    if (!guild) return;
    void snapshot(guild);
    const actor = await deletedEntityActor(guild, AuditLogEvent.InviteDelete, invite.code);
    await sendLog(guild, "invites", new EmbedBuilder().setColor(0xe56b6f).setTitle("Invite deleted").addFields(
      { name: "Code", value: invite.code, inline: true },
      { name: "Channel", value: invite.channelId ? `<#${invite.channelId}>` : "Unknown", inline: true },
      { name: "Deleted by", value: actor },
    ).setTimestamp());
  });

  client.on(Events.GuildMemberAdd, member => {
    const guildId=member.guild.id;
    const next=(pending.get(guildId)??Promise.resolve()).then(async()=>{
    const before = cache.get(guildId);
    const invites = await member.guild.invites.fetch().catch(() => null);
    if (!invites) return;
    const candidates=before?invites.filter(i => before.has(i.code)&&(i.uses??0)>(before.get(i.code)??0)):null;
    cache.set(guildId, new Map(invites.map(i => [i.code, i.uses ?? 0])));
    const used=candidates?.size===1?candidates.first():undefined;
    if (!used || (used.uses??0)-(before?.get(used.code)??0)!==1) return;
    await queueLog(member.guild, "invites", "member:"+member.id, new EmbedBuilder().setColor(0x6ff098).setTitle("Invite used").addFields(
      { name: "Member", value: `${member.user.tag} (${member.id})` },
      { name: "Invite", value: used.code },
      { name: "Inviter", value: used.inviter ? `${used.inviter.tag} (${used.inviter.id})` : "Unknown" },
      { name: "Uses", value: String(used.uses ?? 0) }
    ).setTimestamp());
    }).catch(e=>console.error("[invite tracking]",e));
    pending.set(guildId,next);void next.finally(()=>{if(pending.get(guildId)===next)pending.delete(guildId);});
  });
}

