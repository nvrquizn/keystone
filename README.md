# FERAL Bot — Keystone v0.3.1

A neutral, utility-first Discord bot for the FERAL community

## Included

- Moderation: `/warn`, `/timeout`, `/kick`, `/ban`
- Private staff notes: `/notes add|list|remove`
- Basic custom automod: blocked terms + message-rate spam protection
- Tickets: configurable category/staff role, panel button, close button, text transcript logging
- Leveling: text XP, reaction XP, voice XP, 1.5× activity XP for active server boosters (rounded to whole XP; existing anti-farming rules and text XP cap still apply), configurable tier roles, `/level view`, `/level list`, and `/leaderboard`
- Media gating: `/setup media` restricts attachments/embeds/external emoji/stickers until a configured level tier
- Sticky messages: `/sticky set|remove|show`
- Custom embeds: `/embed`
- Logs: join/leave, role changes, reactions, moderation, tickets, invite usage
- Invite tracking
- Reminders: `/remindme`
- Stopwatch: `/stopwatch start|pause|resume|lap|status|stop|reset`
- Utilities: `/userinfo`, `/serverinfo`, `/rolemembers`, `/whohas`, `/ping`, `/help`
- Self-role select panels and automatic role-to-role mappings
- JSON persistence designed for a Railway volume at `/app/data`
