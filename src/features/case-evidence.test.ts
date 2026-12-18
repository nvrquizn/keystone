import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChatInputCommandInteraction, User } from "discord.js";

test("evidence is archived, retrievable and supplied as an actual DM attachment",async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"keystone-evidence-"));
  Object.assign(process.env,{DISCORD_TOKEN:"test",CLIENT_ID:"test",GUILD_ID:"test",DATA_DIR:dir});
  const {archiveEvidence,listEvidence,evidenceFile,deliverNotice}=await import("./case-evidence.js");
  const guild="123456789012345678", caseId=crypto.randomUUID();
  const originalFetch=globalThis.fetch;
  let attachmentUrl="https://cdn.discordapp.com/attachments/1/2/proof.png";
  globalThis.fetch=async()=>new Response(new Uint8Array([1,2,3]));
  try {
    const i={guildId:guild,user:{id:"987654321098765432"},options:{getAttachment:(name:string)=>name==="evidence"?{name:"proof.png",size:3,url:attachmentUrl}:null}} as unknown as ChatInputCommandInteraction;
    const files=await archiveEvidence(i,caseId);
    assert.equal(files.length,1);
    const evidence=await listEvidence(guild,caseId);
    assert.equal(evidence.length,1);
    assert.equal(evidence[0]!.name,"proof.png");
    const file=evidenceFile(guild,caseId,evidence[0]!);
    assert.deepEqual(await fs.readFile(file.attachment as string),Buffer.from([1,2,3]));
    const messages:unknown[]=[];
    const user={send:async(payload:unknown)=>{messages.push(payload);}} as unknown as User;
    assert.equal(await deliverNotice(user,"Warning",files),true);
    assert.equal((messages[0] as {files:unknown[]}).files.length,1);
    const failed:unknown[]=[];
    const blocked={send:async(payload:unknown)=>{failed.push(payload); if(failed.length===1)throw Error("upload failed");}} as unknown as User;
    assert.equal(await deliverNotice(blocked,"Warning",files),false);
    assert.equal(failed.length,2);
    globalThis.fetch=async()=>new Response(new Uint8Array([1,2,3,4]));
    await assert.rejects(()=>archiveEvidence(i,caseId),/allowed size/);
    assert.equal((await listEvidence(guild,caseId)).length,1);
    // Interaction attachment uploads can use signed ephemeral CDN URLs.
    attachmentUrl="https://cdn.discordapp.com/ephemeral-attachments/1/2/proof.png?ex=abc&is=def&hm=123";
    globalThis.fetch=async(input,init)=>{
      assert.equal(String(input),attachmentUrl);
      assert.equal(init?.redirect,"error");
      return new Response(new Uint8Array([1,2,3]));
    };
    assert.equal((await archiveEvidence(i,caseId)).length,1);
    assert.equal((await listEvidence(guild,caseId)).length,2);
    globalThis.fetch=async()=>{assert.fail("Untrusted evidence URL must not be fetched");};
    for (const invalid of [
      "https://example.com/ephemeral-attachments/1/2/proof.png",
      "https://cdn.discordapp.com.example.com/attachments/1/2/proof.png",
      "https://cdn.discordapp.com:444/attachments/1/2/proof.png",
      "https://cdn.discordapp.com/other/proof.png",
      "http://cdn.discordapp.com/attachments/1/2/proof.png",
      "https://username@cdn.discordapp.com/attachments/1/2/proof.png",
    ]) {
      attachmentUrl=invalid;
      await assert.rejects(()=>archiveEvidence(i,caseId),/Discord-uploaded attachment/);
    }
    assert.equal((await listEvidence(guild,caseId)).length,2);
  } finally {globalThis.fetch=originalFetch;await fs.rm(dir,{recursive:true,force:true});}
});
