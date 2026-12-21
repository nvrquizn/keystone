import { AuditLogEvent, type Guild } from "discord.js";
import { setTimeout as delay } from "node:timers/promises";
import { exactDeletionActor, MessageDeletionTracker, type DeletionAuditEntry } from "../features/deletion-attribution-core.js";

const UNKNOWN = "Unknown — no reliable audit-log match";
const UNAVAILABLE = "Unknown — audit log unavailable";
const tracker = new MessageDeletionTracker();
const pending = new Map<string, Promise<DeletionAuditEntry[] | null>>();

// Requests for the same server/action share one delayed fetch during bursts.
function snapshot(guild: Guild, type: AuditLogEvent): Promise<DeletionAuditEntry[] | null> {
  const key = `${guild.id}:${type}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const request = (async () => {
    await delay(1_250);
    try {
      const logs = await guild.fetchAuditLogs({ type, limit: 50 });
      const entries: DeletionAuditEntry[] = logs.entries.map(e => {
        const extra = e.extra as { channel?: { id?: string }; count?: number } | null;
        const executorId = e.executorId;
        return {
          id: e.id,
          targetId: type === AuditLogEvent.InviteDelete
            ? (typeof e.changes?.find(change => change.key === "code")?.old === "string"
              ? String(e.changes.find(change => change.key === "code")!.old)
              : null)
            : e.targetId,
          executorId,
          actor: executorId ? `${e.executor?.tag ?? "User"} (${executorId})` : "Unknown",
          createdAt: e.createdTimestamp,
          channelId: extra?.channel?.id,
          count: extra?.count,
        };
      });
      if (type === AuditLogEvent.MessageDelete || type === AuditLogEvent.MessageBulkDelete) tracker.observe(entries, Date.now());
      return entries;
    } catch {
      return null;
    }
  })();
  pending.set(key, request);
  void request.finally(() => { if (pending.get(key) === request) pending.delete(key); });
  return request;
}

export async function deletedEntityActor(guild: Guild, type: AuditLogEvent, targetId: string): Promise<string> {
  const eventAt = Date.now();
  let available = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const entries = await snapshot(guild, type);
    if (!entries) continue;
    available = true;
    const actor = exactDeletionActor(entries, targetId, eventAt);
    if (actor) return actor;
  }
  return available ? UNKNOWN : UNAVAILABLE;
}

export async function deletedMessageActor(guild: Guild, channelId: string, authorId?: string, authorLabel?: string): Promise<string> {
  const eventAt = Date.now();
  if (!authorId) return "Unknown — message author was not cached";
  let complete = true;
  let uncertain = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const entries = await snapshot(guild, AuditLogEvent.MessageDelete);
    if (!entries) { complete = false; continue; }
    const result = tracker.single(entries, channelId, authorId, eventAt);
    if (result.status === "matched") return `Likely ${result.actor} — correlated audit log`;
    if (result.status === "ambiguous") return "Unknown — multiple possible audit-log actors";
    if (result.status === "unknown") uncertain = true;
  }
  if (!complete) return UNAVAILABLE;
  if (uncertain) return UNKNOWN;
  return `Unverified — possibly the author (${authorLabel ?? authorId}); no matching audit entry`;
}

export async function deletedBulkActor(guild: Guild, channelId: string, count: number): Promise<string> {
  const eventAt = Date.now();
  let available = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const entries = await snapshot(guild, AuditLogEvent.MessageBulkDelete);
    if (!entries) continue;
    available = true;
    const result = tracker.bulk(entries, channelId, count, eventAt);
    if (result.status === "matched") return `Likely ${result.actor} — correlated audit log`;
    if (result.status === "ambiguous") return "Unknown — multiple possible audit-log actors";
  }
  return available ? UNKNOWN : UNAVAILABLE;
}
