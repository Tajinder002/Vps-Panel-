# Discord VPS management

The panel runs one optional Discord client in its Node.js process. It starts disabled. Existing Discord sign-in and two-factor authentication remain separate. Use one panel process per database and bot token.

## Connect your server

1. Back up the database and existing configuration. Install with `npm ci` and restart the panel. Update the Normal Node agents when convenient for live creation stages. Older agents still report the final job result.
2. In the [Discord Developer Portal](https://discord.com/developers/applications), use the application's bot token as `DISCORD_BOT_TOKEN` in the panel host's private environment. Use the existing `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `DISCORD_REDIRECT_URI` for account linking. Register the exact HTTPS callback ending in `/api/auth/discord/callback`. Never put a real token in Git or Discord chat. Restart after changing environment variables.
3. Install the app in one Discord server with the bot and applications.commands scopes. Use the Gateway for interactions. Leave the application's Interactions Endpoint URL blank. The client uses the Guilds intent and does not read chat messages. Grant View Channel, Send Messages, Embed Links and Read Message History in the selected channels. Grant Manage Roles only if assigning membership roles. Do not grant Administrator.
4. Sign into the website as a panel admin and connect your own Discord account in Account Settings. Open **Admin → Discord Management** at `/admin/discord`. Copy IDs with Discord Developer Mode. Enter the Discord server ID and the HTTPS panel origin, for example `https://panel.example.com`. Set log channels and optional roles. Save with Enable bot selected. Refresh status once it connects. Use **Send test** only when ready to post in the VPS log channel.
5. Commands sync on connection. Use **Sync commands** after changes if necessary. The integration manages the guild commands named vps, admin, account, link, unlink and help. Use a dedicated application if another integration owns these names. Disable the bot to stop processing actions. Discord may still display old commands while it is offline.
6. The admin command defaults to Discord administrators. Allow the desired roles under Discord Server Settings → Integrations. Panel admin access is always checked as well. A configured admin role adds a second requirement. Staff need their own active linked panel account, the configured staff role and a separate grant for each allowed action. Staff grants cover the entire panel, including suspension and renewal if you select them.

## Customers

Use `/link` and sign in on the website. `/account` and `/unlink` open account management. Each Discord ID must link to exactly one active panel account. The server argument is the panel server ID, not the hypervisor VMID.

- `/vps dashboard` opens a private dashboard and a server picker for multiple VPSs. `/vps list` also opens the picker.
- `/vps status`, `/vps stats`, `/vps expiry`, `/vps network` and `/vps ports` display panel information. Network data includes assigned template IPs and LXD forwards where available.
- `/vps start`, `/vps stop` and `/vps restart` ask for confirmation. Stop is a forced stop. Check the status after submitting a power action.
- `/vps renew` creates one open request per VPS and owner. The admin page supports extensions in days and declining requests. This does not collect payment or automatically unsuspend a server.
- `/vps console` and `/vps reinstall` use the authenticated website. No passwords or terminal contents are sent to Discord.

## Administration

Use `/admin nodes`, `resources`, `templates`, `logs`, `user`, `list` and `search` to look up records. Use `/admin maintenance` to pause new Normal Node deployments. Suspend, unsuspend and renew require confirmation. Confirmations and web review links expire after five minutes and are bound to the initiating account. A panel restart clears pending reviews.

Use `/admin create` with a linked customer, hostname and either a template or an available LXD image. Custom LXD deployments default to automatic placement, 1 CPU, 1024 MiB RAM, 5 GiB disk, lifetime and no automatic renewal. Choose the optional overrides as needed. Proxmox creation uses a saved template with an available IP. Review the settings on the website and set the password there. If login redirects you, reopen the private review link after signing in. Normal Node creation reports agent stages in the original Discord reply while the interaction remains active. Check the panel after a disconnect.

Delete, resize and transfer also require signed-in review. Verify the owner and VMID before confirming. A transfer grants access to existing data. Expired approvals require a fresh command.

## Notifications and roles

All outbound channels and DMs are optional. Use staff-only channels for logs, alerts and renewal requests. The status board discloses node names, usage and assigned counts. One message is refreshed roughly every minute. The first inventory scan records a baseline without sending assignment notices for existing servers. Future scans detect assignments, removals, suspension and expiry changes. Brief changes between scans can be missed. Reminders default to 168, 72, 24 and 1 hour before expiry. Only the nearest applicable reminder is attempted per scan. Closed DMs can prevent delivery.

Use dedicated, permission-free membership roles below the bot's role. Customer requires an active unexpired VPS. Premium additionally requires the panel user ID in the premium list. Reseller is granted to active linked users in the approved reseller ID list. These lists contain panel IDs, not Discord IDs. Role checks run when eligibility changes and periodically thereafter. Remove obsolete role assignments manually if changing the role IDs or disabling sync.
