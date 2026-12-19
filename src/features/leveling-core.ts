/** Active server boosters gain 50% more eligible activity XP, rounded to whole XP. */
export const BOOSTER_XP_MULTIPLIER = 1.5;

export function activityXp(
  baseXp: number,
  premiumSinceTimestamp: number | null | undefined,
  remainingCap = Number.POSITIVE_INFINITY,
): number {
  const multiplier = premiumSinceTimestamp != null ? BOOSTER_XP_MULTIPLIER : 1;
  return Math.max(0, Math.min(Math.round(baseXp * multiplier), remainingCap));
}
