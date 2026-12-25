import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ChannelType, Collection, Events, type Client } from "discord.js";
import { isModeratorRoleName, isTicketPanelName, StaffHelpTracker, staffHelpNotice, registerStaffHelpNotices, STAFF_HELP_WINDOW_MS, STAFF_HELP_MEMBER_COOLDOWN_MS, STAFF_HELP_CHANNEL_COOLDOWN_MS } from "./staff-help-notices.js";

test("matches decorated moderator and trial moderator role names, not unrelated roles", () => {
  for (const name of ["✧ Moderator", "⟡ Trial Moderator", "MOD", "Trial Mod", "𝐌𝐨𝐝𝐞𝐫𝐚𝐭𝐨𝐫"]) assert.equal(isModeratorRoleName(name), true);
  for (const name of ["Administrator", "Tester", "Moderator Fan", "Mod Applications", "@everyone"]) assert.equal(isModeratorRoleName(name), false);
  assert.equal(isTicketPanelName("open-a-ticket"), true);
  assert.equal(isTicketPanelName("🎫│open-a-ticket"), true);
  assert.equal(isTicketPanelName("ticket-guidelines"), false);
});

test("three distinct pings, across channels, trigger once within a rolling five minutes", () => {
  const t = new StaffHelpTracker();
  assert.equal(t.record("g", "u", "c", "1", 0), false);
  assert.equal(t.record("g", "u", "c", "1", 1), false);
  assert.equal(t.record("g", "u", "d", "2", 60_000), false);
  assert.equal(t.record("g", "u", "c", "3", STAFF_HELP_WINDOW_MS), true);
  assert.equal(t.record("g", "u", "d", "4", STAFF_HELP_WINDOW_MS + 1), false);
  const later = STAFF_HELP_WINDOW_MS + STAFF_HELP_MEMBER_COOLDOWN_MS;
  assert.equal(t.record("g", "u", "c", "5", later), false);
  assert.equal(t.record("g", "u", "c", "6", later + 1), false);
  assert.equal(t.record("g", "u", "c", "7", later + 2), true);
});

test("old pings expire, and members and guilds have independent counts", () => {
  const t = new StaffHelpTracker();
  assert.equal(t.record("g", "u", "c", "1", 0), false);
  assert.equal(t.record("g", "other", "c", "2", 1), false);
  assert.equal(t.record("other", "u", "c", "3", 2), false);
  t.prune(STAFF_HELP_WINDOW_MS + 1);
  assert.equal(t.record("g", "u", "c", "4", STAFF_HELP_WINDOW_MS + 1), false);
  assert.equal(t.record("g", "u", "c", "5", STAFF_HELP_WINDOW_MS + 2), false);
  assert.equal(t.record("g", "u", "c", "6", STAFF_HELP_WINDOW_MS + 3), true);
});

test("channel cooldown prevents multiple members from turning help notices into spam", () => {
  const t = new StaffHelpTracker();
  for (const [u, id] of [["a","1"],["a","2"],["b","3"],["b","4"]] as const)
    assert.equal(t.record("g", u, "c", id, 0), false);
  assert.equal(t.record("g", "a", "c", "5", 1), true);
  assert.equal(t.record("g", "b", "c", "6", 2), false);
  assert.equal(t.record("g", "b", "c", "7", STAFF_HELP_CHANNEL_COOLDOWN_MS + 1), true);
});

test("notice links the accessible ticket panel and offers /report", () => {
  assert.match(staffHelpNotice("123"), /<#123>/);
  assert.match(staffHelpNotice(), /#open-a-ticket/);
  assert.match(staffHelpNotice(), /\/report/);
});

test("message handler ignores bots, ordinary text, tickets and staff; replies without pinging", async () => {
  const client = new EventEmitter();
  registerStaffHelpNotices(client as unknown as Client, "g");
  const sent: any[] = [];
  const roles = new Collection<string, {id: string; name: string}>([["m", {id:"m",name:"✧ Moderator"}],["t",{id:"t",name:"✧ Trial Moderator"}]]);
  const panel = {id:"panel", name:"open-a-ticket", type:ChannelType.GuildText, permissionsFor:()=>({has:()=>true})};
  const guild = {channels:{cache:new Collection([["panel",panel]])}};
  const source = {name:"general",type:ChannelType.GuildText,isThread:()=>false};
  const base = {inGuild:()=>true, guildId:"g",guild, author:{id:"u",bot:false},webhookId:null,
    member:{permissions:{has:()=>false}, roles:{cache:new Collection()}}, channelId:"c",channel:source,
    mentions:{roles},reply:async (reply:unknown)=>{sent.push(reply);}};
  const handle = client.listeners(Events.MessageCreate)[0]!;
  await handle({...base,id:"bot",author:{id:"u",bot:true}});
  await handle({...base,id:"hook",webhookId:"hook"});
  await handle({...base,id:"ordinary",mentions:{roles:new Collection()}});
  await handle({...base,id:"ticket",channel:{...source,name:"ticket-1-user"}});
  await handle({...base,id:"staff",member:{...base.member,roles:{cache:roles}}});
  await handle({...base,id:"wrong-guild",guildId:"other"});
  await handle({...base,id:"1"});
  await handle({...base,id:"2"});
  assert.equal(sent.length,0);
  await handle({...base,id:"3"});
  await handle({...base,id:"4"});
  assert.equal(sent.length,1);
  assert.equal(sent[0].content,staffHelpNotice("panel"));
  assert.deepEqual(sent[0].allowedMentions,{parse:[],repliedUser:false});
});
