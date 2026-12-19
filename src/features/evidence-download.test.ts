import test from "node:test";
import assert from "node:assert/strict";
import { downloadEvidence } from "./evidence-download.js";

const url = "https://cdn.discordapp.com/ephemeral-attachments/1/2/proof.png?ex=abc&is=def&hm=123";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEz8AAAAASUVORK5CYII=", "base64");
const attachment = { url, name: "proof.png", size: png.length, contentType: "image/png" };
const limit = 10 * 1024 * 1024;

function imageResponse(bytes: Uint8Array, length: number = bytes.length, headers: Record<string, string> = {}): Response {
  return new Response(Uint8Array.from(bytes), {
    headers: { "content-type": "image/png", "content-length": String(length), ...headers },
  });
}

test("normal desktop and signed ephemeral URL retain exact original bytes", async t => {
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(String(input), url);
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("accept-encoding"), "identity");
    return imageResponse(png);
  });
  assert.deepEqual(await downloadEvidence(attachment, limit), png);
});

test("accept a complete smaller image with independently verified length and matching raster type", async t => {
  t.mock.method(globalThis, "fetch", async () => imageResponse(png));
  assert.deepEqual(await downloadEvidence({ ...attachment, size: png.length + 30 }, limit), png);
});

test("retry a premature EOF or temporary network failure without counting failed attempt bytes", async t => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts === 1) return imageResponse(png.subarray(0, -1), png.length);
    if (attempts === 2) throw new Error("network failure");
    return imageResponse(png);
  });
  assert.deepEqual(await downloadEvidence(attachment, limit), png);
  assert.equal(attempts, 3);
});

test("reject shortened image if response length does not match or raster is incomplete", async t => {
  let attempts = 0;
  const shortened = png.subarray(0, -12);
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return imageResponse(shortened);
  });
  await assert.rejects(downloadEvidence(attachment, limit), /incomplete/);
  assert.equal(attempts, 3);
});

test("reject smaller body without independently verified content length", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(Uint8Array.from(png), { headers: { "content-type": "image/png" } }));
  await assert.rejects(downloadEvidence({ ...attachment, size: png.length + 10 }, limit), /incomplete/);
});

test("reject mismatched or non-image responses even if their length is verified", async t => {
  t.mock.method(globalThis, "fetch", async () => imageResponse(png, png.length, { "content-type": "text/html" }));
  await assert.rejects(downloadEvidence({ ...attachment, size: png.length + 1 }, limit), /incomplete/);
  await assert.rejects(downloadEvidence({ ...attachment, size: png.length + 1, name: "evidence.pdf", contentType: "application/pdf" }, limit), /incomplete/);
});

test("reject ranged responses and zero-byte evidence", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(Uint8Array.from(png), {
    status: 206, headers: { "content-range": "bytes 0-67/68", "content-length": String(png.length) },
  }));
  await assert.rejects(downloadEvidence(attachment, limit), /complete evidence/);
  await assert.rejects(downloadEvidence({ ...attachment, size: 0 }, limit), /empty/);
});

test("do not relax smaller-body check for content-encoded responses", async t => {
  t.mock.method(globalThis, "fetch", async () => imageResponse(png, png.length, { "content-encoding": "gzip" }));
  await assert.rejects(downloadEvidence({ ...attachment, size: png.length + 1 }, limit), /incomplete/);
});

test("reject untrusted URLs and metadata over the remaining evidence budget before fetching", async t => {
  const mocked = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  await assert.rejects(downloadEvidence({ ...attachment, url: "https://example.com/attachments/1/2/proof.png" }, limit), /Discord-uploaded/);
  await assert.rejects(downloadEvidence(attachment, png.length - 1), /10 MiB/);
  assert.equal(mocked.mock.callCount(), 0);
});

test("do not retry or accept larger-than-declared responses", async t => {
  const mocked = t.mock.method(globalThis, "fetch", async () => new Response(Uint8Array.from(png)));
  await assert.rejects(downloadEvidence({ ...attachment, size: png.length - 1 }, limit), /allowed size/);
  assert.equal(mocked.mock.callCount(), 1);
});
