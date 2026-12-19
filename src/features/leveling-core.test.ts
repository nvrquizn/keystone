import assert from "node:assert/strict";
import test from "node:test";
import { activityXp } from "./leveling-core.js";

const boostingSince = Date.UTC(2026, 0, 1);

test("regular members and unknown boost status retain base activity XP", () => {
  for (const base of [2, 8, 9, 10, 15]) {
    assert.equal(activityXp(base, null), base);
    assert.equal(activityXp(base, undefined), base);
  }
});

test("active boosters receive 1.5x reaction, voice, and message XP", () => {
  assert.equal(activityXp(2, boostingSince), 3);
  assert.equal(activityXp(10, boostingSince), 15);
  assert.equal(activityXp(8, boostingSince), 12);
  assert.equal(activityXp(9, boostingSince), 14);
  assert.equal(activityXp(15, boostingSince), 23);
});

test("boosted activity still respects the existing message XP budget", () => {
  assert.equal(activityXp(15, boostingSince, 45), 23);
  assert.equal(activityXp(15, boostingSince, 22), 22);
  assert.equal(activityXp(10, boostingSince, 4), 4);
  assert.equal(activityXp(10, boostingSince, 0), 0);
  assert.equal(activityXp(10, null, 4), 4);
});

test("losing booster status restores the normal rate; zero XP stays zero", () => {
  assert.equal(activityXp(10, boostingSince), 15);
  assert.equal(activityXp(10, null), 10);
  assert.equal(activityXp(0, boostingSince), 0);
});
