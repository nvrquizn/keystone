import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChatInputCommandInteraction, EmbedBuilder } from "discord.js";

test("staff DM acknowledges immediately, checks permission, and confirms the actual delivery result", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keystone-staff-dm-"));
  Object.assign(process.env, { DISCORD_TOKEN: "test", CLIENT_ID: "test", GUILD_ID: "test", DATA_DIR: dir });
  const { dmCommand } = await import("../commands/moderation.js");
  const { getAudit } = await import("./moderation-workflow.js");
  const { updateGuildSettings } = await import("../storage/settings.js");
  const { changePolicy } = await import("../lib/permissions.js");
  const guildId = "123456789012345678";
  await updateGuildSettings(guildId, settings => { settings.logs.moderation = "log"; });
  await changePolicy(guildId, policy => { policy.configured = true; policy.roles.mod = ["moderation.all"]; });

  const run = async (allowed: boolean, blocked = false, message = "Private staff message") => {
    const calls: string[] = [];
    const replies: string[] = [];
    const publicLogs: ReturnType<EmbedBuilder["toJSON"]>[] = [];
    const guild = {
      id: guildId, name: "FERAL", ownerId: "owner",
      members: { fetch: async () => {
        assert.deepEqual(calls, ["defer"]);
        calls.push("permission");
        return { id: "staff", guild, permissions: { has: () => false }, roles: { cache: allowed ? [{ id: "mod" }] : [] } };
      } },
      channels: { fetch: async () => ({
        isSendable: () => true,
        send: async (payload: { embeds: EmbedBuilder[] }) => {
          calls.push("log");
          publicLogs.push(payload.embeds[0]!.toJSON());
        },
      }) },
    };
    const recipient = { id: "recipient", username: "recipient", tag: "recipient", send: async (payload: { content: string }) => {
      assert.deepEqual(calls, ["defer", "permission"]);
      assert.ok(payload.content.endsWith(message));
      calls.push("dm");
      if (blocked) throw new Error("DMs are disabled");
    } };
    const i = {
      inCachedGuild: () => true, guild, user: { id: "staff", tag: "staff" },
      options: { getUser: () => recipient, getString: () => message },
      deferReply: async () => { calls.push("defer"); },
      editReply: async (payload: { content: string }) => { calls.push("reply"); replies.push(payload.content); },
      reply: async () => assert.fail("The initial response must be deferred"),
    } as unknown as ChatInputCommandInteraction;
    await dmCommand.execute(i);
    return { calls, replies, publicLogs };
  };

  try {
    const message = "x".repeat(1800);
    const success = await run(true, false, message);
    assert.deepEqual(success.calls, ["defer", "permission", "dm", "log", "reply"]);
    assert.match(success.replies[0]!, /^Message sent to/);
    assert.equal(success.publicLogs[0]?.description, message);
    assert.equal((await getAudit(guildId))[0]?.reason, message);
    assert.equal((await getAudit(guildId))[0]?.dmDelivered, true);

    const denied = await run(false);
    assert.deepEqual(denied.calls, ["defer", "permission", "reply"]);
    assert.match(denied.replies[0]!, /do not have permission/);
    assert.equal((await getAudit(guildId)).length, 1);

    const blocked = await run(true, true);
    assert.deepEqual(blocked.calls, ["defer", "permission", "dm", "log", "reply"]);
    assert.match(blocked.replies[0]!, /could not DM/);
    assert.equal(blocked.publicLogs[0]?.title, "Staff DM delivery failed");
    assert.equal((await getAudit(guildId))[1]?.dmDelivered, false);

    // A failed audit write must not make a successfully delivered DM look unsent.
    await fs.writeFile(path.join(dir, "staff-audit.json"), "invalid JSON");
    const auditFailed = await run(true);
    assert.deepEqual(auditFailed.calls, ["defer", "permission", "dm", "log", "reply"]);
    assert.match(auditFailed.replies[0]!, /^Message sent to.*could not be fully saved/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
