// Keep the original attachment URL and signed parameters; never follow redirects or use a transformed preview.
type EvidenceAttachment = { url: string; name: string; size: number; contentType?: string | null };
const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 15_000;

class DownloadError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

function validatedUrl(raw: string): URL {
  const url = new URL(raw);
  const attachmentPath = url.pathname.startsWith("/attachments/") || url.pathname.startsWith("/ephemeral-attachments/");
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) || !attachmentPath) {
    throw new Error("Evidence must be a Discord-uploaded attachment.");
  }
  return url;
}

function mime(value: string | null | undefined): string {
  const type = (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "image/jpg" ? "image/jpeg" : type;
}

function completeRasterType(bytes: Buffer): string | undefined {
  // Conservative file-boundary checks for the common screenshot formats.
  // These checks supplement, not replace, complete HTTP framing.
  if (bytes.length >= 20 &&
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) return "image/png";
  if (bytes.length >= 5 && bytes[0] === 0xff && bytes[1] === 0xd8 &&
      bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return "image/jpeg";
  if (bytes.length >= 13 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) &&
      bytes.at(-1) === 0x3b) return "image/gif";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) + 8 === bytes.length) return "image/webp";
  return undefined;
}

function expectedRasterType(attachment: EvidenceAttachment): string {
  const declared = mime(attachment.contentType);
  if (declared && declared !== "application/octet-stream") return declared;
  const extension = attachment.name.split(".").at(-1)?.toLowerCase();
  switch (extension) {
    case "png": return "image/png";
    case "jpeg": case "jpg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    default: return "";
  }
}

function incomplete(expected: number, actual: number, httpLength: number | undefined): DownloadError {
  console.warn("[case-evidence] Incomplete download:", { expectedBytes: expected, downloadedBytes: actual, httpBytes: httpLength });
  return new DownloadError("Evidence download was incomplete. Please upload it again.");
}

async function downloadOnce(url: URL, attachment: EvidenceAttachment, remainingBytes: number): Promise<Buffer> {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    headers: { "Accept-Encoding": "identity" },
  });
  if (response.status !== 200 || response.headers.has("content-range") || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new DownloadError("Could not download complete evidence. Please upload it again.");
  }

  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const rawLength = response.headers.get("content-length");
  // Fetch can transparently decompress a response. Only use Content-Length to
  // verify decoded bytes when it describes the unencoded representation.
  const httpLength = (!encoding || encoding === "identity") && rawLength !== null && /^\d+$/.test(rawLength)
    ? Number(rawLength) : undefined;
  const limit = Math.min(remainingBytes, attachment.size);
  if (httpLength !== undefined && (!Number.isSafeInteger(httpLength) || httpLength > limit)) {
    await response.body.cancel().catch(() => undefined);
    throw new DownloadError("Evidence download exceeds the allowed size.", false);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new DownloadError("Evidence download exceeds the allowed size.", false);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  if (size === 0 || (httpLength !== undefined && size !== httpLength)) {
    throw incomplete(attachment.size, size, httpLength);
  }
  const bytes = Buffer.concat(chunks, size);
  if (size === attachment.size) return bytes;

  // Discord may report the pre-processing image size rather than the size of
  // the uploaded raster. Accept a smaller image only if the original CDN
  // returned a full, explicitly sized response and the file boundaries/type
  // agree. Do not relax the exact-size rule for other file types or opaque data.
  const raster = completeRasterType(bytes);
  const servedType = mime(response.headers.get("content-type"));
  if (httpLength === size && raster && raster === expectedRasterType(attachment) &&
      (!servedType || servedType === "application/octet-stream" || servedType === raster)) {
    console.warn("[case-evidence] Accepted complete smaller image:", {
      expectedBytes: attachment.size, downloadedBytes: size, httpBytes: httpLength, type: raster,
    });
    return bytes;
  }
  throw incomplete(attachment.size, size, httpLength);
}

/** Retry transient failures only; never retry invalid URLs or size-limit violations. */
export async function downloadEvidence(attachment: EvidenceAttachment, remainingBytes: number): Promise<Buffer> {
  const url = validatedUrl(attachment.url);
  if (!Number.isSafeInteger(attachment.size) || attachment.size <= 0) {
    throw new Error("Evidence attachment is empty or has an invalid size.");
  }
  if (attachment.size > remainingBytes) throw new Error("Evidence exceeds 10 MiB combined. Compress the media or attach it separately.");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await downloadOnce(url, attachment, remainingBytes);
    } catch (error) {
      if (error instanceof DownloadError && !error.retryable) throw error;
      // Never log signed URLs, filenames, or evidence contents.
      console.warn("[case-evidence] Download attempt failed:", { attempt, expectedBytes: attachment.size,
        reason: error instanceof DownloadError ? error.message : "Network or response stream error" });
      if (attempt === MAX_ATTEMPTS) {
        throw error instanceof DownloadError ? error : new Error("Could not download evidence after several attempts. Please upload it again.");
      }
    }
  }
  throw new Error("Could not download evidence. Please upload it again.");
}
