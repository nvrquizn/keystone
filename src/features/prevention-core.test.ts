import test from "node:test";
import assert from "node:assert/strict";
import {activeAt,detectContext,messageLinkValid,normalizeText,suggestedSlowmode} from "./prevention-core.js";
test("thresholds strictly crossed, no unnecessary slowmode",()=>{
 for(const [count,expected] of [[0,0],[30,0],[31,5],[60,5],[61,10],[101,15],[151,30]]) assert.equal(suggestedSlowmode(count!),expected);
 assert.equal(suggestedSlowmode(10,[5,10,15,20]),5);
});
test("directed hostility and current conversational age context flag for review",()=>{
 assert.deepEqual(detectContext("go fuck yourself",[],"1"),["hostility"]);
 assert.ok(detectContext("keep it our lil secret",[{authorId:"2",content:"I don't want to go to jail",at:1}],"1").includes("age-related"));
 assert.deepEqual(detectContext("I'm gay and I play FERAL",[],"1"),[]);
 assert.deepEqual(detectContext("please report this issue",[],"1"),[]);
 assert.equal(normalizeText("ＦＵＣＫ\u200b OFF"),"fuck off");
});
test("monitoring window and same-guild message links",()=>{
 assert.equal(activeAt(1,20,1),true);assert.equal(activeAt(1,20,20),false);
 const gid="123456789012345678",cid="234567890123456789",mid="345678901234567890";
 assert.equal(messageLinkValid(`https://discord.com/channels/${gid}/${cid}/${mid}`,gid),true);
 assert.equal(messageLinkValid(`https://example.com/channels/${gid}/${cid}/${mid}`,gid),false);
 assert.equal(messageLinkValid(`https://discord.com/channels/${cid}/${cid}/${mid}`,gid),false);
});

import { DEFAULT_GUILD_SETTINGS } from "../storage/schema.js";
import { isPublicViewerRole, isApprovedViewerRole } from "./prevention.js";
test("destination approval is channel-scoped, honours designated ticket staff and excludes public role chains",()=>{
 const settings=structuredClone(DEFAULT_GUILD_SETTINGS);
 settings.prevention.viewerRoles.a=["staff","public","mapped-public","mapped-staff"];
 settings.tickets.staffRoleIds=["ticket-staff","public"];
 settings.selfRoles=["public"];
 settings.leveling.tiers=[{roleId:"tier",level:10,name:"Tier"}];
 settings.roleMappings=[{triggerRoleId:"public",targetRoleId:"mid",removeWithTrigger:true},{triggerRoleId:"mid",targetRoleId:"mapped-public",removeWithTrigger:true},{triggerRoleId:"staff",targetRoleId:"mapped-staff",removeWithTrigger:true}];
 assert.equal(isApprovedViewerRole(settings,"a","staff","guild"),true);
 assert.equal(isApprovedViewerRole(settings,"b","staff","guild"),false);
 assert.equal(isApprovedViewerRole(settings,"b","ticket-staff","guild"),true);
 assert.equal(isApprovedViewerRole(settings,"a","public","guild"),false);
 assert.equal(isApprovedViewerRole(settings,"a","mapped-public","guild"),false);
 assert.equal(isApprovedViewerRole(settings,"a","mapped-staff","guild"),true);
 assert.equal(isPublicViewerRole(settings,"tier","guild"),true);
 assert.equal(isPublicViewerRole(settings,"guild","guild"),true);
});
