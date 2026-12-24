const EXACT = new Set([
  "sak", "sakhmet", "morg", "morghul", "morgul",
  "admin", "admins", "administrator", "administrators",
  "mod", "mods", "moderator", "moderators",
]);
const FUZZY = ["sakhmet", "morghul", "morgul"];
const NON_ALIAS_WORDS = new Set(["morgue", "morgues"]);

function oneEditOrTranspose(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const differs = [...a].map((c, i) => c === b[i] ? -1 : i).filter(i => i >= 0);
    if (differs.length <= 1) return true;
    const [i, j] = differs;
    return differs.length === 2 && i !== undefined && j === i + 1 && a[i] === b[j] && a[j] === b[i];
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1);
}

/** Exact whole words, plus one-character edits/transpositions for distinctive longer names. */
export function matchPersonalKeywords(content: string, recipientId?: string): string[] {
  const normalized = content.normalize("NFKC").toLowerCase();
  const words = normalized.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const matches = new Set<string>();
  for (const word of words) {
    if (EXACT.has(word)) matches.add(word);
    else if (!NON_ALIAS_WORDS.has(word) && /^[a-z]{5,8}$/.test(word) && FUZZY.some(alias => oneEditOrTranspose(word, alias))) matches.add(word);
  }
  if (recipientId && /^\d{17,20}$/.test(recipientId) &&
    new RegExp(`<@!?${recipientId}>`).test(content)) matches.add("@mention");
  return [...matches];
}

export function isTicketChannel(name: string, topic?: string | null): boolean {
  return /^\s*(?:ticket|closed)-/i.test(name) || /FERAL ticket owner:/i.test(topic ?? "");
}

export function channelNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const HOUR = 60 * 60_000;
export const INACTIVITY_MS = 4 * HOUR;
export const PING_SPACING_MS = 6 * HOUR;
export const PING_WINDOW_MS = 24 * HOUR;
export const MAX_PINGS = 4;

export function recentPings(pings: readonly number[], now: number): number[] {
  return pings.filter(t => Number.isFinite(t) && t > now - PING_WINDOW_MS && t <= now).sort((a,b) => a-b);
}

export function shouldSendCheckIn(now: number, lastActivity: number, pingTimes: readonly number[], inVoice: boolean): boolean {
  if (inVoice || !Number.isFinite(lastActivity) || now - lastActivity < INACTIVITY_MS) return false;
  const pings = recentPings(pingTimes, now);
  return pings.length < MAX_PINGS && (pings.length === 0 || now - pings[pings.length-1]! >= PING_SPACING_MS);
}
