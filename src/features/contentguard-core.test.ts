import test from "node:test";
import assert from "node:assert/strict";
import { countMedia, isExempt, MediaWindow } from "./contentguard-core.js";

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
