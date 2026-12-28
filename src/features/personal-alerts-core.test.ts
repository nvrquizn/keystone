import test from "node:test";
import assert from "node:assert/strict";
import { isTicketChannel, matchPersonalKeywords } from "./personal-alerts-core.js";

test("matches all requested aliases and staff names as whole case-insensitive words", () => {
  assert.deepEqual(matchPersonalKeywords("Sak, Sakhmet, MORg, Morghul, Morgul; admin administrator mod moderator."),
    ["sak","sakhmet","morg","morghul","morgul","admin","administrator","mod","moderator"]);
  assert.deepEqual(matchPersonalKeywords("ADMINS MODS moderators administrators ＭＯＤ mod"), ["admins","mods","moderators","administrators","mod"]);
});

test("matches staff references, plurals, and staff phrases without matching unrelated substrings", () => {
  assert.deepEqual(matchPersonalKeywords("STAFF, staffs, Staffer, staffers, staff member, staff team, staff's decision, ＳＴＡＦＦ"),
    ["staff","staffs","staffer","staffers"]);
  assert.deepEqual(matchPersonalKeywords("staffroom understaffed staffing stafford staffers123"), []);
  assert.deepEqual(matchPersonalKeywords("staff and MODS and staff"), ["staff","mods"]);
});

test("matches one-edit and transposed distinctive names, without broad short-word fuzzy matches", () => {
  assert.deepEqual(matchPersonalKeywords("Sakmet sakhmte Morghull morguhl morgull"), ["sakmet","sakhmte","morghull","morguhl","morgull"]);
  assert.deepEqual(matchPersonalKeywords("modern model modification modded sakura morgue more adminship modeler asking"), []);
});

test("deduplicates keyword matches within a message and recognises actual mentions", () => {
  const id="123456789012345678";
  assert.deepEqual(matchPersonalKeywords(`MOD mod <@${id}> <@!${id}> <@999999999999999999>`,id), ["mod","@mention"]);
  assert.deepEqual(matchPersonalKeywords(`<@999999999999999999>`,id), []);
});

test("recognises private ticket metadata without excluding general chat", () => {
  assert.equal(isTicketChannel("ticket-123-player"),true);
  assert.equal(isTicketChannel("closed-123-player"),true);
  assert.equal(isTicketChannel("renamed","FERAL ticket owner:12345 status:open privacy:owner-only"),true);
  assert.equal(isTicketChannel("🐯general"),false);
});
