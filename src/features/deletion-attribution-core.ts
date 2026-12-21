// Gateway deletions lack an executor ID. Audit logs may aggregate multiple
// message deletions, so correlate cautiously and never reuse consumed counts.
export interface DeletionAuditEntry {
  id: string;
  targetId: string | null;
  executorId: string | null;
  actor: string;
  createdAt: number;
  channelId?: string;
  count?: number;
}

const BEFORE = 8_000;
const AFTER = 6_000;
export const inDeletionWindow = (time: number, eventAt: number) =>
  time >= eventAt - BEFORE && time <= eventAt + AFTER;

export function exactDeletionActor(entries: DeletionAuditEntry[], targetId: string, eventAt: number): string | null {
  const matches = entries.filter(e => e.targetId === targetId && inDeletionWindow(e.createdAt, eventAt));
  return matches.length === 1 && matches[0]!.executorId ? matches[0]!.actor : null;
}

type Observed = { count: number; available: number; changedAt: number; seenAt: number };
type Match = { status: "matched"; actor: string } | { status: "none" | "unknown" | "ambiguous" };

export class MessageDeletionTracker {
  private observations = new Map<string, Observed>();

  observe(entries: DeletionAuditEntry[], now: number) {
    for (const [id, record] of this.observations) {
      if (now - record.seenAt > 3_600_000) this.observations.delete(id);
    }
    for (const entry of entries) {
      const count = entry.count ?? 0;
      if (!Number.isSafeInteger(count) || count < 1) continue;
      const previous = this.observations.get(entry.id);
      if (!previous) {
        const recent = inDeletionWindow(entry.createdAt, now);
        this.observations.set(entry.id, { count, available: recent ? count : 0, changedAt: entry.createdAt, seenAt: now });
      } else {
        if (count > previous.count) {
          const carry = inDeletionWindow(previous.changedAt, now) ? previous.available : 0;
          // A count accumulated since a much older snapshot cannot be timed.
          const recentBaseline = now - previous.seenAt <= BEFORE;
          previous.available = recentBaseline ? carry + count - previous.count : 0;
          previous.changedAt = now;
          previous.count = count;
        }
        previous.seenAt = now;
      }
    }
    while (this.observations.size > 5000) {
      const oldest = this.observations.keys().next().value;
      if (oldest === undefined) break;
      this.observations.delete(oldest);
    }
  }

  single(entries: DeletionAuditEntry[], channelId: string, authorId: string | undefined, eventAt: number): Match {
    if (!authorId) return { status: "unknown" };
    const relevant = entries.filter(e => e.targetId === authorId && e.channelId === channelId);
    const candidates = relevant.filter(e => {
      const observed = this.observations.get(e.id);
      return observed && observed.available > 0 && inDeletionWindow(observed.changedAt, eventAt);
    });
    if (candidates.length > 1) return { status: "ambiguous" };
    if (candidates.length !== 1 || !candidates[0]!.executorId) {
      // Existing matching entries (including older aggregates) make it unsafe
      // to infer self-deletion just because a fresh count wasn't observed.
      return { status: relevant.length ? "unknown" : "none" };
    }
    const entry = candidates[0]!;
    this.observations.get(entry.id)!.available--;
    return { status: "matched", actor: entry.actor };
  }

  bulk(entries: DeletionAuditEntry[], channelId: string, count: number, eventAt: number): Match {
    const candidates = entries.filter(e => {
      const observed = this.observations.get(e.id);
      return (e.channelId ?? e.targetId) === channelId && e.count === count &&
        observed && observed.available >= count && inDeletionWindow(observed.changedAt, eventAt);
    });
    if (candidates.length > 1) return { status: "ambiguous" };
    if (candidates.length !== 1 || !candidates[0]!.executorId) return { status: "unknown" };
    const entry = candidates[0]!;
    this.observations.get(entry.id)!.available -= count;
    return { status: "matched", actor: entry.actor };
  }
}
