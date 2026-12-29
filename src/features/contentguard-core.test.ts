import test from "node:test";
import assert from "node:assert/strict";
import { countMedia, contentItems, newContentItemCount, isExempt, MediaWindow } from "./contentguard-core.js";

test("channel-wide rate allows ten, rejects eleven, rejected attempts do not extend window",()=>{
  const w=new MediaWindow(), rate={count:10,seconds:30};
  for(let i=0;i<10;i++){assert.ok(w.check("guild:general:gif",1,rate,i*1000));w.add("guild:general:gif",1,i*1000);}
  assert.equal(w.check("guild:general:gif",1,rate,29_999),false);
  assert.ok(w.check("guild:other:gif",1,rate,29_999));
  assert.ok(w.check("guild:general:gif",1,rate,30_000));
  w.add("guild:general:gif",1,30_000);
  assert.equal(w.check("guild:general:gif",1,rate,30_000),false);
  assert.ok(w.check("guild:general:gif",2,rate,32_000));
  w.clearExpired(400_000);
  assert.ok(w.check("guild:general:gif",10,rate,400_000));
});
test("rule-specific channel, parent and role exemptions do not bleed into other filters",()=>{
  const exceptions={heading:{channels:["announcements"],roles:["developer"]}};
  assert.ok(isExempt(exceptions,"heading","announcements","",[]));
  assert.ok(isExempt(exceptions,"heading","thread","announcements",[]));
  assert.ok(isExempt(exceptions,"heading","general","",["developer"]));
  assert.equal(isExempt(exceptions,"gif-role","announcements","",["developer"]),false);
  assert.equal(isExempt(exceptions,"heading","general","",["member"]),false);
});
test("media counts distinguish GIFs, attachments, stickers, images and videos without duplicating link embeds",()=>{
  const media=countMedia("https://tenor.com/view/cat https://giphy.com/gifs/dog",[
    {name:"a.gif",url:"",contentType:"image/gif"},
    {name:"b.webp",url:"",contentType:null},
    {name:"c.mp4",url:"",contentType:"video/mp4"},
    {name:"d.txt",url:"",contentType:"text/plain"},
  ],2,2);
  assert.deepEqual(media,{gif:3,sticker:2,image:1,video:1,attachment:4});
});

test("combined content counts uploads, links, stickers, polls and forwards once, not their previews", () => {
  const items = contentItems("Look at https://tenor.com/view/cat and <https://example.com/video>!", ["gif-file", "image-file", "video-file", "other-file"], ["sticker"], ["https://tenor.com/view/cat", "https://example.com/video", "image-file"], true, ["forward"]);
  assert.equal(items.length, 9);
  assert.deepEqual(contentItems("hello 🐯 <:tiger:123456789012345678> <a:wave:123456789012345678>", [], []), []);
  assert.equal(contentItems("https://example.com/image", [], [], ["https://example.com/image"]).length, 1);
  assert.equal(contentItems("", ["file"], [], ["file"]).length, 1);
  assert.equal(contentItems("", [], [], ["embed-only"]).length, 1);
  assert.equal(contentItems("www.example.com", [], []).length, 1);
});

test("combined count on edits charges replacement and duplicate items, not unchanged previews or text edits", () => {
  const before = contentItems("https://example.com/a", ["file1"], ["sticker"]);
  assert.equal(newContentItemCount(contentItems("hello https://example.com/a!", ["file1"], ["sticker"], ["preview"]), before), 0);
  assert.equal(newContentItemCount(contentItems("https://example.com/b", ["file2"], ["sticker"]), before), 2);
  assert.equal(newContentItemCount(contentItems("https://example.com/a https://example.com/a", ["file1"], ["sticker"]), before), 1);
  assert.equal(newContentItemCount([], before), 0);
});

test("aggregate window shares capacity across media types but not channels or guilds", () => {
  const w = new MediaWindow(), rate = {count:3, seconds:30};
  const key = "guild:general:all";
  const messages = [
    contentItems("https://tenor.com/view/cat", [], []),
    contentItems("", ["image"], []),
    contentItems("", ["video"], []),
  ];
  for (const items of messages) {
    assert.ok(w.check(key, items.length, rate, 0));
    w.add(key, items.length, 0);
  }
  assert.equal(w.check(key, contentItems("", [], ["sticker"]).length, rate, 1), false);
  assert.ok(w.check(key, contentItems("hello 🐯", [], []).length, rate, 1));
  assert.ok(w.check("guild:other:all", 1, rate, 1));
  assert.ok(w.check("other-guild:general:all", 1, rate, 1));
  assert.ok(w.check(key, 1, rate, 30_000));
  assert.ok(isExempt({"rate-all":{channels:[],roles:["staff"]}}, "rate-all", "general", "", ["staff"]));
  assert.equal(isExempt({"rate-all":{channels:[],roles:["staff"]}}, "rate-gif", "general", "", ["staff"]), false);
});
