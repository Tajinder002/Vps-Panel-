# Discord VPS bot

The panel starts the bot in the same Node.js process after an administrator enables it. Run one panel worker. The new settings start disabled and use a separate encrypted token from authentication. Keep ENCRYPTION_KEY stable. Back up the database and configuration before updating. Run npm ci in the panel directory and restart the panel.

## First connection

1. Create a dedicated application in the Discord Developer Portal. Keep the bot token private. Link your Discord account to your panel administrator account in Account Settings.
2. Open Admin → Discord Bot over HTTPS. Paste the token, click Check Bot, invite the bot and refresh servers. Use a dedicated bot because commands with matching names in the selected server will be updated.
3. Select a server. Optionally choose the linked main admin ID, an additional admin role and a staff-only log channel. Use your public HTTPS panel origin. Select Save & Connect. Allow time for command synchronization.
4. Grant the bot View Channel, Send Messages, Embed Links and Read Message History in the channels you select. Role syncing additionally needs Manage Roles above the target roles. Avoid granting the bot Administrator. In Advanced settings choose the alert, renewal, security, offline and live status channels. Configure the embed color, brand, expiry reminders and optional daily backups.
5. Test /ping and /stock. Use /invite with a linked customer to send private controls. Customers must allow DMs. Never post a password or bot token in a channel.

## Access

Every guild slash command requires Discord Administrator. Management actions require a linked active panel admin with the configured role if set, or the linked main admin. Selected /admin actions can be delegated to linked Discord administrators through the configured staff role or /admin-add. Only the configured main admin can add or remove individual staff. Check allowed staff actions in Advanced settings. /admin-list shows direct assignments.

Customers receive Manage VPS, Plans and Shared stats buttons by DM. Controls verify the linked owner and give private status, power actions, network details, renewal requests, order and upgrade requests and links to authenticated panel pages. Use the original DM to reopen expired controls. /share-user grants read-only statistics. /share-ruser revokes them. /lockdown pauses customer bot controls and scheduled restarts. Website access is unchanged.

## Orders and deployments

- /create-plan saves CPU, RAM in MiB, disk in GiB, INR price and term. /plans lists recent plans. /stock estimates Normal Node capacity after allocations. Actual capacity is checked again on deployment.
- /order and /upgrade queue requests. Review via /orders and /approve or /decline. Approval records the decision. It does not take payment or deploy resources. /invoice creates an unpaid invoice message and attempts DM delivery when enabled.
- Fulfil an approved order using /create or /add-resources with the plan ID. A plan overrides manual CPU, RAM and disk inputs. For creation choose one image or template. Normal Node images support automatic placement when the node is omitted. Proxmox templates use their configured node. Use the secure panel review within five minutes and enter credentials there. /transfer-vps and /delete-vps also require panel confirmation.
- /manage, /vps, /list-all, /userinfo, /restart-vps, /suspend-vps, /unsuspend-vps and /renew-vps operate on existing panel records. /rebuild opens the authenticated panel for OS selection and wipe confirmation. The panel's existing expiry and suspension rules still apply.

## Maintenance

- /snapshot and /restore use labels prefixed internally with panel-. Use a stopped guest for restore. Back up first. Restores can roll back configuration, passwords, resource limits and files. Verify settings after restoring. Avoid restoring snapshots that predate ownership changes. LXD requires the updated agent on each host. The LXD agent creates a recovery snapshot before restore. Proxmox tasks are asynchronous. Check Tasks before retrying. Review capacity and remove old snapshots with the provider's storage tools.
- /clone opens a full Proxmox clone review with the same owner. /migrate targets another online node within the same Proxmox cluster for a stopped guest with compatible storage. Neither performs cross-host LXD moves.
- /schedule sets a recurring restart interval in minutes. Zero cancels. The bot checks due jobs once a minute while connected, and skips suspended, expired or stopped guests. A missed restart may run after reconnection.
- /backup-db saves a local panel SQLite backup. Optional daily backups keep seven dated files in bot-backups beside the database. Protect this directory. This does not back up guest disks or replace an independent backup.

## Monitoring

/live and /graph refresh for two minutes. /usage and /vps-stats summarize recent samples including network counter deltas and running states. Sampling is approximately once per minute while connected. History is retained for seven days. Network totals are estimates, not billing records. /audit-log, /suspension-logs and /vps-logs show recent events. Disk warnings start at 90 percent. High CPU or RAM triggers alerts. Ten consecutive samples at or above 95 percent CPU trigger a possible mining warning only. Heavy legitimate workloads can trigger this warning. No process inspection or automatic mining suspension is performed.

Test a disposable VPS before enabling customer use. Run npm test and python3 normal/test_agent.py. These tests simulate external services.
