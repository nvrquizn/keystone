import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Events, type Client } from "discord.js";
import { contentGuardCommand, registerContentGuard } from "../commands/contentguard.js";

test("contentguard combines different users' content, excludes text and staff, and preserves separate media rules", async (t) => {
  const oldDir = process.env.DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "contentguard-test-"));
  process.env.DATA_DIR = dir;
  try {
    const guildId = "test-guild";
    const replies: {content:string}[] = [];
    const command = async (sub: string, media = "all", count = 3, channel = "general", rule = "rate-all", seconds = 30) =>
      contentGuardCommand.execute({
        inCachedGuild: () => true, memberPermissions: {has: () => true}, guildId,
        options: {
          getSubcommand: () => sub, getChannel: () => ({id:channel}),
          getString: (key:string) => key === "rule" ? rule : media,
          getInteger: (key:string) => key === "count" ? count : seconds,
          getRole: () => ({id:"exempt"}), getBoolean: () => true,
        },
        reply: async (reply: {content:string}) => { replies.push(reply); },
      } as unknown as Parameters<typeof contentGuardCommand.execute>[0]);

    const schema = contentGuardCommand.data.toJSON();
    const set = schema.options?.find(o => o.name === "rate-set");
    assert.ok(set && "options" in set && set.options?.some(o => o.name === "media" && "choices" in o && o.choices?.some(c => c.value === "all")));

    await command("rate-set");
    await command("rate-set", "gif", 1);
    await command("exempt-role");
    await command("status");
    assert.match(replies.at(-1)!.content, /all \(combined content\) — 3\/30s/);
    const saved = JSON.parse(readFileSync(join(dir, "contentguard.json"), "utf8"));
    assert.deepEqual(saved.guilds[guildId].rates.general, {all:{count:3,seconds:30},gif:{count:1,seconds:30}});

    const client = new EventEmitter();
    registerContentGuard(client as unknown as Client);
    const create = client.listeners(Events.MessageCreate)[0]!;
    const update = client.listeners(Events.MessageUpdate)[0]!;
    const removed: string[] = [];
    const notices: string[] = [];
    function message(id:string, content = "", options: {channel?:string; attachment?: {name:string; contentType:string}; attachmentCount?: number; sticker?:boolean; roles?:string[]; moderator?:boolean; embeds?:unknown[]} = {}) {
      const channelId = options.channel ?? "general";
      return {
        id, guildId, channelId, content, partial:false, inGuild:()=>true,
        author:{id:"user-"+id,bot:false}, webhookId:null,
        member:{permissions:{has:()=>!!options.moderator},roles:{cache:new Map((options.roles ?? []).map(r=>[r,{}]))}},
        attachments:new Map(options.attachment ? Array.from({length: options.attachmentCount ?? 1}, (_, i) => ["file-"+id+"-"+i,{...options.attachment!,url:""}] as const) : []),
        stickers:new Map(options.sticker ? [["sticker",{}]] : []),
        embeds:options.embeds ?? [], poll:null, messageSnapshots:new Map(),
        channel:{type:ChannelType.GuildText,send:async ({content}: {content:string})=>{notices.push(content);return {delete:async()=>{}};}},
        delete:async()=>{removed.push(id);},
      };
    }
    const gif = message("gif", "https://tenor.com/view/cat");
    await create(gif);
    await update(gif, {...gif, embeds:[{data:{type:"gifv"},url:"https://tenor.com/view/cat"}]});
    await create(message("extra-gif", "https://tenor.com/view/dog")); // individual rate rejects, does not spend aggregate capacity
    await create(message("pic", "", {attachment:{name:"x.png",contentType:"image/png"}}));
    await create(message("vid", "", {attachment:{name:"x.mp4",contentType:"video/mp4"}}));
    await create(message("sticker", "", {sticker:true}));
    await create(message("text", "hello 🐯 <:cat:123456789012345678>"));
    await create(message("other", "", {channel:"other",sticker:true}));
    await create(message("staff", "", {sticker:true,moderator:true}));
    await create(message("exempt", "", {sticker:true,roles:["exempt"]}));
    await update(message("edit", "hello"), message("edit", "https://example.com"));
    assert.deepEqual(removed, ["extra-gif","sticker","edit"]);
    assert.match(notices[0]!, /gif limit/);
    assert.match(notices[1]!, /combined content limit/);
    await command("rate-remove");
    await create(message("after-remove", "", {sticker:true}));
    await create(message("gif-still-limited", "https://tenor.com/view/dog"));
    assert.deepEqual(removed, ["extra-gif","sticker","edit","gif-still-limited"]);

    // Regression: a four-image upload in a single message cannot exceed an
    // empty aggregate 3-sends/45-second window by itself.
    const base = Date.now();
    let now = base;
    t.mock.method(Date, "now", () => now);
    const channel = "regression";
    await command("rate-set", "all", 3, channel, "rate-all", 45);
    const batch = (id:string) => message(id, "", {channel, attachment:{name:"x.png",contentType:"image/png"},attachmentCount:4});
    await create(message("video-first", "", {channel,attachment:{name:"x.mp4",contentType:"video/mp4"}}));
    now = base + 180_000;
    await create(batch("images-after-three-mins"));
    now = base + 360_000;
    await create(batch("images-after-six-mins"));
    await create(batch("images-second-message"));
    await create(batch("images-third-message"));
    await create(batch("images-fourth-message"));
    await create(message("text-after-cap", "hi 🐯", {channel}));
    assert.equal(removed.at(-1), "images-fourth-message");
    assert.match(notices.at(-1)!, /3 content messages per 45s/);
    now = base + 404_999;
    await create(batch("images-still-limited"));
    assert.equal(removed.at(-1), "images-still-limited");
    now = base + 405_000;
    await create(batch("images-after-expiry"));
    assert.deepEqual(removed, ["extra-gif","sticker","edit","gif-still-limited","images-fourth-message","images-still-limited"]);

    // Specific-media rules still count each individual upload, with an
    // accurate notice for messages that are too large even in an empty window.
    await command("rate-set", "image", 3, channel, "rate-all", 45);
    await create(batch("too-many-images"));
    assert.equal(removed.at(-1), "too-many-images");
    assert.match(notices.at(-1)!, /your message adds 4 image items/);
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir;
    rmSync(dir, {recursive:true,force:true});
  }
});
