import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Collection, Events, type Client, type Guild } from "discord.js";
import { resolveVerificationRoles, verificationAction, VerificationGuard, registerVerificationGuard } from "./verification-guard.js";

const role = (id: string, name: string) => ({ id, name, managed: false, editable: true, permissions: { has: () => false } });
const verified = role("v", "Verified"), unverified = role("u", "Unverified"), other = role("o", "Other");

test("resolve exact, case-insensitive role names; refuse missing or ambiguous roles", () => {
  assert.deepEqual(resolveVerificationRoles([verified, unverified, other]), { verified, unverified });
  assert.equal(resolveVerificationRoles([verified, role("x", "Not Unverified")]), null);
  assert.equal(resolveVerificationRoles([verified, unverified, role("x", "verified")]), null);
  assert.deepEqual(resolveVerificationRoles([verified, { ...unverified, name: " UNVERIFIED " }])?.unverified.id, "u");
});

test("role invariant: bots exempt, human members always have exactly the appropriate state", () => {
  for (const v of [false, true]) for (const u of [false, true]) assert.equal(verificationAction(true, v, u), null);
  assert.equal(verificationAction(false, false, false), "add");
  assert.equal(verificationAction(false, false, true), null);
  assert.equal(verificationAction(false, true, false), null);
  assert.equal(verificationAction(false, true, true), "remove");
});

function fixture(id = "g", assigned: string[] = [], bot = false) {
  const roles = new Collection([verified, unverified, other].map(r => [r.id, r]));
  const state = new Set(assigned);
  const actions: string[] = [];
  const member = {
    id: "member", user: { bot },
    roles: { cache: state, async add(id: string) { actions.push(`add:${id}`); state.add(id); }, async remove(id: string) { actions.push(`remove:${id}`); state.delete(id); } },
    guild: null as unknown as Guild,
  };
  const members = new Collection([[member.id, member]]);
  const guild = { id, available: true, roles: { cache: roles, fetch: async () => roles }, members: { cache: members, fetch: async () => members } } as unknown as Guild;
  member.guild = guild;
  return { guild, member, state, actions, roles };
}

test("join, manual Unverified removal, Bloxlink Verified grant and Verified loss", async () => {
  const { guild, member, state, actions } = fixture("g", ["o"]);
  const guard = new VerificationGuard();
  await guard.sync(guild, member.id);
  await guard.sync(guild, member.id); // repeat event does not write again
  assert.deepEqual([...state].sort(), ["o", "u"]);
  state.delete("u");
  await guard.sync(guild, member.id);
  state.add("v");
  await guard.sync(guild, member.id);
  assert.deepEqual([...state].sort(), ["o", "v"]);
  state.delete("v");
  await guard.sync(guild, member.id);
  assert.deepEqual(actions, ["add:u", "add:u", "remove:u", "add:u"]);
  assert.deepEqual([...state].sort(), ["o", "u"]);
});

test("a Verified grant during an in-flight Unverified add is reconciled on the follow-up event", async () => {
  const { guild, member, state, actions } = fixture();
  const guard = new VerificationGuard();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(r => { started = r; });
  const hold = new Promise<void>(r => { release = r; });
  const add = member.roles.add;
  member.roles.add = async id => { started(); await hold; await add(id); };
  const a = guard.sync(guild, member.id);
  await entered;
  state.add("v");
  const b = guard.sync(guild, member.id);
  release();
  await Promise.all([a, b]);
  assert.deepEqual(actions, ["add:u", "remove:u"]);
  assert.deepEqual([...state], ["v"]);
});

test("startup sweep repairs existing humans and never modifies bots", async () => {
  const guard = new VerificationGuard();
  const human = fixture("g", ["v", "u"]);
  await guard.sweep(human.guild);
  assert.deepEqual(human.actions, ["remove:u"]);
  const automated = fixture("g", [], true);
  await guard.sweep(automated.guild);
  assert.deepEqual(automated.actions, []);
});

test("missing, duplicate, or unmanageable role causes no role changes", async () => {
  const guard = new VerificationGuard();
  const f = fixture();
  f.roles.delete("v");
  await guard.sync(f.guild, f.member.id);
  f.roles.set("v", verified);
  f.roles.set("dup", role("dup", "Verified"));
  await guard.sync(f.guild, f.member.id);
  f.roles.delete("dup");
  f.roles.set("u", { ...unverified, editable: false });
  await guard.sync(f.guild, f.member.id);
  assert.deepEqual(f.actions, []);
});

test("event registration only changes members of the configured FERAL guild", async () => {
  const client = new EventEmitter() as unknown as Client;
  registerVerificationGuard(client, "feral");
  const a = fixture("feral"), b = fixture("other");
  client.emit(Events.GuildMemberAdd, a.member as never);
  client.emit(Events.GuildMemberAdd, b.member as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(a.actions, ["add:u"]);
  assert.deepEqual(b.actions, []);
  a.state.add("v");
  client.emit(Events.GuildMemberUpdate, a.member as never, a.member as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(a.actions, ["add:u", "remove:u"]);
});
