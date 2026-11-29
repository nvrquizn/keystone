export const MAX_FORUM_RESTRICTION_MS = 28 * 24 * 60 * 60 * 1000;

/** Whole-number durations only; use a short finite maximum for this forum-specific sanction. */
export function parseForumRestrictionDuration(input: string): number | null {
  const match = /^([1-9]\d{0,3})(m|h|d)$/i.exec(input.trim());
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const factor = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const result = count * factor;
  return result >= 60_000 && result <= MAX_FORUM_RESTRICTION_MS ? result : null;
}

export function formatForumRestrictionDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes % 1440 === 0) return String(minutes / 1440) + " day(s)";
  if (minutes % 60 === 0) return String(minutes / 60) + " hour(s)";
  return String(minutes) + " minute(s)";
}
