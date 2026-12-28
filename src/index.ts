import { registerStaffHelpNotices } from "./features/staff-help-notices.js";
import { registerPersonalAlerts } from "./features/personal-alerts.js";
import { registerPrevention } from "./features/prevention.js";
import { registerReports } from "./features/reports.js";
import { registerCaseLogWorker } from "./features/case-log.js";
import { registerAppealPortal } from "./features/appeal-portal.js";
import { moderationLocks } from "./features/appeals.js";
import { registerEventWorker, registerAvailabilityMentionNotices } from "./commands/staff-events.js";
import { registerWarningWorker, getAudit } from "./features/moderation-workflow.js";
import { hasScope } from "./lib/permissions.js";

import { registerContentGuard } from "./commands/contentguard.js";
import { registerLockdownRecovery } from "./commands/lockdown.js";
import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
} from "discord.js";
import { commandMap, commandRegistrationData } from "./commands/index.js";
import { config } from "./config.js";
import { registerStickyEvents } from "./features/stickies.js";
import { registerReminderWorker } from "./features/reminders.js";
import { registerLeveling } from "./features/leveling.js";
import { registerTicketInteractions } from "./features/tickets.js";
import { registerAutomod } from "./features/automod.js";
import { registerForumGuard } from "./features/forumguard.js";
import { registerForumRestrictionWorker } from "./features/forum-restrictions.js";
import { registerLfgThreads } from "./features/lfg.js";
import { registerGiveaways } from "./features/giveaways.js";
import { registerLogEvents } from "./events/logs.js";
import { registerInviteTracking } from "./events/invites.js";
import { registerSelfRoleInteractions } from "./features/selfroles.js";
import { registerRoleMappings } from "./features/role-mapping.js";
import { registerVerificationGuard } from "./features/verification-guard.js";
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
});
registerStickyEvents(client);
registerLeveling(client);
registerTicketInteractions(client);
registerAutomod(client);
registerPrevention(client);
registerPersonalAlerts(client, config.GUILD_ID);
registerReports(client);
registerForumGuard(client);
registerForumRestrictionWorker(client);
registerLfgThreads(client);
registerGiveaways(client);
registerLogEvents(client);
registerInviteTracking(client);
registerSelfRoleInteractions(client);
registerRoleMappings(client);
registerVerificationGuard(client, config.GUILD_ID);
registerReminderWorker(client);
registerWarningWorker(client);
registerCaseLogWorker(client);
registerEventWorker(client);
registerAvailabilityMentionNotices(client);
registerStaffHelpNotices(client, config.GUILD_ID);
registerAppealPortal(client);

client.once(Events.ClientReady, readyClient => {
  readyClient.user.setActivity("FERAL", { type: ActivityType.Watching });
  console.log(`Keystone online as ${readyClient.user.tag}.`);
  void (async () => {
    try {
      const guild = await readyClient.guilds.fetch(config.GUILD_ID);
      const existing = await guild.commands.fetch();
      const expected = commandRegistrationData();
      const missing = expected.filter(command => !existing.some(registered => registered.name === command.name));
      console.log(`[commands] Guild ${guild.id}: ${existing.size} registered; missing: ${missing.map(command => command.name).join(", ") || "none"}.`);
      // Update the same guild command registry managed by commands:deploy.ts.
      // This also synchronizes permission metadata after permission changes.
      const rest = new REST({ version: "10" }).setToken(config.DISCORD_TOKEN);
      await rest.put(Routes.applicationGuildCommands(config.CLIENT_ID, guild.id), { body: expected });
      const after = await guild.commands.fetch();
      console.log(`[commands] Discord confirmed ${after.size} guild commands; forumguard: ${after.some(c => c.name === "forumguard") ? "registered" : "MISSING"}.`);
    } catch (error) {
      console.error("[commands] Guild slash-command registration failed:", error);
    }
  })();
});

client.on(Events.InteractionCreate, async interaction => {
  if (interaction.isAutocomplete()) {
    const command = commandMap.get(interaction.commandName);
    if (!command?.autocomplete) return;
    try {
      await command.autocomplete(interaction);
    } catch (error) {
      console.error(`Autocomplete failed: ${interaction.commandName}`, error);
      if (!interaction.responded) await interaction.respond([]);
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  const command = commandMap.get(interaction.commandName);
  if (!command) {
    await interaction.reply({ content: "Command not found.", flags: MessageFlags.Ephemeral });
    return;
  }
  let lock: string | undefined;
  try {
    const action = interaction.commandName;
    if (interaction.inCachedGuild() && ["warn","unwarn","kick","timeout","ban","unban","softban"].includes(action)) {
      if (!(await hasScope(interaction,"moderation.all"))) { await interaction.reply({content:"Moderator permission required.",flags:MessageFlags.Ephemeral}); return; }
      const target = action === "unban" ? interaction.options.getString("user-id") : interaction.options.getUser("user")?.id;
      if (target) {
        const key=interaction.guildId+":"+target;
        if (moderationLocks.has(key)) { await interaction.reply({content:"Another moderation action is already in progress for this member. Review their history before retrying.",flags:MessageFlags.Ephemeral}); return; }
        moderationLocks.add(key); lock=key;
        const incident=["warn","kick","timeout","ban","softban"].includes(action)?interaction.options.getString("incident")?.trim():undefined;
        if (incident && (await getAudit(interaction.guildId)).some(a=>a.targetId===target&&a.incident?.trim()===incident&&a.action===(action==="warn"?"warning":action)&&a.outcome==="succeeded")) { await interaction.reply({content:"This action is already recorded for that incident. Check /history before proceeding.",flags:MessageFlags.Ephemeral}); return; }
      }
    }
    await command.execute(interaction);
  } catch (error) {
    console.error(`Command failed: ${interaction.commandName}`, error);
    const response = { content: "Something went wrong while running that command.", flags: MessageFlags.Ephemeral } as const;
    if (interaction.replied || interaction.deferred) await interaction.followUp(response);
    else await interaction.reply(response);
  } finally { if (lock) moderationLocks.delete(lock); }
});

client.on(Events.Error, error => console.error("Discord client error:", error));
await registerLockdownRecovery(client);
registerContentGuard(client);
client.login(config.DISCORD_TOKEN);
