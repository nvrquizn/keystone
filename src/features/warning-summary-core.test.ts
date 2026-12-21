import test from "node:test";
import assert from "node:assert/strict";
import { activeWarnings, summarizeWarnings, warningReport } from "./warning-summary-core.js";
import type { ModNote } from "../storage/schema.js";

const now = Date.parse("2026-12-21T12:00:00Z");
const warning = (id: string, userId: string, text = "Reason\nExpires: Never", createdAt = now): ModNote =>
  ({ id, userId, text, createdAt, moderatorId: "mod", kind: "warning" });

test("server summary excludes expired, revoked and invalid warnings and scopes revocations to the user", () => {
  const records = [
    warning("same", "a"), warning("same", "b"),
    { ...warning("revoke", "a", "Revoked warning same. Reason: Error"), kind: "note" as const },
    warning("expired", "b", "Reason\nExpires: 2026-12-21T12:00:00Z"),
    warning("future", "b", "Other reason\nExpires: 2026-12-22T12:00:00Z"),
    warning("invalid", "b", "Reason\nExpires: invalid"),
    warning("legacy", "c", "Old warning"),
    warning("a1", "d"), warning("a2", "d"), warning("a3", "d"),
    { ...warning("note", "c"), kind: "note" as const },
  ];
  const summary = summarizeWarnings(records, now);
  assert.equal(summary.total, 6);
  assert.equal(summary.users.length, 3);
  assert.deepEqual([summary.one, summary.two, summary.threePlus], [1, 1, 1]);
  assert.deepEqual([summary.permanent, summary.expiring], [5, 1]);
  assert.deepEqual(summary.users.map(u => u.userId), ["d", "b", "c"]);
  assert.equal(summary.users[1]?.warnings.length, activeWarnings(records.filter(n => n.userId === "b"), now).length);
  const report = warningReport(summary, id => id, now);
  assert.match(report, /Warning ID: future/);
  assert.match(report, /Other reason/);
  assert.match(report, /Issued by: mod \(mod\)/);
  assert.doesNotMatch(report, /Warning ID: expired|Warning ID: invalid|Revoked warning/);
});
test("empty set produces a zero-count report", () => {
  const summary = summarizeWarnings([], now);
  assert.equal(summary.total, 0);
  assert.equal(summary.users.length, 0);
  assert.match(warningReport(summary, id => id, now), /Active warnings: 0/);
});
