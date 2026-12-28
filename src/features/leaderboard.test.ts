import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeaderboard, leaderboardCommand } from "../commands/leaderboard.js";

const rows = [
  { id: "10", record: { level: 5, xp: 500 }, weekly: 500 },
  { id: "20", record: { level: 10, xp: 1100 }, weekly: 100 },
  { id: "30", record: { level: 10, xp: 1200 }, weekly: 50 },
];

test("leaderboard offers only Weekly XP and Highest Level", () => {
  const command = leaderboardCommand.data.toJSON();
  const option = command.options?.find(o => o.name === "type");
  assert.deepEqual(option && "choices" in option ? option.choices?.map(c => c.value) : undefined, ["weekly", "level"]);
});

test("Highest Level breaks ties by total XP and displays both", () => {
  const embed = buildLeaderboard(rows, "level", 3).toJSON();
  const lines = embed.description!.split("\n");
  assert.match(lines[0]!, /<@30>.*Level 10.*1,200 XP/);
  assert.match(lines[1]!, /<@20>.*Level 10.*1,100 XP/);
  assert.match(lines[2]!, /<@10>.*Level 5.*500 XP/);
  assert.equal(buildLeaderboard(rows, "xp", 3).toJSON().description, embed.description);
  assert.equal(buildLeaderboard(rows, "xp", 3).toJSON().title, "Level Leaderboard");
});

test("Weekly XP continues to rank recent activity separately and respect the limit", () => {
  const embed = buildLeaderboard(rows, "weekly", 2).toJSON();
  const lines = embed.description!.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /<@10>.*500 XP.*this week/);
  assert.match(lines[1]!, /<@20>.*100 XP.*this week/);
});
