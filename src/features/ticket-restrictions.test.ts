import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Client } from "discord.js";

test("persistent ticket restrictions expire, isolate members/guilds, reject duplicates and allow early lift", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keystone-ticketrestrict-"));
  Object.assign(process.env, { DISCORD_TOKEN:"test", CLIENT_ID:"test", GUILD_ID:"test", DATA_DIR:dir });
  const {addTicketRestriction, getTicketRestriction, listTicketRestrictions, liftTicketRestriction, assertCanOpenTicket} = await import("./ticket-restrictions.js");
  const {registerTicketInteractions, TICKET_OPEN_ID, TICKET_CATEGORY_ID} = await import("./tickets.js");
  try {
    const now = Date.now();
    const r = await addTicketRestriction("test","user","staff",60_000,"Repeated unnecessary tickets",now);
    assert.equal(r.expiresAt, now+60_000);
    assert.deepEqual(await getTicketRestriction("test","user",now+59_999),r);
    assert.equal(await getTicketRestriction("test","user",now+60_000),undefined);
    assert.equal(await getTicketRestriction("other","user",now),undefined);
    assert.equal(await getTicketRestriction("test","other",now),undefined);
    assert.deepEqual(await listTicketRestrictions("test",now),[r]);
    assert.deepEqual(await listTicketRestrictions("test",now+60_000),[]);
    await assert.rejects(addTicketRestriction("test","user","staff",60_000,"Duplicate",now),/already has an active/);
    await assert.rejects(addTicketRestriction("test","other","staff",59_999,"Too short",now),/duration/);
    await assert.rejects(addTicketRestriction("test","other","staff",29*86400_000,"Too long",now),/duration/);
    await assert.rejects(addTicketRestriction("test","other","staff",60_000," ",now),/reason/);
    const stored = JSON.parse(await fs.readFile(path.join(dir,"ticket-restrictions.json"),"utf8"));
    assert.deepEqual(stored.guilds.test.user,r);
    await assert.rejects(assertCanOpenTicket("test","user"),/temporarily restricted/);
    const client = new EventEmitter() as unknown as Client;
    registerTicketInteractions(client);
    const listener = client.listeners("interactionCreate")[0] as (interaction: unknown)=>Promise<void>;
    let channelCreation = 0;
    const run = async (customId: string, select = false, user="user") => {
      const replies: {content:string; components:unknown[]}[] = [];
      await listener({
        inCachedGuild:()=>true, isButton:()=>!select,isStringSelectMenu:()=>select,customId,
        guildId:"test",guild:{id:"test",channels:{create:()=>{channelCreation++;throw new Error("Nova");}}},user:{id:user},member:{id:user},values:["server"],
        deferReply:async()=>{},deferUpdate:async()=>{},editReply:async (p:typeof replies[number])=>{replies.push(p);},
      });
      return replies[0]!;
    };
    // The picker and both old/stale creation controls must be blocked.
    for (const response of [await run(TICKET_OPEN_ID),await run(TICKET_CATEGORY_ID,true),await run("feral:ticket:distinct:server:user")]) {
      assert.match(response.content,/temporarily restricted/);
      assert.deepEqual(response.components,[]);
    }
    assert.equal(channelCreation,0);
    assert.match((await run(TICKET_OPEN_ID,false,"other")).content,/What is your ticket about/);
    assert.deepEqual(await liftTicketRestriction("test","user"), r);
    await assertCanOpenTicket("test","user");
    assert.match((await run(TICKET_OPEN_ID)).content,/What is your ticket about/);
    assert.equal(await liftTicketRestriction("test","user"),undefined);
    // A new restriction after the previous expiry is permitted.
    await addTicketRestriction("test","user","staff",60_000,"First",now-120_000);
    await addTicketRestriction("test","user","staff",60_000,"New",now);
    assert.equal((await getTicketRestriction("test","user",now))?.reason,"New");
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
});
