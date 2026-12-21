import type { ModNote } from "../storage/schema.js";

// The same active-warning predicate used by escalation and warning-role sync.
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

export function summarizeWarnings(notes: ModNote[], now = Date.now()) {
  const byUser = new Map<string, ModNote[]>();
  for (const note of notes) {
    const group = byUser.get(note.userId) ?? [];
    group.push(note);
    byUser.set(note.userId, group);
  }
  const users = [...byUser].map(([userId, records]) => ({
    userId,
    warnings: activeWarnings(records, now).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
  })).filter(group => group.warnings.length > 0)
    .sort((a, b) => b.warnings.length - a.warnings.length || a.userId.localeCompare(b.userId));
  const all = users.flatMap(group => group.warnings);
  const permanent = all.filter(note => {
    const expiry = note.text.match(/\nExpires: ([^\n]+)$/)?.[1];
    return !expiry || expiry === "Never";
  }).length;
  return {
    users,
    total: all.length,
    permanent,
    expiring: all.length - permanent,
    one: users.filter(group => group.warnings.length === 1).length,
    two: users.filter(group => group.warnings.length === 2).length,
    threePlus: users.filter(group => group.warnings.length >= 3).length,
  };
}

export function warningReport(summary: ReturnType<typeof summarizeWarnings>, nameOf: (id: string) => string, now: number): string {
  const label = (id: string) => `${nameOf(id)} (${id})`;
  const issued = (time: number) => Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : "Unknown";
  const lines = [
    "KEYSTONE | ACTIVE WARNING REPORT",
    `Snapshot: ${issued(now)}`,
    `Active warnings: ${summary.total} | Users: ${summary.users.length}`,
    "Includes all stored active warnings in this server, including those against users who have left or been banned.",
    "",
  ];
  for (const group of summary.users) {
    lines.push(`${label(group.userId)} — ${group.warnings.length} active warning(s)`);
    for (const warning of group.warnings) {
      const expiry = warning.text.match(/\nExpires: ([^\n]+)$/)?.[1] ?? "Never";
      const reason = warning.text.replace(/\nExpires: [^\n]+$/, "").trim() || "No reason stored.";
      lines.push(`  Warning ID: ${warning.id}`, `  Issued by: ${label(warning.moderatorId)}`, `  Issued: ${issued(warning.createdAt)}`, `  Expires: ${expiry}`, `  Reason: ${reason}`, "");
    }
  }
  return lines.join("\n");
}
