import { handleInviteGuard } from "./invite-guard.js";
import { flagMessage } from "./prevention.js";
import { contentGuardExempt } from "../commands/contentguard.js";
import { recordAction } from "./moderation-workflow.js";
import { EmbedBuilder, PermissionFlagsBits, type Client, type Message } from "discord.js";
import { getGuildSettings } from "../storage/settings.js";
import { sendLog } from "../lib/logging.js";

async function notice(message: Message, reason: string): Promise<void> {
  if (!message.channel.isSendable()) return;
  const reply = await message.channel.send({content:`<@${message.author.id}> ${reason}`,allowedMentions:{users:[message.author.id],parse:[]}}).catch(()=>null);
  if (reply) setTimeout(()=>void reply.delete().catch(()=>undefined),15_000).unref();
}

const activity = new Map<string, number[]>();

export function registerAutomod(client: Client): void {
  client.on("messageUpdate", async (before, after) => {
    try {
      if (!after.guild) return;
      const message = after.partial ? await after.fetch().catch(() => null) : after;
      if (!message || (!before.partial && before.content === message.content)) return;
      await handleInviteGuard(message, await getGuildSettings(message.guild!.id));
    } catch (error) { console.error("[inviteguard] Edited message check failed", error); }
  });
  client.on("messageCreate", async (message: Message) => {
    if (!message.guild || message.author.bot || !message.member) return;
    const settings = await getGuildSettings(message.guild.id);
    if (await handleInviteGuard(message, settings).catch(error => { console.error("[inviteguard] Message check failed", error); return false; })) return;
    if (message.member.permissions.has(PermissionFlagsBits.ManageMessages)) return;
    if (!settings.automod.enabled) return;

    const parent = "parentId" in message.channel ? message.channel.parentId ?? "" : "";
    const roles = [...message.member.roles.cache.keys()];
    const content = message.content.toLowerCase();
    const matched = settings.automod.blockedTerms.find(term => term && content.includes(term));
    if (matched && !contentGuardExempt(message.guild.id,"blocked-term",message.channelId,parent,roles)) {
      const mode=settings.prevention.modes["blocked-term"]??"enforce";
      if(mode==="shadow"||mode==="flag"){await flagMessage(message,"blocked-term",mode);return;}
      if(mode!=="enforce")return;
      const deleted=await message.delete().then(()=>true).catch(()=>false);
      await recordAction(message.guild.id,{actorId:client.user!.id,targetId:message.author.id,action:"automod.blocked-term",reason:"Blocked term rule matched in channel "+message.channelId,outcome:deleted?"succeeded":"failed",incident:message.id});
      await sendLog(message.guild, "moderation", new EmbedBuilder().setColor(0xe86767).setTitle("Automod: blocked term").addFields(
        { name: "Member", value: `${message.author.tag} (${message.author.id})` },
        { name: "Channel", value: `<#${message.channelId}>` },
        { name: "Matched rule", value: matched }
      ).setTimestamp());
      if (deleted) await notice(message,"your message was removed for violating a blocked-term rule.");
      return;
    }

    if (contentGuardExempt(message.guild.id,"spam",message.channelId,parent,roles)) return;
    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();
    const windowMs = settings.automod.spamWindowSeconds * 1000;
    const times = (activity.get(key) ?? []).filter(t => now - t < windowMs);
    times.push(now);
    activity.set(key, times);
    if (times.length > settings.automod.spamMessageCount) {
      const mode=settings.prevention.modes.spam??"enforce";
      if(mode==="shadow"||mode==="flag"){await flagMessage(message,"spam",mode);return;}
      if(mode!=="enforce")return;
      const deleted=await message.delete().then(()=>true).catch(()=>false);
      await recordAction(message.guild.id,{actorId:client.user!.id,targetId:message.author.id,action:"automod.spam",reason:"Message spam in channel "+message.channelId,outcome:deleted?"succeeded":"failed",incident:message.id});
      await sendLog(message.guild, "moderation", new EmbedBuilder().setColor(0xe86767).setTitle("Automod: message spam").addFields(
        { name: "Member", value: `${message.author.tag} (${message.author.id})` },
        { name: "Channel", value: `<#${message.channelId}>` },
        { name: "Rate", value: `${times.length} messages in ${settings.automod.spamWindowSeconds}s` }
      ).setTimestamp());
      if (deleted) await notice(message,"please slow down. You have exceeded the message rate limit.");
    }
  });
}
