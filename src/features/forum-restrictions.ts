import {
  ChannelType, EmbedBuilder, Events, PermissionFlagsBits as P,
  type Client, type Guild, type GuildForumChannel, type GuildMember,
} from "discord.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { sendLog } from "../lib/logging.js";

type PermissionState = boolean | null;
interface ForumSnapshot {
  channelId: string;
  previousSend: PermissionState;
  previousReply: PermissionState;
  existed: boolean;
  restored?: boolean;
}
export interface ForumRestriction {
  guildId: string;
  userId: string;
  moderatorId: string;
  reason: string;
  issuedAt: number;
  expiresAt: number;
  forums: ForumSnapshot[];
}
interface GuildForumState {
  ideasId?: string;
  bugsId?: string;
  restrictions: Record<string, ForumRestriction>;
}
interface StateFile { guilds: Record<string, GuildForumState> }
const EMPTY: StateFile = { guilds: {} };
const STORE = "forum-restrictions";
const busy = new Set<string>();

function lockKey(guildId: string, userId: string): string {
  return guildId + ":" + userId;
}

function getGuildState(file: StateFile, guildId: string): GuildForumState {
  return file.guilds[guildId] ?? { restrictions: {} };
}

function flag(overwrite: { allow: { has(flag: bigint): boolean }, deny: { has(flag: bigint): boolean } } | undefined, bit: bigint): PermissionState {
  return overwrite?.allow.has(bit) ? true : overwrite?.deny.has(bit) ? false : null;
}

async function forum(guild: Guild, channelId: string): Promise<GuildForumChannel> {
  const channel = await guild.channels.fetch(channelId);
  if (!channel || channel.type !== ChannelType.GuildForum) {
    throw new Error("Configured forum " + channelId + " is unavailable or no longer a forum.");
  }
  return channel;
}

export async function getForumRestrictionState(guildId: string): Promise<GuildForumState> {
  const file = await readJson<StateFile>(STORE, EMPTY);
  return getGuildState(file, guildId);
}

export async function configureRestrictedForums(guild: Guild, ideasId: string, bugsId: string): Promise<void> {
  if (ideasId === bugsId) throw new Error("Choose two different forum channels.");
  await Promise.all([forum(guild, ideasId), forum(guild, bugsId)]);
  await updateJson<StateFile>(STORE, EMPTY, file => {
    const current = getGuildState(file, guild.id);
    if (Object.keys(current.restrictions).length) {
      throw new Error("Cannot change forum configuration while restrictions are recorded. Lift or let them expire first.");
    }
    file.guilds[guild.id] = { ...current, ideasId, bugsId };
  });
}

async function recordRestored(guildId: string, userId: string, channelId: string, expiresAt: number): Promise<void> {
  await updateJson<StateFile>(STORE, EMPTY, file => {
    const record = file.guilds[guildId]?.restrictions[userId];
    if (!record || record.expiresAt !== expiresAt) return;
    const snap = record.forums.find(f => f.channelId === channelId);
    if (snap) snap.restored = true;
  });
}

async function restoreRecorded(guild: Guild, record: ForumRestriction): Promise<void> {
  for (const snapshot of record.forums) {
    if (snapshot.restored) continue;
    const channel = await guild.channels.fetch(snapshot.channelId);
    // The restriction cannot apply to a forum that no longer exists.
    if (channel === null) {
      await recordRestored(record.guildId, record.userId, snapshot.channelId, record.expiresAt);
      continue;
    }
    if (channel.type !== ChannelType.GuildForum) {
      throw new Error("The restricted channel changed type: " + snapshot.channelId);
    }
    const overwrite = channel.permissionOverwrites.cache.get(record.userId);
    const currentSend = flag(overwrite, P.SendMessages);
    const currentReply = flag(overwrite, P.SendMessagesInThreads);
    const changes: { SendMessages?: PermissionState, SendMessagesInThreads?: PermissionState } = {};
    // Do not overwrite a new manual decision to allow or clear either bit.
    if (currentSend === false && snapshot.previousSend !== false) changes.SendMessages = snapshot.previousSend;
    if (currentReply === false && snapshot.previousReply !== false) changes.SendMessagesInThreads = snapshot.previousReply;
    if (Object.keys(changes).length) {
      await channel.permissionOverwrites.edit(record.userId, changes, {
        reason: "FERAL forum restriction expired or lifted",
      });
    }
    // Remove an empty per-user overwrite created only for this restriction.
    const after = channel.permissionOverwrites.cache.get(record.userId);
    if (!snapshot.existed && after && after.allow.bitfield === 0n && after.deny.bitfield === 0n) {
      await channel.permissionOverwrites.delete(record.userId, "Remove empty forum restriction overwrite");
    }
    await recordRestored(record.guildId, record.userId, snapshot.channelId, record.expiresAt);
  }

  await updateJson<StateFile>(STORE, EMPTY, file => {
    const recordNow = file.guilds[guild.id]?.restrictions[record.userId];
    if (recordNow?.expiresAt === record.expiresAt &&
        recordNow.forums.every(s => s.restored)) {
      delete file.guilds[guild.id]!.restrictions[record.userId];
    }
  });
}

export async function applyForumRestriction(
  guild: Guild,
  member: GuildMember,
  moderatorId: string,
  durationMs: number,
  reason: string,
): Promise<ForumRestriction> {
  const key = lockKey(guild.id, member.id);
  if (busy.has(key)) throw new Error("A restriction operation is already in progress for this user.");
  busy.add(key);
  try {
    if (member.id === guild.ownerId || member.user.bot ||
        member.permissions.has(P.Administrator) ||
        member.permissions.has(P.ModerateMembers) ||
        member.permissions.has(P.ManageMessages)) {
      throw new Error("Cannot apply a forum restriction to owners, bots, or members with moderation permissions.");
    }
    const guildState = await getForumRestrictionState(guild.id);
    if (guildState.restrictions[member.id]) {
      throw new Error("This member already has a restriction record. Use /forumrestrict status or lift first.");
    }
    if (!guildState.ideasId || !guildState.bugsId) {
      throw new Error("Configure both forum channels with /forumrestrict setup before restricting members.");
    }
    const ids = [guildState.ideasId, guildState.bugsId];
    const channels = await Promise.all(ids.map(id => forum(guild, id)));
    const me = await guild.members.fetchMe();
    for (const channel of channels) {
      if (!channel.permissionsFor(me)?.has(P.ManageRoles)) {
        throw new Error("Keystone needs Manage Roles permission in " + channel.name + " to edit member permission overwrites.");
      }
    }
    const start = Date.now();
    const restriction: ForumRestriction = {
      guildId: guild.id, userId: member.id, moderatorId, reason,
      issuedAt: start, expiresAt: start + durationMs,
      forums: channels.map(channel => {
        const existing = channel.permissionOverwrites.cache.get(member.id);
        return {
          channelId: channel.id,
          previousSend: flag(existing, P.SendMessages),
          previousReply: flag(existing, P.SendMessagesInThreads),
          existed: !!existing,
        };
      }),
    };
    // Record first: a restart during API calls must not lose the expiry/restoration.
    await updateJson<StateFile>(STORE, EMPTY, file => {
      const state = file.guilds[guild.id] ?? { restrictions: {} };
      if (state.restrictions[member.id]) throw new Error("Member already restricted.");
      state.restrictions[member.id] = restriction;
      file.guilds[guild.id] = state;
    });

    try {
      for (const channel of channels) {
        await channel.permissionOverwrites.edit(member.id,
          { SendMessages: false, SendMessagesInThreads: false },
          { reason: ("Temporary forum restriction: " + reason).slice(0, 480) });
      }
      // A direct member override must effectively deny both actions.
      for (const channel of channels) {
        const effective = channel.permissionsFor(member);
        if (effective?.has(P.SendMessages) || effective?.has(P.SendMessagesInThreads)) {
          throw new Error("The restrictions are not effective in " + channel.name + ". Verify elevated permissions.");
        }
      }
    } catch (error) {
      // If rollback fails, retain the saved record so the worker can clean up.
      try { await restoreRecorded(guild, restriction); }
      catch (rollbackError) { console.error("[forumrestrict] Rollback failed; saved record retained:", rollbackError); }
      throw error;
    }
    console.log("[forumrestrict] Applied:", guild.id, member.id, restriction.expiresAt);
    return restriction;
  } finally {
    busy.delete(key);
  }
}

export async function liftForumRestriction(guild: Guild, userId: string): Promise<ForumRestriction | null> {
  const key = lockKey(guild.id, userId);
  if (busy.has(key)) throw new Error("A restriction operation is already in progress for this user.");
  busy.add(key);
  try {
    const record = (await getForumRestrictionState(guild.id)).restrictions[userId];
    if (!record) return null;
    await restoreRecorded(guild, record);
    console.log("[forumrestrict] Lifted:", guild.id, userId);
    return record;
  } finally {
    busy.delete(key);
  }
}

async function sweep(client: Client): Promise<void> {
  const saved = await readJson<StateFile>(STORE, EMPTY);
  for (const [guildId, state] of Object.entries(saved.guilds)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    for (const [userId, record] of Object.entries(state.restrictions)) {
      const key = lockKey(guildId, userId);
      if (busy.has(key)) continue;
      // Only restore expired records. Active records are persisted across restarts.
      if (Date.now() < record.expiresAt) continue;
      busy.add(key);
      try {
        await restoreRecorded(guild, record);
        console.log("[forumrestrict] Expired:", guildId, userId);
        const user = await client.users.fetch(userId).catch(() => null);
        await user?.send({
          content: "Your temporary Game Ideas and Bug Reports forum restriction in **" + guild.name +
            "** has expired. You may post and reply again, subject to normal forum rules.",
          allowedMentions: { parse: [] },
        }).catch(() => undefined);
        await sendLog(guild, "moderation", new EmbedBuilder().setColor(0x76a889)
          .setTitle("Forum restriction expired")
          .addFields(
            { name: "Member", value: "<@" + userId + "> (" + userId + ")" },
            { name: "Original moderator", value: "<@" + record.moderatorId + ">" },
            { name: "Reason", value: record.reason.slice(0, 1000) },
            { name: "Expired", value: "<t:" + Math.floor(record.expiresAt / 1000) + ":F>" },
          ).setTimestamp()).catch(error => console.error("[forumrestrict] Expiry log failed:", error));
      } catch (error) {
        console.error("[forumrestrict] Expiry failed, will retry:", guildId, userId, error);
      } finally {
        busy.delete(key);
      }
    }
  }
}

export function registerForumRestrictionWorker(client: Client): void {
  client.once(Events.ClientReady, () => {
    void sweep(client).catch(error => console.error("[forumrestrict] Startup sweep failed:", error));
    const interval = setInterval(() => {
      void sweep(client).catch(error => console.error("[forumrestrict] Sweep failed:", error));
    }, 30_000);
    interval.unref();
  });
}
