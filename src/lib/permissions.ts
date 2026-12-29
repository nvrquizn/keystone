import { PermissionFlagsBits, type ChatInputCommandInteraction, type GuildMember } from "discord.js";
import { readJson, updateJson } from "../storage/json-store.js";

export type Scope = "moderation.all" | "audit.read" | "events.host" | "events.manage" | "availability.self" | "appeals.review" | "appeals.resolve" | "appeals.manage" | "tickets.access" | "tickets.manage" | "tickets.members" | "tickets.delete" | "tickets.configure" | "tickets.owner.manage" | "tickets.owner.admin-manage";
export interface Policy { roles: Record<string, Scope[]>; configured?: boolean; warningRoleId?: string; }
type Policies = { guilds: Record<string, Policy> };
const empty: Policies = { guilds: {} };
export async function getPolicy(guildId: string): Promise<Policy> {
  return (await readJson("command-permissions", empty)).guilds[guildId] ?? { roles: {} };
}
export async function changePolicy(guildId: string, fn: (policy: Policy) => void): Promise<void> {
  await updateJson("command-permissions", empty, data => { fn(data.guilds[guildId] ??= { roles: {} }); });
}
export function isStaff(interaction: ChatInputCommandInteraction): boolean {
  if (!interaction.inCachedGuild()) return false;
  const member = interaction.member as GuildMember;
  return member.permissions.has(PermissionFlagsBits.ModerateMembers) || member.permissions.has(PermissionFlagsBits.Administrator);
}
export async function hasScope(interaction: ChatInputCommandInteraction, scope: Scope): Promise<boolean> {
  if (!interaction.inCachedGuild()) return false;
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
  return memberHasScope(member, scope);
}
export async function memberHasScope(member: GuildMember, scope: Scope): Promise<boolean> {
  if (member.id === member.guild.ownerId) return true;
  if (scope === "tickets.owner.manage") {
    const policy = await getPolicy(member.guild.id);
    return member.roles.cache.some(role => role.id !== member.guild.id && (policy.roles[role.id]?.includes(scope) || (member.permissions.has(PermissionFlagsBits.Administrator) && policy.roles[role.id]?.includes("tickets.owner.admin-manage"))));
  }
  if (scope === "tickets.owner.admin-manage") {
    if (!member.permissions.has(PermissionFlagsBits.Administrator)) return false;
    const policy = await getPolicy(member.guild.id);
    return member.roles.cache.some(role => role.id !== member.guild.id && policy.roles[role.id]?.includes(scope));
  }
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const policy = await getPolicy(member.guild.id);
  if ((scope === "moderation.all" || scope === "availability.self") && !policy.configured && member.permissions.has(PermissionFlagsBits.ModerateMembers)) return true;
  return member.roles.cache.some(role => policy.roles[role.id]?.includes(scope) ||
    ((scope === "availability.self" || (scope.startsWith("tickets.") && scope !== "tickets.configure")) && policy.roles[role.id]?.includes("moderation.all")));
}
export async function requireStaff(interaction: ChatInputCommandInteraction): Promise<boolean> {
  const scoped = new Set(["warn","unwarn","warnings","timeout","kick","ban","unban","softban","dm","purge","notes","history","case","slowmode","lockdown","unlockdown","forumrestrict","ticketrestrict","ticketadd","sticky","embed","add-level","remove-level","add-xp","remove-xp","forumguard"]);
  if (scoped.has(interaction.commandName) ? await hasScope(interaction, "moderation.all") : isStaff(interaction)) return true;
  await interaction.reply({ content: "You do not have permission to use this command.", ephemeral: true });
  return false;
}
export async function requireOwner(interaction: ChatInputCommandInteraction): Promise<boolean> {
  if (interaction.inCachedGuild()) {
    const actor = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (actor.id === interaction.guild.ownerId || actor.permissions.has(PermissionFlagsBits.Administrator)) return true;
  }
  await interaction.reply({ content: "Only the server owner or administrators may change this security configuration.", ephemeral: true });
  return false;
}
export async function canTarget(interaction: ChatInputCommandInteraction, userId: string): Promise<boolean> {
  if (!interaction.inCachedGuild()) return false;
  const guild = interaction.guild;
  if (userId === guild.ownerId || userId === interaction.user.id || userId === interaction.client.user.id) return false;
  const actor = await guild.members.fetch({ user: interaction.user.id, force: true });
  const target = await guild.members.fetch({ user: userId, force: true }).catch((error: unknown) => {
    if ((error as {code?:number}).code === 10007) return null;
    throw error;
  });
  if (!target) return true;
  return !target.user.bot && (actor.id === guild.ownerId || actor.roles.highest.comparePositionTo(target.roles.highest) > 0);
}
