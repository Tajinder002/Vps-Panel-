# ALPM with Normal Nodes

One ALPM server manages Proxmox VE and multiple Linux hosts. A Normal Node runs LXD system containers that share its kernel. Use the original Proxmox flow to deploy full KVM virtual machines.

## Install the panel

Use a Linux server with Node.js 22 or 24, npm, Python 3, a C++ build toolchain for SQLite, OpenSSL and a trusted HTTPS address. On a fresh installation run these commands from the extracted alpm-main directory. Keep setup private until you have created the first administrator.

```bash
npm ci
umask 077
if [ ! -e .env ]; then
  sed -e "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" \
      -e "s/^ENCRYPTION_KEY=.*/ENCRYPTION_KEY=$(openssl rand -hex 32)/" \
      -e 's/^HOST=.*/HOST=127.0.0.1/' .env.example > .env
fi
npm start
```

The example binds to localhost on port 3000. In production use a trusted HTTPS reverse proxy on the same machine. Forward the original Host, X-Forwarded-Proto, Authorization and WebSocket Upgrade headers. Set TRUST_PROXY=1 for one trusted proxy and COOKIE_SECURE=true with HTTPS. Allow upgrades for /ws/normal-agent, /ws/normal/, /socket.io/ and the original Proxmox console paths. Set the proxy read timeout above 360 seconds for image downloads. Run one panel process. Agent connections, console sessions and recent metrics are held in that process.

**Existing installation** — Stop the panel and back up the whole directory including .env, the SQLite data directory, uploads and setup lock. Install the new application files and run npm ci. Keep the original DB_PATH, data, SESSION_SECRET and ENCRYPTION_KEY. Startup adds columns to nodes, servers and vm_templates plus a normal_keys table and index. Existing nodes default to pve. For rollback stop the panel and restore your backup together with the previous code. Do not overwrite your existing .env.

## Connect a Linux host

1. Open **Admin → Nodes → Add node → Normal Node** over HTTPS. Give it a name and optional location, country code and allocation ceilings. Zero uses reported physical capacity. Leave space for the host.
2. Copy the private command and run it as root on the intended Linux host. It expires after 30 minutes and exchanges the enrollment key for a persistent node key. The agent runs as root. Panel administrators can open a host root terminal. Trust the panel operator and restrict admin accounts accordingly.
3. Wait for **View Details** to show online and images. Run `systemctl status alpm-node` or `journalctl -u alpm-node -n 60` on the host for diagnostics. For a lost credential use **New installation command** and run it on the same host. This revokes the previous key. Use one node registration per physical host or VPS.
4. Choose **Deploy VPS → Normal Node** and choose a host or Automatic. Automatic ranks eligible online nodes by remaining CPU, RAM and disk after allocation. It requires the selected image and checks available memory and storage. Save a preset with **Save specs as template** and reuse it through Templates.
5. On the server page use **Edit VPS Specs** to change the Linux password, adjust resources, transfer ownership, configure renewal or manage port forwarding. A transfer grants access to existing files. Edits to limits restart running containers. Reinstallation erases the root filesystem. Back up before reinstalling. The operating system must provide sh, hostname and chpasswd. Setting a password does not enable SSH. Use the browser terminal for console access.
6. A duration of zero without an expiry date is lifetime. The expiry worker checks every 30 seconds. Auto-renew is opt-in and extends the plan without taking payment. Offline suspended instances are stopped on agent reconnection. An offline panel cannot enforce a new suspension immediately.

## Host requirements and limits

- Target Ubuntu 22.04/24.04 or Debian 12/13 with systemd, apt, curl, cgroup v2, a compatible Linux kernel and permission to run LXD. Prefer Ubuntu 24.04 for the first trial. Other providers may restrict snapd, bridges, quotas, kernel modules or cgroups.
- The installer installs Python dependencies and, where needed, the LXD 5.21 snap. For an empty host it creates a Btrfs loop pool using about half the available space on /var, capped at 30 GiB, and an IPv4 NAT bridge. Existing compatible devices are reused. To intentionally replace an active agent, use a fresh command and replace `| bash` with `| ALPM_REENROLL=1 bash`. Protected monitoring agents are never overwritten. Run `bash normal/test_install.sh` for simulated installer tests. Existing LXD needs a quota-capable pool, a default profile with root and eth0 devices, and the standard local remote. Use a dedicated host with no privileged profile devices. The default pool determines usable capacity. Nonzero swap needs host swap and cgroup support. CPU allocation is in whole cores.
- The agent makes outbound WSS connections. No public host IPv4 or inbound management port is required. IPv6-only hosts need a reachable panel, package mirrors, snap store and image remotes over IPv6 or a working translation service. Port forwards use LXD TCP/UDP proxy devices listening on all host interfaces of the selected family and targeting container loopback. They do not bypass a provider firewall or upstream NAT. No public relay is included.
- Images come from the host's ubuntu: and images: remotes for the local architecture. The list refreshes every 30 minutes. Distribution and version availability varies. Provider-specific or custom image aliases are not guaranteed.
- The panel keeps 720 recent samples per container in memory, approximately one hour at the normal five-second interval. Restarting the panel clears graph history. Host and guest terminals use an 80 × 24 PTY. Only containers created by this integration are managed. No import of arbitrary LXD containers or cross-host migrations.
- If connectivity drops during a create, delete or reinstall, inspect the host with `lxc list` and reconcile before retrying. An interrupted operation can finish after the panel disconnects. Removing a panel node does not uninstall the host service. To stop it run `systemctl disable --now alpm-node` on that host.

## REST additions

Use the same panel login and CSRF token or an appropriately scoped ALPM API key. HTTP paths below include the /api prefix. Enrollment credentials and Linux passwords must be kept out of logs. Browser terminals require a signed-in browser session.

| Method | Path | Data |
|---|---|---|
| POST | /api/admin/nodes/normal | name, location, countryCode, cores, memory (MiB), disk (GiB), muted |
| POST | /api/admin/nodes/:id/enroll | Rotate enrollment key |
| GET | /api/admin/nodes/:id/details | Snapshot, images and allocation limits |
| PATCH | /api/admin/nodes/:id | Name, enabled, limits and location fields |
| GET | /api/admin/servers/normal | Nodes, image aliases, users and saved templates |
| POST | /api/admin/servers/normal | nodeId (0 for automatic), userId, name, username, password, image, cores, memory, disk, swap (MiB), rate (Mbit/s), days, expiresAt, autoRenew. Set saveTemplate to true for a preset only |
| GET | /api/servers/:id/normal | Settings and available images |
| POST | /api/servers/:id/edit | cores, memory, disk, swap, rate, optional autoRenew |
| POST | /api/servers/:id/owner | userId |
| POST | /api/servers/:id/password | password |
| POST | /api/servers/:id/reinstall | image and password |
| POST | /api/servers/:id/forward | host (1024–65535), guest, proto, ipv6 and remove |
| DELETE | /api/servers/:id | confirm_vmid |

Dashboard, status, config, rrd, power, suspend, unsuspend and renew use existing ALPM routes. Normal node actions are recorded in the shared audit log. The Proxmox assignment page remains for importing existing PVE guests. For LXD, assign at creation or transfer in Edit.

## Verification

Run `npm test` with Node.js and `python3 normal/test_agent.py` with psutil, websockets and PyYAML. Tests use temporary SQLite databases, simulated agents and mocked LXD calls. They do not install LXD. Before production, verify a disposable guest on each host including quotas, isolation, restarts, console, port reachability, reinstall and deletion. Live LXD and Proxmox hosts were unavailable during development.
