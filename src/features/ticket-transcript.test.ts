import test from "node:test";
import assert from "node:assert/strict";
import { collectTranscript, splitTranscript, deliverTranscript, TRANSCRIPT_PART_BYTES } from "./ticket-transcript.js";

function message(id: number, cleanContent = `message ${id}`) {
  return { id: String(id), createdTimestamp: id * 1000, author: {tag: "user"}, cleanContent,
    attachments: new Map(id === 1 ? [["attachment", {url: "https://example.invalid/evidence.png"}]] : []) };
}

test("complete history beyond 1,000 messages, sorted oldest first with attachment URLs", async () => {
  const history = Array.from({length: 1250}, (_, i) => message(i + 1));
  const cursors: (string | undefined)[] = [];
  const body = await collectTranscript(async before => {
    cursors.push(before);
    // Return pages out of order to verify sorting rather than relying on collection order.
    return history.filter(m => before === undefined || Number(m.id) < Number(before)).slice(-100);
  });
  const lines = body.split("\n");
  assert.equal(lines.length, 1250);
  assert.match(lines[0]!, /message 1 https:\/\/example\.invalid\/evidence\.png$/);
  assert.match(lines.at(-1)!, /message 1250$/);
  assert.equal(cursors.length, 14);
  assert.ok(!body.includes("Transcript text capped"));
});

test("reject overlapping pages and failed fetches instead of returning a partial archive", async () => {
  await assert.rejects(collectTranscript(async () => [message(1)]), /pagination did not advance/);
  await assert.rejects(collectTranscript(async before => {
    if (before !== undefined) throw new Error("network failure");
    return [message(1)];
  }), /network failure/);
});

test("keep a short transcript as a single file without a cap notice", async () => {
  const body = await collectTranscript(async before => before === undefined ? [message(1)] : []);
  const files: string[] = [];
  const receipt = await deliverTranscript(123, body, async file => {
    files.push(file.name);
    assert.equal(file.data.toString("utf8"), body);
    assert.equal(file.total, 1);
    return {id: "a", channelId: "archive"};
  });
  assert.deepEqual(files, ["ticket-123.txt"]);
  assert.deepEqual(receipt, {messageId:"a",messageIds:["a"],destinationId:"archive"});
  assert.equal(splitTranscript("")[0]!.toString(), "No transcript content.");
});

test("oversized content splits into byte-safe, ordered parts without data loss", () => {
  const body = "first line\n" + "😀é漢字".repeat(110_000) + "\nlast line";
  const parts = splitTranscript(body);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= TRANSCRIPT_PART_BYTES));
  assert.equal(parts.map(part => part.toString("utf8")).join(""), body);
  assert.deepEqual(Buffer.concat(parts), Buffer.from(body));
  assert.equal(splitTranscript("abc\ndef\n", 5)[0]!.toString(), "abc\n");
  assert.equal(splitTranscript("😀😀😀", 5).map(part => part.toString()).join(""), "😀😀😀");
});

test("multipart receipt includes every message ID and uses ordered filenames", async () => {
  const names: string[] = [];
  const body = "one\ntwo\nthree\n";
  const receipt = await deliverTranscript(123, body, async file => {
    names.push(file.name);
    return {id: String(file.part), channelId: "archive"};
  }, 6);
  assert.deepEqual(names, ["ticket-123-part-01.txt","ticket-123-part-02.txt","ticket-123-part-03.txt"]);
  assert.deepEqual(receipt, {messageId:"1",messageIds:["1","2","3"],destinationId:"archive"});
});

test("failed delivery never returns a complete receipt or attempts subsequent parts", async () => {
  const attempted: number[] = [];
  await assert.rejects(deliverTranscript(123, "one\ntwo\nthree\n", async file => {
    attempted.push(file.part);
    if (file.part === 2) throw new Error("upload failed");
    return {id:"a",channelId:"archive"};
  }, 6), /upload failed/);
  assert.deepEqual(attempted, [1,2]);
});

test("refuse a changed destination before returning a receipt", async () => {
  await assert.rejects(deliverTranscript(123, "one\ntwo\n", async file => {
    return {id:String(file.part),channelId:String(file.part)};
  }, 4), /destination changed/);
});
