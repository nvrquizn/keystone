import test from "node:test";
import assert from "node:assert/strict";
import { exactDeletionActor, MessageDeletionTracker, type DeletionAuditEntry } from "./deletion-attribution-core.js";

const now = 100_000;
const entry = (overrides: Partial<DeletionAuditEntry> = {}): DeletionAuditEntry => ({
  id: "audit1", targetId: "author", executorId: "mod", actor: "Moderator (mod)", createdAt: now, channelId: "channel", count: 1, ...overrides,
});

test("exact entity attribution uses target and time, including original owner as actor", () => {
  assert.equal(exactDeletionActor([entry({ targetId: "thread", executorId: "owner", actor: "Owner" })], "thread", now), "Owner");
  assert.equal(exactDeletionActor([entry()], "thread", now), null);
  assert.equal(exactDeletionActor([entry({ createdAt: 0 })], "author", now), null);
  assert.equal(exactDeletionActor([entry({ executorId: null })], "author", now), null);
});
test("single delete matches author and channel, consumes a count only once", () => {
  const tracker = new MessageDeletionTracker();
  const snapshots = [entry()];
  tracker.observe(snapshots, now + 1000);
  assert.deepEqual(tracker.single(snapshots, "other", "author", now), { status: "none" });
  assert.deepEqual(tracker.single(snapshots, "channel", undefined, now), { status: "unknown" });
  assert.deepEqual(tracker.single(snapshots, "channel", "author", now), { status: "matched", actor: "Moderator (mod)" });
  tracker.observe(snapshots, now + 1500);
  assert.deepEqual(tracker.single(snapshots, "channel", "author", now), { status: "unknown" });
});
test("new count on recent existing aggregate is usable, old baseline is not", () => {
  const tracker = new MessageDeletionTracker();
  const older = [entry({ createdAt: now - 50_000, count: 4 })];
  tracker.observe(older, now - 1000);
  assert.deepEqual(tracker.single(older, "channel", "author", now), { status: "unknown" });
  const more = [entry({ createdAt: now - 50_000, count: 5 })];
  tracker.observe(more, now + 1000);
  assert.deepEqual(tracker.single(more, "channel", "author", now), { status: "matched", actor: "Moderator (mod)" });
  const later = [entry({ createdAt: now - 50_000, count: 6 })];
  tracker.observe(later, now + 50_000);
  assert.deepEqual(tracker.single(later, "channel", "author", now + 50_000), { status: "unknown" });
});
test("multiple candidate actors remain ambiguous; absent audit evidence is not a confirmed actor", () => {
  const tracker = new MessageDeletionTracker();
  const snapshots = [entry(), entry({ id: "audit2", executorId: "other", actor: "Other" })];
  tracker.observe(snapshots, now + 1000);
  assert.deepEqual(tracker.single(snapshots, "channel", "author", now), { status: "ambiguous" });
  assert.deepEqual(tracker.single([], "channel", "author", now), { status: "none" });
});
test("bulk audit targets channel, requires matching count and is consumed once", () => {
  const tracker = new MessageDeletionTracker();
  const snapshots = [entry({ targetId: "channel", channelId: undefined, count: 5 })];
  tracker.observe(snapshots, now + 1000);
  assert.deepEqual(tracker.bulk(snapshots, "channel", 4, now), { status: "unknown" });
  assert.deepEqual(tracker.bulk(snapshots, "channel", 5, now), { status: "matched", actor: "Moderator (mod)" });
  assert.deepEqual(tracker.bulk(snapshots, "channel", 5, now), { status: "unknown" });
});
