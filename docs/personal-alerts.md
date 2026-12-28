# Personal keyword alerts

Enabled only when `KEYSTONE_PERSONAL_ALERT_USER_ID` is configured for the bot service. This must be an opted-in Discord member of the configured `GUILD_ID`; leave it unset to disable keyword alerts.

- Alerts match Sak, Sakhmet, Morg, Morghul, Morgul, admin, administrator, mod, moderator, staff, staffs, staffer and staffers (case-insensitive, including plural staff titles and one-edit/adjacent-transposition variants of the distinctive longer names). Phrases such as staff member and staff team match the whole word staff. Direct user mentions also match. The same message produces one alert even if multiple words match.
- Alerts include the sender, channel, keywords, a message excerpt and a jump link. Ordinary messages and newly matching edits are batched; bot/webhook messages, the recipient's own messages, tickets, private threads and configured logs/report destinations are excluded. Access is checked at capture and delivery. Pending alerts are in memory, expire after 24 hours, and retry after DM failures. A restart can lose pending alerts.
- This feature only delivers private DMs; it does not schedule public pings or track the recipient’s inactivity.
- To disable, remove or clear the alert recipient environment variable and redeploy.
