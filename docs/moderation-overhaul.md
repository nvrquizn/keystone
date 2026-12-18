# Moderation overhaul

## Evidence
`/warn`, `/timeout`, `/kick`, `/ban` and `/softban` accept optional evidence, evidence-2 and evidence-3 Discord uploads. The combined limit is 10 MiB per command. Attachments are downloaded before the punishment, stored under DATA_DIR/case-evidence by guild and audit case ID, and included in the member notification. If upload to the member fails, Keystone attempts a text-only notification and reports incomplete delivery. Redact private information and identifying reporter details before supplying evidence. Use `/case evidence-add` for staff-only evidence, which is not sent to the member. Do not upload sensitive or prohibited content.

`/case view id:<case ID or warning record ID>` lists archived evidence; `/case evidence id:<ID> index:<number>` returns one file privately. Each case supports up to 30 archived files. Original attachment links are not relied on for later retrieval. Evidence is copied to the configured moderation log only if @everyone cannot view it; ensure that channel is actually restricted to staff. Evidence is stored on the existing data volume and requires backup/retention management with other moderation data.

Successful disciplinary confirmations are visible in the invoking channel and include username and user ID. Errors and private record views may remain private. Use staff channels for moderation commands.

## ContentGuard
- `/contentguard exempt-role rule:heading role:Developer enabled:true`
- `/contentguard exempt-channel rule:heading channel:#announcements enabled:true`
- `/contentguard rate-set channel:#general media:gif count:10 seconds:30`
- `/contentguard rate-remove channel:#general media:gif`
- `/contentguard status`

Role and channel exemptions can be toggled independently for headings, text walls, GIF role gates, blocked terms, spam and each media-rate rule. Existing Manage Messages exemptions are retained. Announcement-type channels automatically allow headings. Existing GIF and text-wall configuration remains unchanged. No media limits are enabled automatically.

Media rate limits count accepted items across users per channel over a rolling window. An attachment also counts against the generic attachment limit. A limit configured on a forum or parent channel applies independently to its threads unless a more specific limit overrides it. The excess message is deleted after delivery; rejected attempts do not extend the window. Rate counters are in memory and restart with the bot. Routine filtering notices expire after 15 seconds. Heading notices retain the existing 10-second edit grace period.

## Tickets
Only authorized moderation staff (moderation.all scope or existing native fallback) can enable Owner Only mode. The initiating moderator and original ticket creator are distinct, and the actor's permissions are rechecked at confirmation. The ticket creator retains access; existing confidential archive and management permissions are retained.
