import { readJson, updateJson } from "../storage/json-store.js";
import { MAX_FORUM_RESTRICTION_MS } from "./forum-restrictions-core.js";

export interface TicketRestriction {
  guildId: string;
  userId: string;
  moderatorId: string;
  reason: string;
  issuedAt: number;
  expiresAt: number;
}
type State = { guilds: Record<string, Record<string, TicketRestriction>> };
const empty: State = { guilds: {} };
const store = "ticket-restrictions";

export function activeTicketRestriction(record: TicketRestriction | undefined, now = Date.now()): TicketRestriction | undefined {
  return record && record.expiresAt > now ? record : undefined;
}

export async function getTicketRestriction(guildId: string, userId: string, now = Date.now()): Promise<TicketRestriction | undefined> {
  return activeTicketRestriction((await readJson(store, empty)).guilds[guildId]?.[userId], now);
}

export async function listTicketRestrictions(guildId: string, now = Date.now()): Promise<TicketRestriction[]> {
  return Object.values((await readJson(store, empty)).guilds[guildId] ?? {})
    .filter(record => record.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);
}

export async function addTicketRestriction(guildId: string, userId: string, moderatorId: string, durationMs: number, reason: string, now = Date.now()): Promise<TicketRestriction> {
  if (!Number.isInteger(durationMs) || durationMs < 60_000 || durationMs > MAX_FORUM_RESTRICTION_MS) throw new Error("Use a duration from 1m to 28d.");
  if (!reason.trim() || reason.length > 500) throw new Error("A reason of 1–500 characters is required.");
  const record = { guildId, userId, moderatorId, reason: reason.trim(), issuedAt: now, expiresAt: now + durationMs };
  await updateJson(store, empty, file => {
    const records = file.guilds[guildId] ??= {};
    if (activeTicketRestriction(records[userId], now)) throw new Error("This member already has an active ticket restriction. Lift it first to change the duration.");
    for (const [id, prior] of Object.entries(records)) if (prior.expiresAt <= now) delete records[id];
    records[userId] = record;
  });
  return record;
}

export async function liftTicketRestriction(guildId: string, userId: string, now = Date.now()): Promise<TicketRestriction | undefined> {
  let lifted: TicketRestriction | undefined;
  await updateJson(store, empty, file => {
    const records = file.guilds[guildId];
    if (!records) return;
    lifted = activeTicketRestriction(records[userId], now);
    delete records[userId];
  });
  return lifted;
}

export const ticketRestrictionNotice = (record: TicketRestriction): string =>
  `Your ability to open new tickets has been temporarily restricted until <t:${Math.floor(record.expiresAt / 1000)}:F> (<t:${Math.floor(record.expiresAt / 1000)}:R>).\nExisting tickets and other server access are unaffected.`;

export async function assertCanOpenTicket(guildId: string, userId: string): Promise<void> {
  const restriction = await getTicketRestriction(guildId, userId).catch(error => {
    console.error("[ticketrestrict] Could not verify ticket access", error);
    throw new Error("Ticket access could not be verified. Please try again later.");
  });
  if (restriction) throw new Error(ticketRestrictionNotice(restriction));
}
