import test from "node:test";
import assert from "node:assert/strict";
import { channelNameKey, INACTIVITY_MS, isTicketChannel, matchPersonalKeywords, PING_SPACING_MS, PING_WINDOW_MS, recentPings, shouldSendCheckIn } from "./personal-alerts-core.js";

test("matches all requested aliases and staff names as whole case-insensitive words", () => {
  assert.deepEqual(matchPersonalKeywords("Sak, Sakhmet, MORg, Morghul, Morgul; admin administrator mod moderator."),
    ["sak","sakhmet","morg","morghul","morgul","admin","administrator","mod","moderator"]);
  assert.deepEqual(matchPersonalKeywords("ADMINS MODS moderators administrators ＭＯＤ mod"), ["admins","mods","moderators","administrators","mod"]);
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

test("normalises decorative general names and recognises private ticket metadata", () => {
  assert.equal(channelNameKey("🐯general"),"general");
  assert.notEqual(channelNameKey("staff • general"),"general");
  assert.equal(isTicketChannel("ticket-123-player"),true);
  assert.equal(isTicketChannel("closed-123-player"),true);
  assert.equal(isTicketChannel("renamed","FERAL ticket owner:12345 status:open privacy:owner-only"),true);
  assert.equal(isTicketChannel("🐯general"),false);
});

test("check-ins require four hours inactivity and never send while in voice", () => {
  const now=1_000_000_000;
  assert.equal(shouldSendCheckIn(now,now-INACTIVITY_MS+1,[],false),false);
  assert.equal(shouldSendCheckIn(now,now-INACTIVITY_MS,[],false),true);
  assert.equal(shouldSendCheckIn(now,now-INACTIVITY_MS,[],true),false);
  assert.equal(shouldSendCheckIn(now,now,[],false),false);
});

test("space check-ins at least six hours apart and enforce at most four in a rolling day", () => {
  const now=1_000_000_000;
  const inactive=now-2*PING_WINDOW_MS;
  assert.equal(shouldSendCheckIn(now,inactive,[now-PING_SPACING_MS+1],false),false);
  assert.equal(shouldSendCheckIn(now,inactive,[now-PING_SPACING_MS],false),true);
  assert.equal(shouldSendCheckIn(now,inactive,[now-23*60*60_000,now-20*60*60_000,now-14*60*60_000,now-7*60*60_000],false),false);
  assert.equal(shouldSendCheckIn(now,inactive,[now-PING_WINDOW_MS,now-3*PING_SPACING_MS,now-2*PING_SPACING_MS,now-PING_SPACING_MS],false),true);
  assert.deepEqual(recentPings([now+1,now-PING_WINDOW_MS,now-1,NaN,now-2],now),[now-2,now-1]);
});
