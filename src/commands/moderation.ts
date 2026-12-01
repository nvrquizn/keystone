import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { BotCommand } from "../lib/command.js";
import { requireStaff, canTarget } from "../lib/permissions.js";
import { sendLog } from "../lib/logging.js";
import { activeWarnings, recordAction, syncWarningRole } from "../features/moderation-workflow.js";
import { addModNote, getModNotes } from "../features/modnotes.js";
import { parseDuration } from "../lib/time.js";

const DAY_MS = 86_400_000;

function warningExpiryFromChoice(choice: string): Date | null {
  if (choice === "never") return null;

  const months = Number(choice);
  if (![1, 2, 3].includes(months)) return null;

  const expires = new Date();
  expires.setUTCMonth(expires.getUTCMonth() + months);
  return expires;
}

function discordTimestamp(date: Date): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:F>`;
}

async function sendStaffDM(
  user: { send: (content: string) => Promise<unknown> },
  content: string,
): Promise<boolean> {
  return user.send(content).then(() => true).catch(() => false);
}

// A portal URL is optional until the authenticated appeals service is deployed.
function appealPortalUrl(): string | null {
  const raw=process.env.APPEAL_PORTAL_URL?.trim();
  if (!raw || raw.length>350) return null;
  try {
    const url=new URL(raw);
    return url.protocol==="https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
async function sendBanNotice(user: import("discord.js").User, guildName:string, reason:string, appealable:boolean, caseId:string):Promise<boolean> {
  const portal=appealable?appealPortalUrl():null;
  const appealInstructions=appealable
    ? portal ? "\n\n**Submit an appeal:** "+portal+"\nKeep your case ID for reference."
      : "\n\nKeep this case ID for future appeal correspondence. The online appeals portal is not configured yet."
    : "\n\nThis ban is marked as non-appealable.";
  const content="**"+guildName+" — Ban Notice**\n\nA permanent server ban is being applied to your account.\n\n**Reason:** "+reason+"\n**Appealable:** "+(appealable?"Yes":"No")+"\n**Case ID:** `"+caseId+"`"+appealInstructions;
  return user.send({content,allowedMentions:{parse:[]}}).then(()=>true).catch(()=>false);
}
async function sendBanFailureCorrection(user:import("discord.js").User,guildName:string,caseId:string):Promise<void>{
  await user.send({content:"**"+guildName+" — Ban Notice Correction**\nThe ban associated with case `"+caseId+"` could not be completed. The previous notice does not confirm a successful ban.",allowedMentions:{parse:[]}}).catch(()=>undefined);
}

function dmResultSuffix(delivered: boolean): string {
  return delivered ? "" : " I could not deliver the moderation DM to them.";
}

export const warnCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Record a warning for a member.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(1000),
    )
    .addStringOption(o =>
      o.setName("expires")
        .setDescription("When this warning should expire")
        .setRequired(true)
        .addChoices(
          { name: "1 month", value: "1" },
          { name: "2 months", value: "2" },
          { name: "3 months", value: "3" },
          { name: "Never", value: "never" },
        ),
    )
    .addStringOption(o=>o.setName("incident").setDescription("Message or incident ID for duplicate prevention").setMaxLength(100)),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;
    const guild = interaction.guild;
    const user = interaction.options.getUser("user",true);
    if (!(await canTarget(interaction,user.id)) || user.bot) {
      await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return;
    }
    const member = await guild.members.fetch(user.id).catch(()=>null);
    if (!member) { await interaction.reply({content:"The member must be in the server.",ephemeral:true}); return; }
    const reason=interaction.options.getString("reason",true);
    const expiry=warningExpiryFromChoice(interaction.options.getString("expires",true));
    const before=activeWarnings(await getModNotes(guild.id,user.id));
    const finalStrike=before.length>=2;
    if (finalStrike) {
      if (!member.bannable) { await interaction.reply({content:"This warning would trigger a ban, but Keystone cannot ban this member.",ephemeral:true}); return; }
      const confirmId="warning:confirm:"+interaction.id, cancelId="warning:cancel:"+interaction.id;
      const message=await interaction.reply({content:`**Final strike:** ${user.tag} has ${before.length} active warnings. Issuing this warning will permanently ban them. Confirm?`,ephemeral:true,fetchReply:true,components:[new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(confirmId).setLabel("Confirm warning & ban").setStyle(ButtonStyle.Danger),new ButtonBuilder().setCustomId(cancelId).setLabel("Cancel").setStyle(ButtonStyle.Secondary))]});
      const click=await message.awaitMessageComponent({filter:b=>b.user.id===interaction.user.id&&(b.customId===confirmId||b.customId===cancelId),time:60_000}).catch(()=>null);
      if(!click||click.customId===cancelId){
        if(click)await click.deferUpdate();
        await interaction.editReply({content:"Warning cancelled.",components:[]});return;
      }
      await click.deferUpdate();
      if(!(await canTarget(interaction,user.id))){await interaction.editReply({content:"Target hierarchy changed. Warning cancelled.",components:[]});return;}
      // Revalidate scope without using requireStaff, which would issue a second reply.
      const {hasScope}=await import("../lib/permissions.js");
      if(!(await hasScope(interaction,"moderation.all"))){await interaction.editReply({content:"Your permissions changed. Warning cancelled.",components:[]});return;}
      const current=activeWarnings(await getModNotes(guild.id,user.id));
      if(current.map(n=>n.id).sort().join(",")!==before.map(n=>n.id).sort().join(",")){await interaction.editReply({content:"Warning count changed. Run /warn again.",components:[]});return;}
      await interaction.editReply({content:"Processing confirmed warning…",components:[]});
    } else await interaction.deferReply({ephemeral:true});
    const note=await addModNote(guild.id,user.id,interaction.user.id,reason+"\nExpires: "+(expiry?.toISOString()??"Never"),"warning");
    const delivered=await sendStaffDM(user,`**You have received a warning in ${guild.name}.**\nReason: ${reason}\nExpires: ${expiry?discordTimestamp(expiry):"Never"}\nRecord ID: ${note.id}`);
    await recordAction(guild.id,{actorId:interaction.user.id,targetId:user.id,action:"warning",reason,outcome:"succeeded",dmDelivered:delivered,linkedCase:note.id,incident:interaction.options.getString("incident")??undefined});
    let suffix="";
    if(finalStrike){
      const banReason="Three or more active warnings (final warning "+note.id+")";
      const banCaseId=crypto.randomUUID();
      // Final-strike bans are ordinarily appealable; acceptance is never automatic.
      const banDm=await sendBanNotice(user,guild.name,banReason,true,banCaseId);
      let banApplied=false;
      try {
        await guild.members.ban(user.id,{reason:banReason,deleteMessageSeconds:0});
        banApplied=true;
      } catch(error) {
        console.error("[final strike]",error);
        if(banDm)await sendBanFailureCorrection(user,guild.name,banCaseId);
      }
      await recordAction(guild.id,{actorId:interaction.user.id,targetId:user.id,action:"ban.automatic",reason:banReason,outcome:banApplied?"succeeded":"failed",appealable:true,dmDelivered:banDm,linkedCase:note.id},banCaseId);
      suffix=banApplied?" Permanent ban completed. Ban case: "+banCaseId+"."+dmResultSuffix(banDm):" **AUTOMATIC BAN FAILED. Staff must review immediately.** Case: "+banCaseId+".";
    }else{
      try {await syncWarningRole(guild,user.id);}catch(e){console.error("[warning-role]",e);suffix=" Warning saved, but role synchronization failed.";}
    }
    await interaction.editReply("Warning recorded for "+user.tag+". Record ID: "+note.id+"."+suffix+dmResultSuffix(delivered));
    await sendLog(guild,"moderation",new EmbedBuilder().setTitle(finalStrike?"Final warning issued":"Member warned").setDescription((reason+"\nRecord: "+note.id+suffix).slice(0,4000)).addFields({name:"Member",value:user.tag+" ("+user.id+")"},{name:"Moderator",value:interaction.user.tag+" ("+interaction.user.id+")"},{name:"Expires",value:expiry?discordTimestamp(expiry):"Never"}).setTimestamp());
  },
};

export const unwarnCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("unwarn")
    .setDescription("Revoke a previously issued warning.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member whose warning is being revoked").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("record-id").setDescription("The warning record ID to revoke").setRequired(true).setMaxLength(100),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Why the warning is being revoked").setRequired(true).setMaxLength(1000),
    ),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    const recordId = interaction.options.getString("record-id", true);
    const reason = interaction.options.getString("reason", true);

    if (!(await canTarget(interaction,user.id))) { await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return; }
    const records=await getModNotes(interaction.guild.id,user.id);
    if(!records.some(n=>n.kind==="warning"&&n.id===recordId)||records.some(n=>n.kind==="note"&&n.text.startsWith("Revoked warning "+recordId+". Reason:"))){await interaction.reply({content:"Warning not found or already revoked.",ephemeral:true});return;}
    const reversal = await addModNote(
      interaction.guild.id,
      user.id,
      interaction.user.id,
      `Revoked warning ${recordId}. Reason: ${reason}`,
      "note",
    );

    const delivered = await sendStaffDM(
      user,
      `**A warning in ${interaction.guild.name} has been revoked.**\n` +
      `Warning record: ${recordId}\n` +
      `Reason: ${reason}`,
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"unwarn",reason:reason,outcome:"succeeded",linkedCase:reversal.id,dmDelivered:delivered});
    await syncWarningRole(interaction.guild,user.id).catch(e=>console.error("[warning-role]",e));
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0x66bb6a)
        .setTitle("Warning revoked")
        .addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Warning record", value: recordId },
          { name: "Reversal record", value: reversal.id },
          { name: "Reason", value: reason },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.reply({
      content: `Warning **${recordId}** was marked as revoked for ${user.tag}.${dmResultSuffix(delivered)}`,
    });
  },
};

export const timeoutCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("timeout")
    .setDescription("Timeout a member.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("duration").setDescription("Examples: 10m, 2h, 1d").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(1000),
    )
    .addStringOption(o=>o.setName("incident").setDescription("Message or incident ID for duplicate prevention").setMaxLength(100)),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    if (user.bot || !(await canTarget(interaction,user.id))) { await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return; }
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) {
      return void await interaction.reply({
        content: "That member is not in the server.",
        ephemeral: true,
      });
    }

    if (member.isCommunicationDisabled()) { await interaction.reply({content:"Member already has an active timeout; review it before applying another.",ephemeral:true}); return; }
    const durationText = interaction.options.getString("duration", true);
    const duration = parseDuration(durationText);
    if (!duration || duration > 28 * DAY_MS) {
      return void await interaction.reply({
        content: "Use a valid duration up to 28 days.",
        ephemeral: true,
      });
    }

    const reason = interaction.options.getString("reason", true);

    await member.timeout(duration, reason);

    const delivered = await sendStaffDM(
      user,
      `**You have been timed out in ${interaction.guild.name}.**\n` +
      `Duration: ${durationText}\n` +
      `Reason: ${reason}`,
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"timeout",reason:reason + ' | Duration: ' + durationText,outcome:"succeeded",dmDelivered:delivered,incident:interaction.options.getString("incident")??undefined});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0xe86767)
        .setTitle("Member timed out")
        .addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Duration", value: durationText },
          { name: "Reason", value: reason },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.reply({
      content: `${user.tag} was timed out.${dmResultSuffix(delivered)}`,
    });
  },
};

export const kickCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("kick")
    .setDescription("Kick a member.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(1000),
    )
    .addStringOption(o=>o.setName("incident").setDescription("Message or incident ID for duplicate prevention").setMaxLength(100)),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    if (user.bot || !(await canTarget(interaction,user.id))) { await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return; }
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member?.kickable) {
      return void await interaction.reply({
        content: "I cannot kick that member.",
        ephemeral: true,
      });
    }

    const reason = interaction.options.getString("reason", true);

    // Send before the kick so Discord is more likely to permit the DM.
    const delivered = await sendStaffDM(
      user,
      `**You have been kicked from ${interaction.guild.name}.**\n` +
      `Reason: ${reason}\n` +
      `You may rejoin unless staff has told you otherwise.`,
    );

    await member.kick(reason);

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"kick",reason:reason,outcome:"succeeded",dmDelivered:delivered,incident:interaction.options.getString("incident")??undefined});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0xe86767)
        .setTitle("Member kicked")
        .addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Reason", value: reason },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.reply({
      content: `${user.tag} was kicked.${dmResultSuffix(delivered)}`,
    });
  },
};

export const banCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("ban")
    .setDescription("Ban a member.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(1000),
    )
    .addStringOption(o =>
      o.setName("appealable")
        .setDescription("Whether this ban may be appealed")
        .setRequired(true)
        .addChoices(
          { name: "Yes", value: "yes" },
          { name: "No", value: "no" },
        ),
    )
    .addIntegerOption(o =>
      o.setName("delete-days")
        .setDescription("Delete message history from the last 0-7 days")
        .setMinValue(0)
        .setMaxValue(7),
    )
    .addStringOption(o=>o.setName("incident").setDescription("Message or incident ID for duplicate prevention").setMaxLength(100)),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    if (user.bot || !(await canTarget(interaction,user.id))) { await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return; }
    const reason = interaction.options.getString("reason", true);
    const appealable = interaction.options.getString("appealable", true) === "yes";
    const days = interaction.options.getInteger("delete-days") ?? 0;

    const existingBan = await interaction.guild.bans.fetch(user.id).catch((e:unknown)=>{if((e as {code?:number}).code===10026)return null;throw e;});
    if(existingBan){await interaction.reply({content:"This user is already banned.",ephemeral:true});return;}
    const existingMember = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (existingMember && !existingMember.bannable) {
      return void await interaction.reply({
        content: "I cannot ban that member.",
        ephemeral: true,
      });
    }

    const caseId=crypto.randomUUID();
    await interaction.deferReply({ephemeral:true});
    // Attempt delivery while the member still shares the server with Keystone.
    const delivered=await sendBanNotice(user,interaction.guild.name,reason,appealable,caseId);
    try {
      await interaction.guild.members.ban(user.id,{reason,deleteMessageSeconds:days*86_400});
    } catch(error) {
      if(delivered) await sendBanFailureCorrection(user,interaction.guild.name,caseId);
      await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"ban",reason,outcome:"failed",appealable,dmDelivered:delivered,incident:interaction.options.getString("incident")??undefined},caseId);
      console.error("[ban] Discord ban failed",error);
      await interaction.editReply("Ban failed. Case ID: "+caseId+". "+(delivered?"A correction DM was attempted.":"The notice could not be delivered."));
      return;
    }

    const note = await addModNote(
      interaction.guild.id,
      user.id,
      interaction.user.id,
      `${reason}\nAppealable: ${appealable ? "Yes" : "No"}`,
      "note",
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"ban",reason:reason,outcome:"succeeded",appealable,linkedCase:note.id,dmDelivered:delivered,incident:interaction.options.getString("incident")??undefined},caseId);
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0xe53935)
        .setTitle("Member banned")
        .addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Reason", value: reason },
          { name: "Appealable", value: appealable ? "Yes" : "No" },
          { name: "Deleted history", value: `${days} day(s)` },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "Record ID", value: note.id },
          { name: "Case ID", value: caseId },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.editReply({content:`${user.tag} was banned. Case ID: ${caseId}.${dmResultSuffix(delivered)}`});
  },
};

export const unbanCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("unban")
    .setDescription("Remove a user's server ban.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addStringOption(o =>
      o.setName("user-id").setDescription("Banned user's Discord ID").setRequired(true).setMinLength(17).setMaxLength(20),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Why the ban is being removed").setRequired(true).setMaxLength(1000),
    ),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const userId = interaction.options.getString("user-id", true).trim();
    const reason = interaction.options.getString("reason", true);

    const ban = await interaction.guild.bans.fetch(userId).catch(() => null);
    if (!ban) {
      return void await interaction.reply({
        content: "That user is not currently banned.",
        ephemeral: true,
      });
    }

    await interaction.guild.members.unban(userId, reason);

    const user = await interaction.client.users.fetch(userId).catch(() => null);
    const delivered = user
      ? await sendStaffDM(
          user,
          `**Your ban from ${interaction.guild.name} has been removed.**\n` +
          `Reason: ${reason}`,
        )
      : false;

    const note = await addModNote(
      interaction.guild.id,
      userId,
      interaction.user.id,
      `Ban removed. Reason: ${reason}`,
      "note",
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:userId,action:"unban",reason:reason,outcome:"succeeded",linkedCase:note.id,dmDelivered:delivered});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0x66bb6a)
        .setTitle("Member unbanned")
        .addFields(
          { name: "Member", value: `${ban.user.tag} (${ban.user.id})` },
          { name: "Reason", value: reason },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "Record ID", value: note.id },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.reply({
      content: `${ban.user.tag} was unbanned.${dmResultSuffix(delivered)}`,
    });
  },
};

export const softbanCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("softban")
    .setDescription("Ban and immediately unban a user to remove recent messages.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("Member").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason").setRequired(true).setMaxLength(1000),
    )
    .addIntegerOption(o =>
      o.setName("delete-days")
        .setDescription("Delete message history from the last 0-7 days")
        .setMinValue(0)
        .setMaxValue(7),
    )
    .addStringOption(o=>o.setName("incident").setDescription("Message or incident ID for duplicate prevention").setMaxLength(100)),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    if (user.bot || !(await canTarget(interaction,user.id))) { await interaction.reply({content:"You cannot moderate that member.",ephemeral:true}); return; }
    const reason = interaction.options.getString("reason", true);
    const days = interaction.options.getInteger("delete-days") ?? 1;

    const existingBan = await interaction.guild.bans.fetch(user.id).catch((e:unknown)=>{if((e as {code?:number}).code===10026)return null;throw e;});
    if(existingBan){await interaction.reply({content:"This user is already banned.",ephemeral:true});return;}
    const existingMember = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (existingMember && !existingMember.bannable) {
      return void await interaction.reply({
        content: "I cannot softban that member.",
        ephemeral: true,
      });
    }

    // Open the DM channel before the temporary ban to maximize delivery odds.
    const dmChannel = await user.createDM().catch(() => null);

    await interaction.guild.members.ban(user.id, {
      reason: `Softban: ${reason}`,
      deleteMessageSeconds: days * 86_400,
    });

    try {
      await interaction.guild.members.unban(user.id, `Softban completed: ${reason}`);
    } catch (error) {
      await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"softban",reason:reason+" (unban failed; member still banned)",outcome:"failed",incident:interaction.options.getString("incident")??undefined});
      await sendLog(
        interaction.guild,
        "moderation",
        new EmbedBuilder()
          .setColor(0xe53935)
          .setTitle("Softban failed during unban")
          .setDescription("The temporary ban succeeded, but Keystone could not immediately remove it. Manual unban is required.")
          .addFields(
            { name: "Member", value: `${user.tag} (${user.id})` },
            { name: "Reason", value: reason },
            { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          )
          .setTimestamp(),
      );

      return void await interaction.reply({
        content: `The ban succeeded, but the automatic unban failed. **${user.tag} is still banned and must be unbanned manually.**`,
        ephemeral: true,
      });
    }

    const delivered = dmChannel
      ? await dmChannel.send(
          `**You were softbanned from ${interaction.guild.name}.**\n` +
          `Reason: ${reason}\n` +
          `Your ban was immediately removed. You may rejoin the server.`,
        ).then(() => true).catch(() => false)
      : false;

    const note = await addModNote(
      interaction.guild.id,
      user.id,
      interaction.user.id,
      `${reason}\nDeleted history: ${days} day(s)`,
      "note",
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"softban",reason:reason,outcome:"succeeded",linkedCase:note.id,dmDelivered:delivered,incident:interaction.options.getString("incident")??undefined});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0xef9a4f)
        .setTitle("Member softbanned")
        .addFields(
          { name: "Member", value: `${user.tag} (${user.id})` },
          { name: "Reason", value: reason },
          { name: "Deleted history", value: `${days} day(s)` },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "Record ID", value: note.id },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    await interaction.reply({
      content: `${user.tag} was softbanned and immediately unbanned.${dmResultSuffix(delivered)}`,
    });
  },
};

export const dmCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("dm")
    .setDescription("Send a private staff message to a user through Keystone.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addUserOption(o =>
      o.setName("user").setDescription("User to message").setRequired(true),
    )
    .addStringOption(o =>
      o.setName("message").setDescription("Message to send").setRequired(true).setMaxLength(1800),
    ),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const user = interaction.options.getUser("user", true);
    const message = interaction.options.getString("message", true);

    const delivered = await sendStaffDM(
      user,
      `**Message from ${interaction.guild.name} Staff**\n${message}`,
    );

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user.id,action:"dm",reason:message,outcome:delivered?"succeeded":"failed",dmDelivered:delivered});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0x78909c)
        .setTitle("Staff DM sent")
        .addFields(
          { name: "Recipient", value: `${user.tag} (${user.id})` },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
          { name: "Message", value: message },
          { name: "DM delivered", value: delivered ? "Yes" : "No" },
        )
        .setTimestamp(),
    );

    if (delivered) {
      await interaction.reply({
        content: `Message sent to ${user.tag}.`,
      });
    } else {
      await interaction.reply({
        content: `I could not DM ${user.tag}. They may have DMs disabled.`,
        ephemeral: true,
      });
    }
  },
};

export const purgeCommand: BotCommand = {
  data: new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete recent messages from this channel, optionally from one user.")
    .setDMPermission(false)
    .setDefaultMemberPermissions(null)
    .addIntegerOption(o =>
      o.setName("amount").setDescription("Number of recent messages to delete (1-100)").setRequired(true).setMinValue(1).setMaxValue(100),
    )
    .addUserOption(o =>
      o.setName("user").setDescription("Only delete recent messages from this user"),
    )
    .addStringOption(o =>
      o.setName("reason").setDescription("Why the messages are being removed").setMaxLength(1000),
    ),
  async execute(interaction) {
    if (!(await requireStaff(interaction)) || !interaction.inCachedGuild()) return;

    const channel = interaction.channel;
    if (
      !channel ||
      (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)
    ) {
      return void await interaction.reply({
        content: "This command can only be used in a standard server text channel.",
        ephemeral: true,
      });
    }

    const amount = interaction.options.getInteger("amount", true);
    const user = interaction.options.getUser("user");
    const reason = interaction.options.getString("reason") ?? "No reason provided.";

    await interaction.deferReply();

    const fetched = await channel.messages.fetch({ limit: 100 });
    const selected = fetched
      .filter(message => !message.pinned && (!user || message.author.id === user.id))
      .first(amount);

    const deleted = await channel.bulkDelete(selected, true);

    await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:user?.id,action:"purge",reason:reason + ' | Deleted: ' + deleted.size,outcome:"succeeded"});
    await sendLog(
      interaction.guild,
      "moderation",
      new EmbedBuilder()
        .setColor(0x78909c)
        .setTitle("Messages purged")
        .addFields(
          { name: "Channel", value: `${channel}` },
          { name: "Messages deleted", value: String(deleted.size) },
          { name: "Scope", value: user ? `${user.tag} (${user.id})` : "All recent messages" },
          { name: "Reason", value: reason },
          { name: "Moderator", value: `${interaction.user.tag} (${interaction.user.id})` },
        )
        .setTimestamp(),
    );

    await interaction.editReply(
      `Deleted **${deleted.size}** message(s)${user ? ` from ${user.tag}` : ""}.` +
      (deleted.size < amount
        ? " Some requested messages may have been too old for Discord bulk deletion or outside the 100 most recent messages."
        : ""),
    );
  },
};
