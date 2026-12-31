import test from "node:test";
import assert from "node:assert/strict";
import { isTicketChannel, matchPersonalKeywords, personalAlertRecipients } from "./personal-alerts-core.js";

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

test("T6 aliases and mentions are isolated from the original profile", () => {
  const primary = "123456789012345678";
  const t6 = "987654321098765432";
  const content = `T6, t6BTW, T6WasHere, t6_btw, t6_was_here, T6's, Sak mod <@${primary}> <@!${t6}>`;
  assert.deepEqual(matchPersonalKeywords(content, t6, "t6"), ["t6","t6btw","t6washere","t6_btw","t6_was_here","@mention"]);
  assert.deepEqual(matchPersonalKeywords(content, primary), ["sak","mod","@mention"]);
  assert.deepEqual(matchPersonalKeywords("xt6 6t6 t60 t6btw123 t6washere2 staff admin", t6, "t6"), []);
  assert.deepEqual(matchPersonalKeywords(`<@${primary}>`, t6, "t6"), []);
});

test("recipient configuration enables independent opt-in queues without duplicates", () => {
  const primary = "123456789012345678";
  const t6 = "987654321098765432";
  assert.deepEqual(personalAlertRecipients({KEYSTONE_PERSONAL_ALERT_USER_ID: primary, KEYSTONE_PERSONAL_ALERT_T6_USER_ID: t6}), [
    {userId:primary, profile:"primary"}, {userId:t6, profile:"t6"},
  ]);
  assert.deepEqual(personalAlertRecipients({KEYSTONE_PERSONAL_ALERT_T6_USER_ID: t6}), [{userId:t6,profile:"t6"}]);
  assert.deepEqual(personalAlertRecipients({KEYSTONE_PERSONAL_ALERT_USER_ID: primary, KEYSTONE_PERSONAL_ALERT_T6_USER_ID: primary}), [{userId:primary,profile:"primary"}]);
  assert.deepEqual(personalAlertRecipients({KEYSTONE_PERSONAL_ALERT_USER_ID:"invalid",KEYSTONE_PERSONAL_ALERT_T6_USER_ID:""}), []);
});
