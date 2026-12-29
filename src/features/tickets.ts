import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type TextChannel,
} from "discord.js";
import { getGuildSettings, updateGuildSettings } from "../storage/settings.js";
import { sendLog } from "../lib/logging.js";
import { recordAction } from "./moderation-workflow.js";
import { getPolicy, memberHasScope } from "../lib/permissions.js";
import { readJson, updateJson } from "../storage/json-store.js";
import { assertCanOpenTicket } from "./ticket-restrictions.js";
import { collectTranscript, deliverTranscript } from "./ticket-transcript.js";

export const TICKET_OPEN_ID = "feral:ticket:open";
export const TICKET_CATEGORY_ID = "feral:ticket:category";
export const TICKET_CLOSE_ID = "feral:ticket:close";
export const TICKET_OWNER_ONLY_ID = "feral:ticket:owner-only";
export const TICKET_DELETE_ID = "feral:ticket:delete";
const CONFIRM_PREFIX = "feral:ticket:confirm:";
const CANCEL_PREFIX = "feral:ticket:cancel:";
const PRIVACY_CONFIRM_PREFIX = "feral:ticket:privacy-confirm:";
const PRIVACY_CANCEL_PREFIX = "feral:ticket:privacy-cancel:";
const pendingPrivacy = new Map<string,{channelId:string;userId:string;expires:number}>();
export const ticketLocks = new Set<string>();
const creationLocks = new Set<string>();
const duplicatePrefix = "feral:ticket:distinct:";
const ticketKinds:Record<string,TicketKind>={};
type ArchiveRecord = { messageId: string; messageIds?: string[]; destinationId: string; privateTicket: boolean; archivedAt: number };
type ArchiveRecords = Record<string, ArchiveRecord>;
const emptyArchives: ArchiveRecords = {};
export async function hasTicketArchive(channel: TextChannel): Promise<boolean> {
  return channel.topic?.includes("transcript:archived") === true || Boolean((await readJson("ticket-archives", emptyArchives))[channel.id]);
}
export async function ticketRoleIds(guild: Guild, settings: Awaited<ReturnType<typeof getGuildSettings>>): Promise<string[]> {
  const policy = await getPolicy(guild.id);
  const scoped = Object.entries(policy.roles).filter(([, scopes]) => scopes.some(s => s === "moderation.all" || (s.startsWith("tickets.") && s !== "tickets.configure" && s !== "tickets.owner.manage" && s !== "tickets.owner.admin-manage"))).map(([id]) => id);
  return [...new Set([...settings.tickets.staffRoleIds, ...scoped])].filter(id => id !== guild.id && guild.roles.cache.has(id));
}
export async function ticketAuthorized(member: GuildMember, settings: Awaited<ReturnType<typeof getGuildSettings>>, scope: "tickets.manage" | "tickets.members" | "tickets.delete"): Promise<boolean> {
  return settings.tickets.staffRoleIds.some(id => id !== member.guild.id && member.roles.cache.has(id)) || await memberHasScope(member, scope);
}
const pendingClose = new Map<string, { channelId: string; userId: string; expires: number }>();

type TicketKind = "game" | "server" | "creator" | "other";

const TICKET_KINDS: Record<
  TicketKind,
  {
    label: string;
    description: string;
    emoji: string;
    categoryName: string;
  }
> = {
  game: {
    label: "Game Issues",
    description: "Bugs, exploiters, purchases, progress, or gameplay issues",
    emoji: "🎮",
    categoryName: "game issues",
  },
  server: {
    label: "Server Support",
    description: "Verification, Discord issues, reports, or moderation help",
    emoji: "🛠️",
    categoryName: "server support",
  },
  creator: {
    label: "Creator & Business",
    description: "Content creators, partnerships, press, or business inquiries",
    emoji: "🎥",
    categoryName: "creator business",
  },
  other: {
    label: "Other",
    description: "Anything that does not fit the categories above",
    emoji: "📋",
    categoryName: "other",
  },
};

function safeName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28) || "member";
}

function normalizeCategoryName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function ticketOwnerId(channel: TextChannel): string | undefined {
  return channel.topic?.match(/owner:(\d+)/)?.[1];
}

function ticketNumber(channel: TextChannel): string | undefined {
  return channel.topic?.match(/number:(\d+)/)?.[1];
}

function isClosed(channel: TextChannel): boolean {
  return channel.topic?.includes("status:closed") ?? false;
}

function isOwnerOnly(channel: TextChannel): boolean {
  return channel.topic?.includes("privacy:owner-only") ?? false;
}

function buildTopic(
  ownerId: string,
  number: number,
  closed = false,
  ownerOnly = false,
): string {
  return `FERAL ticket owner:${ownerId} number:${number} status:${
    closed ? "closed" : "open"
  } privacy:${ownerOnly ? "owner-only" : "staff"}`;
}

// Repair only explicitly standard, open tickets. Never reopen a frozen or archived ticket.
export async function syncOpenTicketRole(guild: Guild, roleId: string, channelId?: string): Promise<{updated:number;unchanged:number;skipped:number;failed:number}> {
  const result={updated:0,unchanged:0,skipped:0,failed:0};
  const settings=await getGuildSettings(guild.id);
  if (!(await ticketRoleIds(guild,settings)).includes(roleId)) throw new Error("Role is not configured for standard ticket access.");
  const role=await guild.roles.fetch(roleId);
  if(!role||role.id===guild.id||role.managed) throw new Error("Choose a valid configured staff role.");
  const channels=channelId?[await guild.channels.fetch(channelId,{force:true})]:[...(await guild.channels.fetch()).values()];
  for(const candidate of channels){
    if(!candidate||candidate.type!==ChannelType.GuildText||!candidate.topic?.startsWith("FERAL ticket owner:"))continue;
    if(ticketLocks.has(candidate.id)){result.skipped++;continue;}
    ticketLocks.add(candidate.id);
    try{
      const channel=await candidate.fetch(true);
      const match=channel.topic?.match(/^FERAL ticket owner:(\d{17,20}) number:(\d+) status:open privacy:staff$/);
      if(!match||channel.name.startsWith("closed-")||await hasTicketArchive(channel)){result.skipped++;continue;}
      // A denied creator SendMessages bit signals a potentially interrupted closure.
      // Do not restore staff writing access on a ticket that may be being archived.
      const creatorOverwrite=channel.permissionOverwrites.cache.get(match[1]!);
      if(!creatorOverwrite||!creatorOverwrite.allow.has(PermissionFlagsBits.SendMessages)||creatorOverwrite.deny.has(PermissionFlagsBits.SendMessages)){result.skipped++;continue;}
      if(!channel.permissionOverwrites.cache.get(guild.id)?.deny.has(PermissionFlagsBits.ViewChannel)){result.skipped++;continue;}
      const existing=channel.permissionOverwrites.cache.get(roleId);
      const required=[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.ReadMessageHistory];
      if(existing?.allow.has(required)&&!existing.deny.any(required)){result.unchanged++;continue;}
      if(!(await ticketRoleIds(guild,await getGuildSettings(guild.id))).includes(roleId)){result.skipped++;continue;}
      await channel.permissionOverwrites.edit(role,{ViewChannel:true,SendMessages:true,ReadMessageHistory:true},{reason:"Synchronize configured Keystone ticket role"});
      result.updated++;
    }catch(error){result.failed++;console.warn("[tickets] role access sync failed",candidate.id,error instanceof Error?error.name:"error");}
    finally{ticketLocks.delete(candidate.id);}
  }
  return result;
}

function openControls(ownerOnly = false) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_CLOSE_ID)
        .setLabel("Close")
        .setStyle(ButtonStyle.Danger),

      new ButtonBuilder()
        .setCustomId(TICKET_OWNER_ONLY_ID)
        .setLabel(ownerOnly ? "Owner Only Enabled" : "Owner Only")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(ownerOnly),
    ),
  ];
}

function closedControls() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_DELETE_ID)
        .setLabel("Delete")
        .setStyle(ButtonStyle.Danger),
    ),
  ];
}

export function ticketPanelComponents() {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_OPEN_ID)
        .setLabel("Open a ticket")
        .setStyle(ButtonStyle.Primary),
    ),
  ];
}

function ticketCategoryPicker() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(TICKET_CATEGORY_ID)
    .setPlaceholder("What is your ticket about?")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      Object.entries(TICKET_KINDS).map(([value, config]) => ({
        label: config.label,
        description: config.description,
        emoji: config.emoji,
        value,
      })),
    );

  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ];
}

async function nextTicketNumber(guildId: string): Promise<number> {
  let number = 1;

  await updateGuildSettings(guildId, settings => {
    number = settings.tickets.nextNumber ?? 1;
    settings.tickets.nextNumber = number + 1;
  });

  return number;
}

function findCategoryForKind(
  guild: Guild,
  kind: TicketKind,
): string | undefined {
  const expected = TICKET_KINDS[kind].categoryName;

  const category = guild.channels.cache.find(channel => {
    if (channel.type !== ChannelType.GuildCategory) return false;

    return normalizeCategoryName(channel.name) === expected;
  });

  return category?.id;
}

async function createTicket(
  guild: Guild,
  member: GuildMember,
  kind: TicketKind,
): Promise<TextChannel> {
  const settings = await getGuildSettings(guild.id);

  const openCount=[...(await guild.channels.fetch()).values()].filter(c=>c?.type===ChannelType.GuildText&&c.topic?.startsWith("FERAL ticket owner:")&&ticketOwnerId(c)===member.id&&!isClosed(c)).length;
  if(openCount>=3)throw new Error("You already have three open tickets. Please resolve one or ask staff for assistance before opening another.");
  const categoryId = findCategoryForKind(guild, kind) ?? settings.tickets.categoryId;

  if (!categoryId) {
    throw new Error(
      `I could not find the Discord category for "${TICKET_KINDS[kind].label}". Please tell staff.`,
    );
  }

  const number = await nextTicketNumber(guild.id);
  const numberText = String(number).padStart(4, "0");

  const overwrites: any[] = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];

  for (const roleId of await ticketRoleIds(guild, settings)) {
    overwrites.push({
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }

  // Explicit bot access is necessary when @everyone is denied ViewChannel.
  overwrites.push({ id: guild.client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageMessages] });
  // The guild owner always retains access, including Owner Only tickets.
  overwrites.push({
    id: guild.ownerId,
    allow: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.ManageMessages,
    ],
  });

  await assertCanOpenTicket(guild.id, member.id);
  const channel = await guild.channels.create({
    name: `ticket-${numberText}-${safeName(member.user.username)}`,
    type: ChannelType.GuildText,
    parent: categoryId,
    topic: buildTopic(member.id, number),
    permissionOverwrites: overwrites,
  });

  await updateJson("ticket-kinds",ticketKinds,d=>{d[channel.id]=kind;});
  const ticketKind = TICKET_KINDS[kind];

  await channel.send({
    content: `${member}`,
    embeds: [
      new EmbedBuilder()
        .setColor(0x7f9a8c)
        .setTitle(`Ticket #${numberText}`)
        .setDescription(
          "Describe what you need help with. Staff will respond here when available.",
        )
        .addFields({
          name: "Ticket type",
          value: `${ticketKind.emoji} ${ticketKind.label}`,
        }),
    ],
    components: openControls(),
  });

  return channel;
}

const FREEZE_MASK = PermissionFlagsBits.SendMessages | PermissionFlagsBits.AddReactions | PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.CreatePrivateThreads | PermissionFlagsBits.SendMessagesInThreads;

// Replace the existing overwrites in one request rather than issuing a request per role/member.
// Preserve all unrelated allow/deny bits and skip an already-frozen ticket on retries.
async function freezeTicket(channel: TextChannel, botId: string, guildOwnerId: string): Promise<void> {
  let changed = false;
  const overwrites = [...channel.permissionOverwrites.cache.values()].map(overwrite => {
    const exempt = [botId,guildOwnerId,channel.guild.id].includes(overwrite.id);
    const allow = exempt ? overwrite.allow.bitfield : overwrite.allow.bitfield & ~FREEZE_MASK;
    const deny = exempt ? overwrite.deny.bitfield : overwrite.deny.bitfield | FREEZE_MASK;
    if (allow !== overwrite.allow.bitfield || deny !== overwrite.deny.bitfield) changed = true;
    return {id:overwrite.id,type:overwrite.type,allow,deny};
  });
  if (changed) await channel.permissionOverwrites.set(overwrites,"Freeze ticket participants before archiving");
}

// Explicit recovery for an interrupted pre-archive closure, never a closed/private ticket.
export async function recoverOpenTicket(guild:Guild, channelId:string, actorId:string):Promise<number>{
  if(ticketLocks.has(channelId)) throw new Error("A ticket operation is running. Do not recover it yet.");
  ticketLocks.add(channelId);
  try{
    const actor=await guild.members.fetch({user:actorId,force:true});
    if(actor.id!==guild.ownerId&&!actor.permissions.has(PermissionFlagsBits.Administrator))throw new Error("Administrator permission required.");
    const channel=await guild.channels.fetch(channelId,{force:true});
    if(!channel||channel.type!==ChannelType.GuildText)throw new Error("Choose a standard text ticket.");
    const match=channel.topic?.match(/^FERAL ticket owner:(\d{17,20}) number:(\d+) status:open privacy:staff$/);
    if(!match||channel.name.startsWith("closed-")||await hasTicketArchive(channel))throw new Error("Recovery refused: ticket is closed, confidential, archived or has nonstandard metadata.");
    const lockdowns=await readJson<Record<string,unknown>>("keystone-lockdowns",{});
    if(lockdowns[guild.id+":"+channelId])throw new Error("Recovery refused: a timed lockdown is recorded. Resolve that first.");
    const creator=channel.permissionOverwrites.cache.get(match[1]!);
    if(!creator||!creator.deny.has(FREEZE_MASK))throw new Error("No interrupted-closure freeze signature on the ticket creator. Use permission diagnostics to identify the actual denial.");
    if(!channel.permissionOverwrites.cache.get(guild.id)?.deny.has(PermissionFlagsBits.ViewChannel))throw new Error("Recovery refused: ticket privacy is not correctly configured.");
    const roles=new Set(await ticketRoleIds(guild,await getGuildSettings(guild.id)));
    // Only restore the frozen creator and configured staff overwrites. Never clear unrelated member denies.
    let restored=0;
    const changes=[...channel.permissionOverwrites.cache.values()].map(o=>{
      if((o.id!==match[1]&&!roles.has(o.id))||!o.deny.has(FREEZE_MASK))return {id:o.id,type:o.type,allow:o.allow.bitfield,deny:o.deny.bitfield};
      restored++;
      return {id:o.id,type:o.type,allow:o.allow.bitfield|PermissionFlagsBits.SendMessages,deny:o.deny.bitfield&~PermissionFlagsBits.SendMessages};
    });
    await recordAction(guild.id,{actorId,action:"ticket.recover-open.attempt",reason:"Channel ID: "+channelId,outcome:"succeeded"});
    await channel.permissionOverwrites.set(changes,"Administrator recovery of interrupted ticket closure");
    await recordAction(guild.id,{actorId,action:"ticket.recover-open",reason:"Channel ID: "+channelId+" | Restored overwrites: "+restored,outcome:"succeeded"});
    return restored;
  }finally{ticketLocks.delete(channelId);}
}

export function startTicketProgress(edit: (text: string) => Promise<unknown>, initial: string) {
  let current = initial, active = true, sending = false;
  const started = Date.now();
  const timer = setInterval(() => {
    if (!active || sending) return;
    sending = true;
    void edit("Ticket operation: "+current+". Elapsed: "+Math.floor((Date.now()-started)/1000)+"s. Do not retry while this operation is running.").catch(()=>undefined).finally(()=>{sending=false;});
  }, 5000);
  timer.unref();
  return {update: (stage:string)=>{current=stage;},stop:()=>{active=false;clearInterval(timer);}};
}

async function publishClosedMetadata(channel:TextChannel, ownerId:string, number:number, privateTicket:boolean):Promise<void> {
  const topic = buildTopic(ownerId,number,true,privateTicket)+" transcript:archived";
  const name = ("closed-"+channel.name.replace(/^(ticket|closed)-/,"")).slice(0,100);
  // A single channel edit avoids competing name and topic updates in Discord's rate-limit bucket.
  if(channel.topic!==topic || channel.name!==name) await channel.edit({topic,name});
}

async function transcript(channel: TextChannel): Promise<string> {
  return collectTranscript(async before => {
    const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
    return [...batch.values()];
  });
}

// Delegated private-ticket management never grants channel access or returns transcript data.
export async function manageOwnerOnlyTicket(guild: Guild, channelId: string, actorId: string, action: "close" | "delete", allowCreator = false, onProgress?: (stage:string)=>void): Promise<void> {
  if (ticketLocks.has(channelId)) throw new Error("Another ticket operation is in progress.");
  ticketLocks.add(channelId);
  let authorized = false;
  let auditStarted = false;
  let stage = "checking ticket and permissions";
  let deleted = false;
  const step = (next:string)=>{stage=next;console.info("[tickets]",action,channelId,next);onProgress?.(next);};
  step(stage);
  try {
    const actor = await guild.members.fetch({user:actorId, force:true});
    const channel = await guild.channels.fetch(channelId,{force:true});
    if (!channel || channel.type !== ChannelType.GuildText || !channel.topic?.startsWith("FERAL ticket owner:") || !isOwnerOnly(channel)) throw new Error("Not an available Owner Only ticket.");
    const ownerId = ticketOwnerId(channel), number = Number(ticketNumber(channel));
    if (!ownerId || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid ticket metadata.");
    authorized = await memberHasScope(actor,"tickets.owner.manage") || (allowCreator && action==="close" && actorId===ownerId);
    if (!authorized) throw new Error("Owner Only ticket management permission required.");
    step("checking archive receipt");
    let saved = (await readJson("ticket-archives",emptyArchives))[channelId];
    if (saved && !saved.privateTicket) throw new Error("Archive privacy mismatch. Contact the server owner.");
    if (action === "delete" && !isClosed(channel)) throw new Error("Ticket must be closed first.");
    step("recording authorized attempt");
    // Record the authorized attempt before any irreversible action; omit creator and content.
    await recordAction(guild.id,{actorId,action:"ticket.owner."+action+".attempt",reason:"Confidential ticket channel ID: "+channelId,outcome:"succeeded"});
    auditStarted = true;
    step("checking bot permissions");
    const bot = await guild.members.fetchMe();
    if ((action === "close" || !saved) && !channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks,PermissionFlagsBits.ManageChannels,PermissionFlagsBits.ManageRoles])) throw new Error("Keystone lacks required ticket permissions.");
    if (!saved) {
      step("freezing ticket participants");
      // Freeze the ticket before archiving. Never send private content to a staff log.
      await freezeTicket(channel,bot.id,guild.ownerId);
      step("generating private transcript");
      const body = await transcript(channel);
      step("sending transcript to server owner (check whether owner DMs are available)");
      const owner = await guild.fetchOwner();
      const delivery = await deliverTranscript(number, body, async ({name, data, part, total}) => {
        step(`sending transcript part ${part}/${total} to server owner`);
        return owner.send({
          content: `Confidential ticket #${number} transcript.` + (total > 1 ? ` Part ${part}/${total}.` : ""),
          files: [new AttachmentBuilder(data, {name})],
          allowedMentions: {parse: []},
        });
      });
      step("saving private archive receipt");
      const receipt = {...delivery,privateTicket:true,archivedAt:Date.now()};
      await updateJson("ticket-archives",emptyArchives,records=>{records[channelId]=receipt;});
      saved = receipt;
    }
    step("rechecking ticket and authorization");
    await channel.fetch(true);
    if (!isOwnerOnly(channel) || ticketOwnerId(channel)!==ownerId || Number(ticketNumber(channel))!==number) throw new Error("Ticket metadata changed.");
    const freshActor = await guild.members.fetch({user:actorId,force:true});
    if (!(await memberHasScope(freshActor,"tickets.owner.manage")) && !(allowCreator && actorId===ownerId)) throw new Error("Permission changed.");
    if (action === "delete") {
      if (!isClosed(channel) || !saved?.privateTicket) throw new Error("Closed ticket and verified private receipt required.");
      step("deleting archived ticket");
      await channel.delete("Confidential ticket deleted by "+actorId);
      deleted = true;
      await recordAction(guild.id,{actorId,action:"ticket.owner.delete",reason:"Confidential ticket channel ID: "+channelId,outcome:"succeeded"}).catch(()=>console.warn("[tickets] deletion audit completion failed",channelId));
      await updateJson("ticket-archives",emptyArchives,records=>{delete records[channelId];}).catch(()=>undefined);
      return;
    }
    step("publishing closed ticket controls");
    await publishClosedMetadata(channel,ownerId,number,true);
    step("publishing deletion button");
    const recent = await channel.messages.fetch({limit:100});
    const hasDelete = recent.some(m=>m.author.id===bot.id && m.components.some(row=>"components" in row && row.components.some(c=>"customId" in c && c.customId===TICKET_DELETE_ID)));
    if (!hasDelete) await channel.send({embeds:[new EmbedBuilder().setColor(0x8297ab).setTitle("Confidential ticket closed").setDescription("Transcript archived to server owner.").setTimestamp()],components:closedControls(),allowedMentions:{parse:[]}});
    step("removing old controls");
    for (const m of recent.values()) if (m.author.id===bot.id && m.components.some(row=>"components" in row && row.components.some(c=>"customId" in c && [TICKET_CLOSE_ID,TICKET_OWNER_ONLY_ID].includes(c.customId??"")))) await m.edit({components:[]}).catch(()=>undefined);
    await recordAction(guild.id,{actorId,action:"ticket.owner.close",reason:"Confidential ticket channel ID: "+channelId,outcome:"succeeded"});
  } catch(error) {
    if (authorized && auditStarted) await recordAction(guild.id,{actorId,action:"ticket.owner."+action,reason:"Confidential ticket channel ID: "+channelId+" | Operation did not complete",outcome:"failed"}).catch(()=>undefined);
    // Do not expose Discord API errors or ticket contents to delegates.
    console.warn("[tickets] private management failed",action,channelId,error instanceof Error?error.name:"error");
    if (deleted) return;
    throw new Error("Confidential ticket operation stopped while "+stage+". Ticket was not deleted. "+(stage.startsWith("sending transcript")?"The server owner must be able to receive Keystone DMs.":"Check ticket status and bot permissions, then retry."));
  } finally { ticketLocks.delete(channelId); }
}

async function overlappingTickets(guild:Guild,member:GuildMember,kind:TicketKind):Promise<TextChannel[]>{
 const kinds=await readJson("ticket-kinds",ticketKinds);
 const category=findCategoryForKind(guild,kind);
 const channels=await guild.channels.fetch();
 return [...channels.values()].filter((c):c is TextChannel=>Boolean(c&&c.type===ChannelType.GuildText&&c.topic?.startsWith("FERAL ticket owner:")&&ticketOwnerId(c)===member.id&&!isClosed(c)&&(kinds[c.id]?kinds[c.id]===kind:category?c.parentId===category:true)));
}
export function registerTicketInteractions(client: Client): void {
  client.on("interactionCreate", async interaction => {
    if (!interaction.inCachedGuild()) return;

    /*
     * OPEN BUTTON
     *
     * This no longer immediately creates a ticket.
     * It only shows the category selector.
     */
    if (
      interaction.isButton() &&
      interaction.customId === TICKET_OPEN_ID
    ) {
      await interaction.deferReply({ ephemeral: true });
      try { await assertCanOpenTicket(interaction.guildId, interaction.user.id); }
      catch (error) {
        await interaction.editReply({ content: error instanceof Error ? error.message : "Ticket access could not be verified. Please try again later.", components: [] });
        return;
      }
      await interaction.editReply({
        content: "What is your ticket about?",
        components: ticketCategoryPicker(),
      });

      return;
    }

    /*
     * CATEGORY SELECTOR
     *
     * Only new tickets pass through this path.
     * Existing ticket channels are not moved or modified.
     */
    if (
      (interaction.isStringSelectMenu() && interaction.customId === TICKET_CATEGORY_ID) ||
      (interaction.isButton() && interaction.customId.startsWith(duplicatePrefix))
    ) {
      const distinct=interaction.isButton();
      const parts=interaction.customId.split(":");
      if(distinct&&parts[4]!==interaction.user.id)return void await interaction.reply({content:"This confirmation belongs to another member.",ephemeral:true});
      const selected = (interaction.isStringSelectMenu()?interaction.values[0]:parts[3]) as TicketKind | undefined;

      if (!selected || !(selected in TICKET_KINDS)) {
        await interaction.reply({
          content: "That ticket category is not valid.",
          ephemeral: true,
        });

        return;
      }

      const member = interaction.member as GuildMember;

      const creationKey = `${interaction.guild.id}:${member.id}`;
      if (creationLocks.has(creationKey)) return void await interaction.reply({content:"Your ticket is already being created.",ephemeral:true});
      creationLocks.add(creationKey);
      try {
        if(distinct&&interaction.isButton())await interaction.deferUpdate();else await interaction.deferReply({ ephemeral: true });
        await assertCanOpenTicket(interaction.guildId, member.id);
        const settings=await getGuildSettings(interaction.guildId);
        if(settings.prevention.duplicateTickets&&!distinct){
          const existing=await overlappingTickets(interaction.guild,member,selected);
          if(existing.length){
            return void await interaction.editReply({content:`You already have an open ticket in this category: ${existing.slice(0,5).map(c=>`<#${c.id}>`).join(", ")}. Please use it if this is the same issue. If this is a separate issue, confirm below.`,components:[new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(duplicatePrefix+selected+":"+member.id).setLabel("Open separate issue").setStyle(ButtonStyle.Secondary))],allowedMentions:{parse:[]}});
          }
        }
        const channel = await createTicket(
          interaction.guild,
          member,
          selected,
        );

        await interaction.editReply({
          content: `Your ticket is ${channel}.`,
          components: [],
        });
      } catch (error) {
        await interaction.editReply({
          content:
            error instanceof Error
              ? error.message
              : "Could not create the ticket.",
          components: [],
        }).catch(() => undefined);
      } finally { creationLocks.delete(creationKey); }

      return;
    }

    /*
     * Everything below here is the existing ticket-management system.
     * It intentionally continues to work with old tickets.
     */
    if (!interaction.isButton()) return;

    const channel = interaction.channel;

    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      !channel.topic?.startsWith("FERAL ticket owner:")
    ) {
      return;
    }

    const ownerId = ticketOwnerId(channel);
    const number = Number(ticketNumber(channel) ?? "0");
    const settings = await getGuildSettings(interaction.guild.id);
    if (![TICKET_CLOSE_ID, TICKET_OWNER_ONLY_ID, TICKET_DELETE_ID].includes(interaction.customId) && !interaction.customId.startsWith(CONFIRM_PREFIX) && !interaction.customId.startsWith(CANCEL_PREFIX) && !interaction.customId.startsWith(PRIVACY_CONFIRM_PREFIX) && !interaction.customId.startsWith(PRIVACY_CANCEL_PREFIX)) return;
    const actor = await interaction.guild.members.fetch({user: interaction.user.id, force: true});
    const staff = await ticketAuthorized(actor, settings, "tickets.manage");

    if (interaction.customId === TICKET_OWNER_ONLY_ID) {
      if (!(await memberHasScope(actor,"moderation.all")) || isClosed(channel) || isOwnerOnly(channel) || ticketLocks.has(channel.id) || await hasTicketArchive(channel)) {
        return void await interaction.reply({content:"Only authorized moderators can enable Owner Only mode on an open, unarchived ticket.",ephemeral:true});
      }
      const token=crypto.randomUUID();
      pendingPrivacy.set(token,{channelId:channel.id,userId:interaction.user.id,expires:Date.now()+60_000});
      setTimeout(()=>pendingPrivacy.delete(token),60_000).unref();
      await interaction.reply({
        embeds:[new EmbedBuilder().setColor(0x8297ab).setTitle("Enable Owner Only mode?").setDescription("This option is reserved for sensitive matters that specifically require the server owner's involvement.\n\nEnabling it restricts ordinary staff access and may significantly increase response times due to the owner's limited availability. Discord administrators retain platform-level access, and authorized administrators may close or delete archived tickets. Private transcripts are sent only to the server owner.\n\nFor general support, player reports, moderation inquiries and bug reports, please retain standard ticket access.\n\nAre you sure you wish to proceed?")],
        components:[new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(PRIVACY_CONFIRM_PREFIX+token).setLabel("Enable Owner Only").setStyle(ButtonStyle.Danger),new ButtonBuilder().setCustomId(PRIVACY_CANCEL_PREFIX+token).setLabel("Cancel").setStyle(ButtonStyle.Secondary))],
        ephemeral:true
      });
      return;
    }
    if (interaction.customId.startsWith(PRIVACY_CONFIRM_PREFIX)||interaction.customId.startsWith(PRIVACY_CANCEL_PREFIX)) {
      const cancel=interaction.customId.startsWith(PRIVACY_CANCEL_PREFIX);
      const token=interaction.customId.slice((cancel?PRIVACY_CANCEL_PREFIX:PRIVACY_CONFIRM_PREFIX).length);
      const request=pendingPrivacy.get(token);
      if (!request||request.expires<Date.now()||request.channelId!==channel.id||request.userId!==interaction.user.id) {
        return void await interaction.reply({content:"This confirmation is expired or unauthorized. Press Owner Only again.",ephemeral:true});
      }
      pendingPrivacy.delete(token);
      if(cancel){await interaction.update({content:"Owner Only mode cancelled. Ticket access is unchanged.",embeds:[],components:[]});return;}
      if(ticketLocks.has(channel.id)){await interaction.update({content:"Another ticket operation is running. Try again after it finishes.",embeds:[],components:[]});return;}
      ticketLocks.add(channel.id);
      try {
        await interaction.update({content:"Updating ticket privacy…",embeds:[],components:[]});
        await channel.fetch(true);
        const currentOwner=ticketOwnerId(channel), currentNumber=Number(ticketNumber(channel));
        const freshActor=await interaction.guild.members.fetch({user:interaction.user.id,force:true});
        if(!currentOwner||!(await memberHasScope(freshActor,"moderation.all"))||!Number.isSafeInteger(currentNumber)||currentNumber<1||isClosed(channel)||isOwnerOnly(channel)||await hasTicketArchive(channel)) throw new Error("Ticket is not eligible for privacy change.");
        // Mark private first to keep all subsequent transcripts out of ordinary staff archives.
        await channel.setTopic(buildTopic(currentOwner,currentNumber,false,true));
        for(const overwrite of channel.permissionOverwrites.cache.values()){
          if([currentOwner,interaction.guild.ownerId,interaction.guild.members.me?.id,interaction.guild.roles.everyone.id].includes(overwrite.id))continue;
          await channel.permissionOverwrites.delete(overwrite.id);
        }
        await channel.permissionOverwrites.edit(interaction.guild.roles.everyone.id,{ViewChannel:false});
        await channel.permissionOverwrites.edit(interaction.guild.ownerId,{ViewChannel:true,SendMessages:true,ReadMessageHistory:true,ManageMessages:true});
        const bot=await interaction.guild.members.fetchMe();
        const recent=await channel.messages.fetch({limit:100});
        for(const message of recent.values()){
          if(message.author.id===bot.id&&message.components.some(row=>"components" in row&&row.components.some(component=>"customId" in component&&component.customId===TICKET_OWNER_ONLY_ID)))await message.edit({components:openControls(true)}).catch(()=>undefined);
        }
        await channel.send({embeds:[new EmbedBuilder().setColor(0x8297ab).setDescription("Owner Only mode enabled. Access is restricted to the ticket creator and server owner (Discord administrators retain platform-level access; authorized administrators can manage closure and deletion; transcripts go only to the server owner).")],allowedMentions:{parse:[]}});
        await recordAction(interaction.guild.id,{actorId:interaction.user.id,targetId:currentOwner,action:"ticket.owner-only",reason:"Owner Only enabled for ticket #"+currentNumber,outcome:"succeeded",incident:channel.id});
        await interaction.editReply("Owner Only mode enabled.").catch(()=>undefined);
      } catch(error) {
        console.error("[tickets] privacy change failed",error);
        await interaction.editReply("Privacy change failed or is incomplete. Contact the server owner.").catch(()=>undefined);
      } finally {ticketLocks.delete(channel.id);}
      return;
    }

    let privateTicket = isOwnerOnly(channel);
    const ownerManager = privateTicket && await memberHasScope(actor,"tickets.owner.manage");
    const canClose = interaction.user.id === ownerId || (privateTicket ? ownerManager : staff);
    const canDelete = privateTicket ? ownerManager : await ticketAuthorized(actor, settings, "tickets.delete");
    const deny = (content: string) => interaction.reply({ content, ephemeral: true });
    if (interaction.customId === TICKET_CLOSE_ID) {
      if (!canClose) { await deny("You do not have permission to close this ticket."); return; }
      if (!ownerId || !/^\d{17,20}$/.test(ownerId) || !Number.isSafeInteger(number) || number < 1) { await deny("Ticket metadata is missing or invalid. Ask the server owner to check the channel topic; no ticket data was changed."); return; }
      if (ticketLocks.has(channel.id)) { await deny("Another ticket operation is already running. Do not press Close again until it finishes."); return; }
      if (isClosed(channel) && !await hasTicketArchive(channel)) { await deny("This ticket is marked closed but has no verified archive. Ask the server owner to review it before deletion."); return; }
      const token = crypto.randomUUID();
      pendingClose.set(token, { channelId: channel.id, userId: interaction.user.id, expires: Date.now() + 60_000 });
      setTimeout(() => pendingClose.delete(token), 60_000).unref();
      await interaction.reply({
        content: "Are you sure you want to close this ticket? A transcript will be archived before closure.",
        ephemeral: true,
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(CONFIRM_PREFIX + token).setLabel("Close").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(CANCEL_PREFIX + token).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        )],
      });
      return;
    }
    if (interaction.customId.startsWith(CONFIRM_PREFIX) || interaction.customId.startsWith(CANCEL_PREFIX)) {
      const cancel = interaction.customId.startsWith(CANCEL_PREFIX);
      const token = interaction.customId.slice((cancel ? CANCEL_PREFIX : CONFIRM_PREFIX).length);
      const request = pendingClose.get(token);
      if (!request || request.expires < Date.now() || request.channelId !== channel.id || request.userId !== interaction.user.id || !canClose) {
        await deny("This confirmation is expired or unauthorized. Press Close again.");
        return;
      }
      pendingClose.delete(token);
      if (cancel) {
        await interaction.update({ content: "Closure cancelled.", components: [] });
        return;
      }
      // Confirm against current Discord metadata, not the possibly stale interaction cache.
      await interaction.update({content:"Checking ticket status…",components:[]});
      try { await channel.fetch(true); }
      catch { await interaction.editReply("Could not refresh ticket status. No changes made; press Close to retry."); return; }
      const freshOwnerId = ticketOwnerId(channel), freshNumber = Number(ticketNumber(channel));
      if (!freshOwnerId || !/^\d{17,20}$/.test(freshOwnerId) || !Number.isSafeInteger(freshNumber) || freshNumber < 1) {
        await interaction.editReply("Ticket metadata is missing or invalid. Ask the server owner to check the channel topic. No changes made."); return;
      }
      if (freshOwnerId !== ownerId || freshNumber !== number) {
        await interaction.editReply("Ticket metadata changed. Press Close again to confirm the current ticket."); return;
      }
      privateTicket = isOwnerOnly(channel);
      const freshActor = await interaction.guild.members.fetch({user:interaction.user.id,force:true});
      const authorized = interaction.user.id === freshOwnerId || (privateTicket ? await memberHasScope(freshActor,"tickets.owner.manage") : await ticketAuthorized(freshActor,await getGuildSettings(interaction.guild.id),"tickets.manage"));
      if (!authorized) { await interaction.editReply("Your permission to close this ticket has changed."); return; }
      if (isClosed(channel) && !await hasTicketArchive(channel)) { await interaction.editReply("Ticket is marked closed but has no verified archive. Contact the server owner before deleting it."); return; }
      if (ticketLocks.has(channel.id)) { await interaction.editReply("Another closure, privacy change or deletion is already running for this ticket. No duplicate operation was started."); return; }
      if (privateTicket) {
        await interaction.editReply({content:"Closing confidential ticket…",components:[]});
        const progress=startTicketProgress(text=>interaction.editReply(text),"checking confidential ticket");
        try { await manageOwnerOnlyTicket(interaction.guild,channel.id,interaction.user.id,"close",true,progress.update); progress.stop(); await interaction.editReply("Ticket closed. Transcript archived to server owner."); }
        catch (error) { progress.stop(); await interaction.editReply(error instanceof Error ? error.message : "Closure failed. Ticket was not deleted.").catch(()=>undefined); }
        finally {progress.stop();}
        return;
      }
      ticketLocks.add(channel.id);
      let stage = "acknowledging confirmation";
      const progress=startTicketProgress(text=>interaction.editReply(text),stage);
      const step=(next:string)=>{stage=next;progress.update(next);console.info("[tickets] close",channel.id,next);};
      try {
        await interaction.editReply({ content: "Closing ticket…", components: [] });
        step("refreshing ticket authorization");
        await channel.fetch(true);
        privateTicket = isOwnerOnly(channel);
        if (privateTicket) throw new Error("Ticket is now Owner Only. Retry through the private ticket flow.");
        if (ticketOwnerId(channel)!==freshOwnerId || Number(ticketNumber(channel))!==freshNumber) throw new Error("Ticket metadata changed.");
        const finalActor=await interaction.guild.members.fetch({user:interaction.user.id,force:true});
        if (interaction.user.id!==freshOwnerId && !await ticketAuthorized(finalActor,await getGuildSettings(interaction.guild.id),"tickets.manage")) throw new Error("Permission changed.");
        step("checking archive state");
        const saved = (await readJson("ticket-archives", emptyArchives))[channel.id];
        if (saved && saved.privateTicket !== privateTicket) throw new Error("Archive privacy mismatch.");
        step("checking bot permissions");
        const bot = await interaction.guild.members.fetchMe();
        const perms = channel.permissionsFor(bot);
        if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles])) throw new Error("Bot lacks required channel permissions.");
        if (!saved && !channel.topic?.includes("transcript:archived")) {
          step("checking transcript destination");
          const archive = privateTicket ? null : settings.logs.tickets ? await interaction.guild.channels.fetch(settings.logs.tickets) : null;
          if (!privateTicket && (!archive?.isSendable() || archive.id === channel.id)) throw new Error("Ticket archive is unavailable.");
          step("freezing ticket participants");
          await freezeTicket(channel,bot.id,interaction.guild.ownerId);
          step("generating transcript");
          const body = await transcript(channel);
          step("delivering transcript");
          const delivery = await deliverTranscript(number, body, async ({name, data, part, total}) => {
            step(`delivering transcript part ${part}/${total}`);
            return (archive as TextChannel).send({
              content: `Ticket #${number} transcript. Closed by ${interaction.user.id}.` + (total > 1 ? ` Part ${part}/${total}.` : ""),
              files: [new AttachmentBuilder(data, {name})],
              allowedMentions: {parse: []},
            });
          });
          step("persisting archive receipt");
          await updateJson("ticket-archives", emptyArchives, records => {
            records[channel.id] = { ...delivery, privateTicket, archivedAt: Date.now() };
          });
        }
        step("updating ticket status");
        await publishClosedMetadata(channel,freshOwnerId,freshNumber,privateTicket);
        step("publishing deletion controls");
        const recent = await channel.messages.fetch({limit: 100});
        const existing = recent.find(m => m.author.id === bot.id && m.components.some(row => "components" in row && row.components.some(component => "customId" in component && component.customId === TICKET_DELETE_ID)));
        if (!existing) await channel.send({
          embeds: [new EmbedBuilder().setColor(0x8297ab).setTitle(`Ticket #${String(number).padStart(4,"0")} closed`).setDescription(`Closed by ${interaction.user}. Transcript archived.`).setTimestamp()],
          components: closedControls(), allowedMentions: { parse: [] },
        });
        for (const message of recent.values()) {
          if (message.author.id === bot.id && message.components.some(row => "components" in row && row.components.some(component => "customId" in component && [TICKET_CLOSE_ID,TICKET_OWNER_ONLY_ID].includes(component.customId ?? "")))) await message.edit({components: []}).catch(error => console.warn("[tickets] old controls cleanup failed", error));
        }
        progress.stop();
        await interaction.editReply("Ticket closed. Transcript archived.").catch(() => undefined);
        console.info("[tickets] closed", channel.id, interaction.user.id);
      } catch (error) {
        progress.stop();
        console.error("[tickets] closure failed at " + stage, error);
        await interaction.editReply("Closure stopped at: " + stage + ". Ticket was not deleted. Press Close again to retry; contact the server owner if it persists.").catch(() => undefined);
      } finally {
        progress.stop();
        ticketLocks.delete(channel.id);
      }
      return;
    }
    if (interaction.customId === TICKET_DELETE_ID) {
      if (!canDelete || !isClosed(channel) || ticketLocks.has(channel.id)) {
        await deny("Only authorized staff may delete a closed ticket (explicit owner-only management scope required for Owner Only tickets).");
        return;
      }
      if (privateTicket) {
        await interaction.reply({content:"Deleting confidential ticket…",ephemeral:true});
        const progress=startTicketProgress(text=>interaction.editReply(text),"checking confidential ticket");
        try { await manageOwnerOnlyTicket(interaction.guild,channel.id,interaction.user.id,"delete",false,progress.update); progress.stop(); await interaction.editReply("Ticket deleted.").catch(()=>undefined); }
        catch (error) { progress.stop(); await interaction.editReply(error instanceof Error ? error.message : "Deletion failed. Ticket was not deleted.").catch(()=>undefined); }
        finally {progress.stop();}
        return;
      }
      if (!await hasTicketArchive(channel)) {
        await deny("This legacy ticket has no verified transcript marker. Export its transcript and ask the server owner to review it before manual deletion.");
        return;
      }
      if (ticketLocks.has(channel.id)) return void await deny("Another ticket operation is in progress.");
      ticketLocks.add(channel.id);
      try {
        await interaction.reply({ content: "Deleting ticket…", ephemeral: true });
        await channel.fetch(true);
        if (!isClosed(channel) || isOwnerOnly(channel)) throw new Error("Ticket deletion is no longer authorized.");
        if (!privateTicket) await sendLog(interaction.guild, "tickets", new EmbedBuilder().setColor(0xc45c5c).setTitle("Ticket deleted").setDescription(`${interaction.user} deleted ${channel.name}.`).setTimestamp());
        await channel.delete(`Ticket deleted by ${interaction.user.tag}`);
        await updateJson("ticket-archives", emptyArchives, records => { delete records[channel.id]; }).catch(error => console.warn("[tickets] receipt cleanup failed", error));
      } catch (error) {
        console.error("[tickets] deletion failed", error);
        await interaction.editReply("Could not delete the ticket. Check my permissions.").catch(() => undefined);
      } finally {
        ticketLocks.delete(channel.id);
      }
    }
  });
}
