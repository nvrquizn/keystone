# Personal keyword alerts

Each profile is enabled independently by its recipient environment variable. Recipients must be opted-in Discord members of the configured `GUILD_ID`.

- `KEYSTONE_PERSONAL_ALERT_USER_ID`: existing primary keyword profile.
- `KEYSTONE_PERSONAL_ALERT_T6_USER_ID`: T6, T6btw, T6washere, and underscore variants. Case-insensitive, whole-word matching; plain T6 can also match references to the T6 tier. Does not include the primary user's keywords.

- Primary alerts match Sak, Sakhmet, Morg, Morghul, Morgul, admin, administrator, mod, moderator, staff, staffs, staffer and staffers (case-insensitive, including plural staff titles and one-edit/adjacent-transposition variants of the distinctive longer names). Phrases such as staff member and staff team match the whole word staff. Direct Discord @mentions alone never trigger an alert; a message containing a matching text keyword can still trigger one. The same message produces one alert even if multiple words match.
- Alerts include the sender, channel, keywords, a message excerpt and a jump link. Ordinary messages and newly matching edits are batched; bot/webhook messages, the recipient's own messages, tickets, private threads and configured logs/report destinations are excluded. Access is checked at capture and delivery. Pending alerts are in memory, expire after 24 hours, and retry after DM failures. A restart can lose pending alerts.
- This feature only delivers private DMs; it does not schedule public pings or track the recipient’s inactivity.
- Each recipient has a separate pending queue, deduplication and retry state. To disable one profile, remove or clear its recipient environment variable and redeploy.
