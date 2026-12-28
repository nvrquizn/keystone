# Verification role guard

Keystone enforces the existing FERAL verification roles in `GUILD_ID` without changing the Bloxlink verification workflow. The server must have exactly one role named `Verified` and one named `Unverified` (case-insensitive). Keystone must have Manage Roles and be above the Unverified role. Neither role should be configured as a self-role, level tier, or automatic mapping target; let Bloxlink manage Verified and Keystone reconcile Unverified.

- Human members without Verified receive Unverified, including members who join or lose Verified and members whose Unverified is manually removed.
- Human members with Verified have Unverified removed even if Bloxlink does not remove it itself.
- Bots are exempt. Keystone never grants or removes Verified and never changes unrelated roles.
- The guard trusts possession of Verified, not the identity of the role-granting actor. A manual Verified grant is therefore also treated as verified; restrict assignment of that role to Bloxlink/trusted administrators in Discord.
- Startup and 15-minute reconciliation sweeps handle existing members and missed events. Member join/update events handle ordinary changes immediately, subject to Discord's API delivery and rate limits.
- Missing, duplicate or unmanageable verification roles disable edits rather than guessing; errors and sweep totals appear in runtime logs. The feature does not change channel permissions or Bloxlink's role configuration.
