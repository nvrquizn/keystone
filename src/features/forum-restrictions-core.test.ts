import assert from "node:assert/strict";
import test from "node:test";
import { formatForumRestrictionDuration, parseForumRestrictionDuration } from "./forum-restrictions-core.js";

test("accepts minute, hour, and day durations", () => {
  assert.equal(parseForumRestrictionDuration("30m"), 30 * 60_000);
  assert.equal(parseForumRestrictionDuration("3h"), 3 * 3_600_000);
  assert.equal(parseForumRestrictionDuration("7d"), 7 * 86_400_000);
  assert.equal(parseForumRestrictionDuration("28D"), 28 * 86_400_000);
});
test("rejects invalid, zero, negative or overly long durations", () => {
  for (const value of ["", "0h", "-1h", "1.5d", "12", "29d", "2000h", "1w", "  3 hours  "]) {
    assert.equal(parseForumRestrictionDuration(value), null, value);
  }
});
test("formats durations clearly", () => {
  assert.equal(formatForumRestrictionDuration(60_000), "1 minute(s)");
  assert.equal(formatForumRestrictionDuration(3_600_000), "1 hour(s)");
  assert.equal(formatForumRestrictionDuration(2 * 86_400_000), "2 day(s)");
});
