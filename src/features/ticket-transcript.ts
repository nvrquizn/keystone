/** Keep each upload comfortably below the attachment limit, regardless of UTF-8 expansion. */
export const TRANSCRIPT_PART_BYTES = 900_000;

type TranscriptMessage = {
  id: string;
  createdTimestamp: number;
  author: { tag: string };
  cleanContent: string;
  attachments: { values(): IterableIterator<{ url: string }> };
};

type FetchPage = (before?: string) => Promise<readonly TranscriptMessage[]>;

/** Fetch the complete available history, oldest first in the resulting transcript. */
export async function collectTranscript(fetchPage: FetchPage): Promise<string> {
  const lines: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = [...await fetchPage(before)];
    if (!page.length) break;
    page.sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : BigInt(a.id) < BigInt(b.id) ? 1 : 0);
    for (const message of page) {
      // Reject a non-advancing or overlapping page instead of silently archiving duplicates.
      if (before !== undefined && BigInt(message.id) >= BigInt(before)) {
        throw new Error("Ticket history pagination did not advance.");
      }
      before = message.id;
      const attachments = [...message.attachments.values()].map(a => a.url).join(" ");
      const line = `[${new Date(message.createdTimestamp).toISOString()}] ${message.author.tag}: ${message.cleanContent}`;
      lines.push(attachments ? `${line} ${attachments}` : line);
    }
  }
  return lines.reverse().join("\n");
}

/** Split at message/line boundaries when possible; never split a UTF-8 code point. */
export function splitTranscript(text: string, maxBytes = TRANSCRIPT_PART_BYTES): Buffer[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) throw new Error("Invalid transcript part size.");
  const bytes = Buffer.from(text || "No transcript content.", "utf8");
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + maxBytes, bytes.length);
    if (end < bytes.length) {
      const newline = bytes.lastIndexOf(0x0a, end - 1);
      if (newline >= start) {
        end = newline + 1;
      } else {
        while ((bytes[end]! & 0xc0) === 0x80) end--;
      }
    }
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  return parts;
}

type TranscriptFile = { name: string; data: Buffer; part: number; total: number };
type Delivery = { id: string; channelId: string };

/** A receipt is returned only when every part has been successfully sent. */
export async function deliverTranscript(
  number: number,
  text: string,
  send: (file: TranscriptFile) => Promise<Delivery>,
  maxBytes = TRANSCRIPT_PART_BYTES,
): Promise<{ messageId: string; messageIds: string[]; destinationId: string }> {
  const parts = splitTranscript(text, maxBytes);
  const messageIds: string[] = [];
  let destinationId: string | undefined;
  const digits = Math.max(2, String(parts.length).length);
  for (const [i, data] of parts.entries()) {
    const part = i + 1;
    const name = parts.length === 1
      ? `ticket-${number}.txt`
      : `ticket-${number}-part-${String(part).padStart(digits, "0")}.txt`;
    const delivery = await send({ name, data, part, total: parts.length });
    if (destinationId !== undefined && delivery.channelId !== destinationId) {
      throw new Error("Transcript destination changed during delivery.");
    }
    destinationId = delivery.channelId;
    messageIds.push(delivery.id);
  }
  return { messageId: messageIds[0]!, messageIds, destinationId: destinationId! };
}
