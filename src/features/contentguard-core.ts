export const mediaKinds = ["gif", "sticker", "image", "video", "attachment"] as const;
export type MediaKind = typeof mediaKinds[number];
export type GuardRule = "heading" | "text" | "gif-role" | "blocked-term" | "spam" | `rate-${MediaKind}`;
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
