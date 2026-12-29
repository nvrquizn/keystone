export const mediaKinds = ["gif", "sticker", "image", "video", "attachment"] as const;
export type MediaKind = typeof mediaKinds[number];
export const rateKinds = ["all", ...mediaKinds] as const;
export type RateKind = typeof rateKinds[number];
export type GuardRule = "heading" | "text" | "gif-role" | "blocked-term" | "spam" | `rate-${RateKind}`;
export type Exemptions = Partial<Record<GuardRule, { channels: string[]; roles: string[] }>>;
export type MediaCounts = Record<MediaKind, number>;
export type Rate = { count: number; seconds: number };

export function isExempt(exemptions: Exemptions, rule: GuardRule, channel: string, parent: string, roles: readonly string[]): boolean {
  const e = exemptions[rule];
  return !!e && (e.channels.includes(channel) || (!!parent && e.channels.includes(parent)) || roles.some(id => e.roles.includes(id)));
}

export const gifUrl = /https?:\/\/(?:[\w-]+\.)*(?:tenor\.com\/(?:view|search)\/|giphy\.com\/(?:gifs|media|embed)\/|klipy\.com\/gifs\/)|https?:\/\/[^\s<>]+\.gif(?=[?#\s<>]|$)/i;

export function countMedia(content: string, attachments: Iterable<{name: string; url: string; contentType: string | null}>, stickers: number, gifEmbeds: number): MediaCounts {
  const result = { gif: 0, sticker: stickers, image: 0, video: 0, attachment: 0 };
  let linked = 0;
  for (const url of content.match(/https?:\/\/[^\s<>]+/gi) ?? []) if (gifUrl.test(url)) linked++;
  result.gif = Math.max(linked, gifEmbeds);
  for (const a of attachments) {
    result.attachment++;
    const mime = a.contentType?.toLowerCase() ?? "";
    if (mime === "image/gif" || /\.gif$/i.test(a.name)) result.gif++;
    else if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif|bmp|heic)$/i.test(a.name)) result.image++;
    else if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v|mkv|avi)$/i.test(a.name)) result.video++;
  }
  return result;
}

/** A combined content budget counts every posted item once, regardless of its
 * media type. Discord-generated previews of links/uploads are not new items. */
export function contentItems(
  content: string,
  attachmentIds: Iterable<string>,
  stickerIds: Iterable<string>,
  embedKeys: readonly string[] = [],
  hasPoll = false,
  forwardIds: Iterable<string> = [],
): string[] {
  const attachments = Array.from(attachmentIds, id => "attachment:" + id);
  const stickers = Array.from(stickerIds, id => "sticker:" + id);
  const links = Array.from(content.matchAll(/(?:https?:\/\/|(?<![\w@])www\.)[^\s<>]+/gi),
    m => "link:" + m[0].replace(/[.,!?;:)\]}'"\x60]+$/g, ""));
  // Link and attachment previews can arrive later as message updates. Count
  // original items rather than counting those previews again.
  const embeds = links.length || attachments.length ? [] : embedKeys.map(key => "embed:" + key);
  return [...attachments, ...stickers, ...links, ...embeds, ...(hasPoll ? ["poll"] : []),
    ...Array.from(forwardIds, id => "forward:" + id)];
}

/** Only new occurrences count on edits; removing items never refunds capacity. */
export function newContentItemCount(current: readonly string[], previous: readonly string[] = []): number {
  const remaining = new Map<string, number>();
  for (const key of previous) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  let added = 0;
  for (const key of current) {
    const before = remaining.get(key) ?? 0;
    if (before) remaining.set(key, before - 1);
    else added++;
  }
  return added;
}

/** Sliding channel-wide window. Rejects atomically; rejected attempts never extend it. */
export class MediaWindow {
  private entries = new Map<string, Array<{at: number; count: number}>>();
  check(key: string, count: number, rate: Rate, now: number): boolean {
    const rows = (this.entries.get(key) ?? []).filter(x => now - x.at < rate.seconds * 1000);
    if (rows.length) this.entries.set(key, rows); else this.entries.delete(key);
    return rows.reduce((n, x) => n + x.count, 0) + count <= rate.count;
  }
  add(key: string, count: number, now: number): void {
    if (count > 0) this.entries.set(key, [...(this.entries.get(key) ?? []), {at: now, count}]);
  }
  clearExpired(now: number): void {
    for (const [key, rows] of this.entries) {
      const live = rows.filter(x => now - x.at < 300_000);
      if (live.length) this.entries.set(key, live); else this.entries.delete(key);
    }
  }
}
