import type { ContextRule, RuleMode } from "../features/prevention-core.js";
export type LogKind = "cases" | "general" | "moderation" | "tickets" | "joinLeave" | "messages" | "members" | "channels" | "roles" | "voice" | "server" | "reactions" | "invites";

export interface LevelTier {
  level: number;
  roleId: string;
  name: string;
  unlocks?: string;
}

export interface RoleMapping {
  triggerRoleId: string;
  targetRoleId: string;
  removeWithTrigger: boolean;
}

export interface ForumGuardSettings {
  enabled: boolean;
  forumChannelId?: string;
  logChannelId?: string;
  publicDuplicateReminder: boolean;
  publicBumpReminder: boolean;
}

export interface LfgSettings {
  enabled: boolean;
  channelId?: string;
  deleteOffTopic: boolean;
}

export interface GuildSettings {
  forumGuard: ForumGuardSettings;
  lfg: LfgSettings;
  logs: Partial<Record<LogKind, string>>;
  caseLogEnabledAt?: number;
  prevention: {
    reportsChannelId?: string;
    flagsChannelId?: string;
    contextChannels: string[];
    viewerRoles: Record<string, string[]>;
    modes: Partial<Record<ContextRule | "blocked-term" | "spam", RuleMode>>;
    adaptive: Record<string, {thresholds: number[]}>;
    duplicateTickets: boolean;
    consolidateLogs: boolean;
  };
  tickets: {
    categoryId?: string;
    staffRoleIds: string[];
    nextNumber?: number;
  };
  leveling: {
    enabled: boolean;
    cooldownSeconds: number;
    xpMin: number;
    xpMax: number;
    tiers: LevelTier[];
    announcementChannelId?: string;
  };
  media: Record<string, { unlockLevel: number }>;
  selfRoles: string[];
  roleMappings: RoleMapping[];
  automod: {
    enabled: boolean;
    inviteLinks: boolean;
    blockedTerms: string[];
    spamWindowSeconds: number;
    spamMessageCount: number;
  };
}

export interface SettingsFile {
  guilds: Record<string, GuildSettings>;
}

export const DEFAULT_GUILD_SETTINGS: GuildSettings = {
  logs: {},
  prevention: { modes: {}, contextChannels: [], viewerRoles: {}, adaptive: {}, duplicateTickets: true, consolidateLogs: true },
  forumGuard: { enabled: false, publicDuplicateReminder: false, publicBumpReminder: true },
  lfg: { enabled: false, deleteOffTopic: false },
  tickets: { staffRoleIds: [] },
  leveling: {
    enabled: false,
    cooldownSeconds: 60,
    xpMin: 8,
    xpMax: 15,
    tiers: [],
  },
  media: {},
  selfRoles: [],
  roleMappings: [],
  automod: { enabled: false, inviteLinks: true, blockedTerms: [], spamWindowSeconds: 8, spamMessageCount: 6 },
};

export const DEFAULT_SETTINGS: SettingsFile = { guilds: {} };

export interface LevelRecord {
  xp: number;
  level: number;
  lastXpAt?: number; // legacy field retained for compatibility
  messageXpWindow?: Array<{ at: number; amount: number }>;
  recentMessages?: Array<{ signature: string; at: number }>;
  lastReactionXpAt?: number;
  reactionDay?: string;
  reactionAwardsToday?: number; // legacy field retained for compatibility
  reactedMessages?: Record<string, number>;
  weekKey?: string;
  weeklyXp?: number;
}
export interface LevelsFile { guilds: Record<string, Record<string, LevelRecord>>; }
export const DEFAULT_LEVELS: LevelsFile = { guilds: {} };

export interface StickyRecord {
  channelId: string;
  messageId?: string;
  content?: string;
  title?: string;
  color?: string;
}
export interface StickiesFile { guilds: Record<string, Record<string, StickyRecord>>; }
export const DEFAULT_STICKIES: StickiesFile = { guilds: {} };

export interface ModNote {
  id: string;
  userId: string;
  moderatorId: string;
  text: string;
  createdAt: number;
  kind: "note" | "warning";
}
export interface ModNotesFile { guilds: Record<string, ModNote[]>; }
export const DEFAULT_MODNOTES: ModNotesFile = { guilds: {} };

export interface ReminderRecord {
  id: string;
  userId: string;
  channelId: string;
  text: string;
  dueAt: number;
}
export interface RemindersFile { reminders: ReminderRecord[]; }
export const DEFAULT_REMINDERS: RemindersFile = { reminders: [] };
