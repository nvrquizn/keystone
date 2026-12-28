import { Events, PermissionFlagsBits, type Client, type Guild, type Role } from "discord.js";

export const VERIFICATION_SWEEP_MS = 15 * 60_000;

type NamedRole = { id: string; name: string };
export function resolveVerificationRoles<T extends NamedRole>(roles: Iterable<T>): { verified: T; unverified: T } | null {
  const all = [...roles];
  const matches = (name: string) => all.filter(role => role.name.trim().toLowerCase() === name);
  const verified = matches("verified");
  const unverified = matches("unverified");
  if (verified.length !== 1 || unverified.length !== 1 || verified[0]!.id === unverified[0]!.id) return null;
  return { verified: verified[0]!, unverified: unverified[0]! };
}

export function verificationAction(bot: boolean, verified: boolean, unverified: boolean): "add" | "remove" | null {
  if (bot) return null;
  if (!verified && !unverified) return "add";
  if (verified && unverified) return "remove";
  return null;
}

/** Reconcile only Unverified. Never grant or revoke Verified, never replace a
 * member's full role list, and re-read the current cache after concurrent events. */
export class VerificationGuard {
  private readonly pending = new Map<string, { dirty: boolean; task: Promise<boolean> }>();
  private lastProblem: string | null = null;

  private usableRoles(guild: Guild): { verified: Role; unverified: Role } | null {
    const roles = resolveVerificationRoles(guild.roles.cache.values());
    const problem = !roles ? "Expected exactly one Verified and one Unverified role."
      : roles.unverified.id === guild.id || roles.unverified.managed || !roles.unverified.editable
        ? "Keystone must be able to manage the Unverified role."
        : roles.unverified.permissions.has(PermissionFlagsBits.Administrator)
          ? "Unverified must not grant Administrator." : null;
    if (problem) {
      if (problem !== this.lastProblem) console.error(`[verification] ${problem}`);
      this.lastProblem = problem;
      return null;
    }
    this.lastProblem = null;
    return roles;
  }

  sync(guild: Guild, memberId: string): Promise<boolean> {
    const key = `${guild.id}:${memberId}`;
    const existing = this.pending.get(key);
    if (existing) { existing.dirty = true; return existing.task; }
    const state = { dirty: true, task: Promise.resolve(false) };
    // Defer until pending is populated, even for synchronous/no-op paths.
    state.task = Promise.resolve().then(async () => {
      let changed = false;
      while (state.dirty) {
        state.dirty = false;
        const member = guild.members.cache.get(memberId);
        if (!member || member.user.bot) continue;
        const roles = this.usableRoles(guild);
        if (!roles) continue;
        const action = verificationAction(false, member.roles.cache.has(roles.verified.id), member.roles.cache.has(roles.unverified.id));
        if (action === "add") {
          await member.roles.add(roles.unverified.id, "Verification guard: Verified role is missing");
          changed = true;
        } else if (action === "remove") {
          await member.roles.remove(roles.unverified.id, "Verification guard: Verified role is present");
          changed = true;
        }
      }
      return changed;
    }).finally(() => { this.pending.delete(key); });
    this.pending.set(key, state);
    return state.task;
  }

  async sweep(guild: Guild): Promise<void> {
    await guild.roles.fetch();
    const roles = this.usableRoles(guild);
    if (!roles) return;
    const members = await guild.members.fetch({ time: 120_000 });
    let changed = 0, failures = 0;
    // Sequential edits keep large existing-member backfills rate-limit friendly.
    for (const member of members.values()) {
      if (member.user.bot) continue;
      try { if (await this.sync(guild, member.id)) changed++; }
      catch (error) { failures++; console.error(`[verification] Could not reconcile member ${member.id}:`, error); }
    }
    console.log(`[verification] Guild ${guild.id}: checked ${members.size} members; changed ${changed}; failed ${failures}.`);
  }
}

export function registerVerificationGuard(client: Client, guildId: string): void {
  const guard = new VerificationGuard();
  const sync = (guild: Guild, id: string) => {
    if (guild.id !== guildId) return;
    void guard.sync(guild, id).catch(error => console.error(`[verification] Member ${id}:`, error));
  };
  client.on(Events.GuildMemberAdd, member => sync(member.guild, member.id));
  client.on(Events.GuildMemberUpdate, (_old, member) => sync(member.guild, member.id));
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const guild = client.guilds.cache.get(guildId);
      if (guild?.available) await guard.sweep(guild);
    } catch (error) { console.error("[verification] Guild sweep failed:", error); }
    finally { running = false; }
  };
  client.once(Events.ClientReady, () => {
    void sweep();
    setInterval(() => void sweep(), VERIFICATION_SWEEP_MS).unref();
  });
}
