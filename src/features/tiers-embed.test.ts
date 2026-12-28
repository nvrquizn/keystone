import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message } from "discord.js";
import { buildTiersEmbed, isTiersPin } from "../commands/tiers.js";

test("tier role mentions render only once in field bodies, even with stale stored names", () => {
  const embed = buildTiersEmbed([
    { level: 10, roleId: "333", name: "<@&222>", unlocks: "Video / Screenshare" },
    { level: 1, roleId: "111", name: "<@&111>", unlocks: "N/A" },
    { level: 5, roleId: "222", name: "Mouse", unlocks: "Voice Activity" },
  ], () => true).toJSON();
  assert.deepEqual(embed.fields?.map(f => f.name), ["Level 1", "Level 5", "Level 10"]);
  assert.deepEqual(embed.fields?.map(f => f.value), ["<@&111>\n**Unlocks:** N/A", "<@&222>\n**Unlocks:** Voice Activity", "<@&333>\n**Unlocks:** Video / Screenshare"]);
});

test("a deleted role does not expose an unresolved stored mention", () => {
  const embed = buildTiersEmbed([{ level: 1, roleId: "111", name: "<@&111>" }], () => false).toJSON();
  assert.equal(embed.fields?.[0]?.name, "Level 1");
  assert.match(embed.fields?.[0]?.value ?? "", /Tier role unavailable/);
  assert.doesNotMatch(JSON.stringify(embed), /<@&/);
});

test("refresh targets only a pinned, bot-authored single tier embed", () => {
  const make = (author: string, pinned: boolean, title: string) => ({ author: { id: author }, pinned, embeds: [{ title }] }) as unknown as Message;
  assert.equal(isTiersPin(make("bot", true, "FERAL Leveling Tiers"), "bot"), true);
  assert.equal(isTiersPin(make("human", true, "FERAL Leveling Tiers"), "bot"), false);
  assert.equal(isTiersPin(make("bot", false, "FERAL Leveling Tiers"), "bot"), false);
  assert.equal(isTiersPin(make("bot", true, "Other embed"), "bot"), false);
});
