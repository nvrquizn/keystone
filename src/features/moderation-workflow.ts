import { groupCase } from "./case-log-core.js";
import { PermissionFlagsBits as P, type Client, type Guild, type Role } from "discord.js";
import { getPolicy } from "../lib/permissions.js";
import { getGuildSettings } from "../storage/settings.js";
import { getModNotes } from "./modnotes.js";
import { DEFAULT_MODNOTES, type ModNote, type ModNotesFile } from "../storage/schema.js";
import { readJson, updateJson } from "../storage/json-store.js";

export interface AuditEntry {
  id: string; actorId: string; targetId?: string; action: string; reason: string;
  at: number; outcome: "succeeded" | "failed"; dmDelivered?: boolean;
  incident?: string; linkedCase?: string; appealable?: boolean;
  groupId?: string; targetUsername?: string; expiresAt?: number | null; durationMs?: number;
}
type AuditFile = { guilds: Record<string, AuditEntry[]> };
const empty: AuditFile = { guilds: {} };
export async function recordAction(guildId: string, entry: Omit<AuditEntry, "id" | "at">, caseId = crypto.randomUUID()): Promise<AuditEntry> {
  const item: AuditEntry = { ...entry, id: caseId, at: Date.now() };
  await updateJson("staff-audit", empty, data => { const records = data.guilds[guildId] ??= []; item.groupId = groupCase(records,item); records.push(item); });
  return item;
}
export async function getAudit(guildId: string): Promise<AuditEntry[]> {
  return (await readJson("staff-audit", empty)).guilds[guildId] ?? [];
}
export function activeWarnings(notes: ModNote[], now = Date.now()): ModNote[] {
  const revoked = new Set(notes.filter(n => n.kind === "note").map(n => n.text.match(/^Revoked warning ([^\s.]+)\. Reason:/)?.[1]).filter(Boolean));
  return notes.filter(n => {
    if (n.kind !== "warning" || revoked.has(n.id)) return false;
    const expiry = n.text.match(/\nExpires: ([^\n]+)$/)?.[1];
    if (!expiry || expiry === "Never") return true;
    const parsed = Date.parse(expiry);
    return Number.isFinite(parsed) && parsed > now;
  });
}
export async function roleIsSafe(guild: Guild, role: Role, warningRole = false): Promise<boolean> {
  if (role.id === guild.id || role.managed) return false;
  const settings = await getGuildSettings(guild.id);
  if (settings.selfRoles.includes(role.id) || settings.roleMappings.some(m => m.targetRoleId === role.id) || settings.leveling.tiers.some(t => t.roleId === role.id)) return false;
  if (!warningRole) return true;
  const policy = await getPolicy(guild.id);
  if (policy.roles[role.id] || settings.tickets.staffRoleIds.includes(role.id) || !role.editable) return false;
  return !role.permissions.any([P.Administrator,P.ManageGuild,P.ManageRoles,P.ManageChannels,P.ManageMessages,P.ModerateMembers,P.KickMembers,P.BanMembers,P.ManageWebhooks,P.ViewAuditLog,P.MentionEveryone,P.ManageEvents]);
}
const roleLocks = new Set<string>();
export async function syncWarningRole(guild: Guild, userId: string): Promise<void> {
  const key = guild.id + ":" + userId;
  if (roleLocks.has(key)) return;
  roleLocks.add(key);
  try {
    const policy = await getPolicy(guild.id);
    if (!policy.warningRoleId) return;
    const role = await guild.roles.fetch(policy.warningRoleId);
    if (!role || !(await roleIsSafe(guild, role, true))) throw new Error("Warning role is missing or unsafe.");
    const member = await guild.members.fetch({user: userId, force:true}).catch((e: unknown) => {
      if ((e as {code?:number}).code === 10007) return null;
      throw e;
    });
    if (!member || member.user.bot || member.id === guild.ownerId) return;
    const count = activeWarnings(await getModNotes(guild.id, userId)).length;
    const desired = count >= 2;
    if (member.roles.cache.has(role.id) === desired) return;
    if (desired) await member.roles.add(role, "Two or more active warnings");
    else await member.roles.remove(role, "Fewer than two active warnings");
    await recordAction(guild.id, {actorId:guild.client.user.id,targetId:userId,action:desired?"warning-role.add":"warning-role.remove",reason:"Active warning count: "+count,outcome:"succeeded"});
  } finally { roleLocks.delete(key); }
}
export async function syncGuildWarnings(guild: Guild): Promise<number> {
  const policy = await getPolicy(guild.id);
  if (!policy.warningRoleId) return 0;
  const role = await guild.roles.fetch(policy.warningRoleId);
  if (!role || !(await roleIsSafe(guild, role, true))) throw new Error("Warning role is missing or unsafe.");
  const notes = (await readJson<ModNotesFile>("modnotes", DEFAULT_MODNOTES)).guilds[guild.id] ?? [];
  const ids = new Set([...notes.filter(n=>n.kind==="warning").map(n=>n.userId), ...role.members.keys()]);
  let failures = 0;
  for (const id of ids) await syncWarningRole(guild,id).catch(e => { failures++; console.error("[warning-role]",e); });
  return failures;
}
export function registerWarningWorker(client: Client): void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { for (const guild of client.guilds.cache.values()) await syncGuildWarnings(guild).catch(e=>console.error("[warning-role]",e)); }
    finally { running = false; }
  };
  client.once("clientReady", () => { void tick(); setInterval(()=>void tick(), 300_000).unref(); });
  client.on("guildMemberAdd", member => { void syncWarningRole(member.guild,member.id).catch(e=>console.error("[warning-role]",e)); });
}
