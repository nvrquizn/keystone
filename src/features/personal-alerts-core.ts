const EXACT = new Set([
  "sak", "sakhmet", "morg", "morghul", "morgul",
  "admin", "admins", "administrator", "administrators",
  "mod", "mods", "moderator", "moderators",
  "staff", "staffs", "staffer", "staffers",
]);
const T6_EXACT = new Set(["t6", "t6btw", "t6washere", "t6_btw", "t6_washere", "t6was_here", "t6_was_here"]);
export type PersonalAlertProfile = "primary" | "t6";
export type PersonalAlertRecipient = { userId: string; profile: PersonalAlertProfile };

export function personalAlertRecipients(env: Record<string, string | undefined>): PersonalAlertRecipient[] {
  const candidates: [string | undefined, PersonalAlertProfile][] = [
    [env.KEYSTONE_PERSONAL_ALERT_USER_ID, "primary"],
    [env.KEYSTONE_PERSONAL_ALERT_T6_USER_ID, "t6"],
  ];
  const recipients: PersonalAlertRecipient[] = [];
  for (const [configured, profile] of candidates) {
    const userId = configured?.trim();
    if (userId && /^\d{17,20}$/.test(userId) && !recipients.some(recipient => recipient.userId === userId)) {
      recipients.push({userId, profile});
    }
  }
  return recipients;
}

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
export function matchPersonalKeywords(content: string, recipientId?: string, profile: PersonalAlertProfile = "primary"): string[] {
  const normalized = content.normalize("NFKC").toLowerCase();
  const words = normalized.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const matches = new Set<string>();
  for (const word of words) {
    if (profile === "t6") {
      if (T6_EXACT.has(word)) matches.add(word);
    } else if (EXACT.has(word)) matches.add(word);
    else if (!NON_ALIAS_WORDS.has(word) && /^[a-z]{5,8}$/.test(word) && FUZZY.some(alias => oneEditOrTranspose(word, alias))) matches.add(word);
  }
  if (recipientId && /^\d{17,20}$/.test(recipientId) &&
    new RegExp(`<@!?${recipientId}>`).test(content)) matches.add("@mention");
  return [...matches];
}

export function isTicketChannel(name: string, topic?: string | null): boolean {
  return /^\s*(?:ticket|closed)-/i.test(name) || /FERAL ticket owner:/i.test(topic ?? "");
}
