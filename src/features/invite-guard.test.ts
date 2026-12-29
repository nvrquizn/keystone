import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ChannelType, Collection, PermissionFlagsBits as P, type Client, type Message, type EmbedBuilder } from "discord.js";

test("invite matching, protected evidence, deletion and staff-only alerts for new and edited messages", async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"keystone-inviteguard-"));
  Object.assign(process.env,{DISCORD_TOKEN:"test",CLIENT_ID:"test",GUILD_ID:"test",DATA_DIR:dir});
  const {discordInviteLinks,inviteEvidenceChannel,handleInviteGuard}=await import("./invite-guard.js");
  const {registerAutomod}=await import("./automod.js");
  const {getGuildSettings,updateGuildSettings}=await import("../storage/settings.js");
  const {getAudit}=await import("./moderation-workflow.js");
  try {
    assert.deepEqual(discordInviteLinks("discord.gg/a <https://DISCORD.GG/B> [join](https://discord.com/invite/abc) www.discord.gg/xyz discordapp.com/invite/123"),[
      "discord.gg/a","https://DISCORD.GG/B","https://discord.com/invite/abc","www.discord.gg/xyz","discordapp.com/invite/123"
    ]);
    assert.deepEqual(discordInviteLinks("notdiscord.gg/a https://example.com/discord.gg/a discord.gg/ discord.gg.example.com/a discord.com/channels/123/456"),[]);
    assert.equal(inviteEvidenceChannel(ChannelType.PrivateThread),true);
    assert.equal(inviteEvidenceChannel(ChannelType.GuildText,"FERAL ticket owner:42"),true);
    assert.equal(inviteEvidenceChannel(ChannelType.PublicThread,undefined,"FERAL ticket owner:42"),true);
    assert.equal(inviteEvidenceChannel(ChannelType.GuildText,"general"),false);
    const alerts:ReturnType<EmbedBuilder["toJSON"]>[]=[];
    const staff = {id:"staff",type:ChannelType.GuildText,permissionsFor:(role:unknown)=>({has:(permission:unknown)=>permission!==P.ViewChannel||role!==everyone}),permissionOverwrites:{cache:new Collection()},send:async(p:{embeds:EmbedBuilder[];allowedMentions:{parse:string[]}})=>{
      assert.deepEqual(p.allowedMentions.parse,[]);
      alerts.push(p.embeds[0]!.toJSON());
    }};
    const publicChannel={...staff,id:"public",permissionsFor:()=>({has:()=>true}),send:async()=>assert.fail("Public channel received private evidence")};
    const everyone={id:"test"};
    const guild={id:"test",ownerId:"owner",client:{user:{id:"bot"}},roles:{everyone,cache:new Collection()},members:{me:{roles:{cache:new Collection()}}},channels:{fetch:async(id:string)=>id==="staff"?staff:publicChannel}};
    let sequence=0,deleted=0;
    const message=(overrides:Record<string,unknown>={})=>({
      id:String(++sequence),guild,channelId:"general",author:{id:"member",tag:"member",bot:false},
      member:{id:"member",guild,permissions:{has:()=>false},roles:{cache:new Collection()}},
      content:"Join discord.gg/test",channel:{type:ChannelType.GuildText,isThread:()=>false,isSendable:()=>false},
      delete:async()=>{deleted++;},...overrides
    } as unknown as Message);
    const settings=await updateGuildSettings("test",s=>{s.automod.enabled=false;s.prevention.flagsChannelId="public";s.logs.moderation="staff";});
    assert.equal(settings.automod.inviteLinks,true);
    assert.equal(await handleInviteGuard(message(),settings),true);
    assert.equal(deleted,1);
    assert.equal(alerts.length,1);
    assert.match(alerts[0]!.title!,/removed/);
    assert.equal(alerts[0]!.fields?.find(f=>f.name==="Original message")?.value,"Join discord.gg/test");
    assert.equal((await getAudit("test"))[0]?.action,"automod.invite");
    assert.equal(await handleInviteGuard(message({content:"No invite"}),settings),false);
    assert.equal(await handleInviteGuard(message({author:{id:"bot",bot:true}}),settings),false);
    assert.equal(await handleInviteGuard(message({member:{permissions:{has:()=>true}}}),settings),false);
    assert.equal(await handleInviteGuard(message({channel:{type:ChannelType.GuildText,topic:"FERAL ticket owner:42",isThread:()=>false}}),settings),false);
    assert.equal(await handleInviteGuard(message({channelId:"staff"}),settings),false);
    assert.equal(await handleInviteGuard(message(),{...settings,automod:{...settings.automod,inviteLinks:false}}),false);
    assert.equal(deleted,1);
    // Both gateway listeners invoke the guard even when the generic AutoMod master toggle is off.
    const client = new EventEmitter() as unknown as Client;
    registerAutomod(client);
    const created=client.listeners("messageCreate")[0] as (m:Message)=>Promise<void>;
    const edited=client.listeners("messageUpdate")[0] as (a:Message,b:Message)=>Promise<void>;
    await created(message());
    const after=message({content:"edited discord.gg/another"});
    await edited(message({content:"normal message"}),after);
    await edited(after,after);
    assert.equal(deleted,3);
    assert.equal(alerts.length,3);
    assert.equal((await getAudit("test")).length,3);
    const fail=message({delete:async()=>{throw new Error("missing permission");}});
    assert.equal(await handleInviteGuard(fail,await getGuildSettings("test")),true);
    assert.match(alerts.at(-1)!.title!,/deletion failed/);
    assert.equal((await getAudit("test")).at(-1)?.outcome,"failed");
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});
