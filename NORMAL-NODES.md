# ALPM with Normal Nodes

One ALPM server manages Proxmox VE and multiple Linux hosts. A Normal Node runs LXD system containers that share its kernel. Use the original Proxmox flow to deploy full KVM virtual machines.

## Install the panel

Use a Linux server with Node.js 22 or 24, npm, Python 3, a C++ build toolchain for SQLite and a trusted HTTPS address. On a fresh installation run these commands from the updated project directory. Keep setup private until you have created the first administrator.

```bash
npm ci
npm run setup
npm start
```

Choose **2. HTTPS reverse proxy on this host** for public Normal Node enrollment. Accept port 3000 or enter a custom port. The wizard sets HOST=127.0.0.1, TRUST_PROXY=1 and COOKIE_SECURE=true. See [all three setup modes](README.md#first-run). Configure your HTTPS proxy separately. Forward the original Host, X-Forwarded-Proto, Authorization and WebSocket Upgrade headers. Allow upgrades for /ws/normal-agent, /ws/normal/, /socket.io/ and the original Proxmox console paths. Set the proxy read timeout above 360 seconds for image downloads. Run one panel process. Agent connections, console sessions and recent metrics are held in that process.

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
- The installer installs Python dependencies and, where needed, the LXD 5.21 snap. For a new loop pool the installer uses 80% of free space on /var, rounded down to whole GiB, reserving at least 5 GiB. Set ALPM_POOL_PERCENT in the generated command to an integer from 1 to 90. Existing pools remain unchanged.
- The agent makes outbound WSS connections. No public host IPv4 or inbound management port is required. IPv6-only hosts need a reachable panel, package mirrors, snap store and image remotes over IPv6 or a working translation service. Port forwards use LXD TCP/UDP proxy devices listening on all host interfaces of the selected family and targeting container loopback. They do not bypass a provider firewall or upstream NAT. No public relay is included.
- Images come from the host's ubuntu: and images: remotes for the local architecture. The agent refreshes every five minutes or every minute after an empty scan. The deployment form checks the latest node reports every 15 seconds and after node or resource changes. Only compatible catalog entries from eligible nodes appear. These can require downloading. Template-only mode skips capacity checks and disables creation. Distribution and version availability varies. Provider-specific or custom image aliases are not guaranteed.
- The panel keeps 720 recent samples per container in memory, approximately one hour at the normal five-second interval. Restarting the panel clears graph history. Host and guest terminals use an 80 × 24 PTY. Only containers created by this integration are managed. No import of arbitrary LXD containers or cross-host migrations.
- After a disconnect, check the operation and host before retrying. A panel or network outage does not cancel an agent job. Other actions such as deletion still require manual verification if interrupted. Removing a panel node does not uninstall the host service. To stop it run `systemctl disable --now alpm-node` on that host.

## Per-VPS disk reporting

The agent assigns the root device size in GiB. On Btrfs, a guest can see pool-wide totals through `df` even with a quota. This also affects Neofetch and Fastfetch. A displayed size alone does not prove write enforcement.

On a host without a pool, the installer prefers ZFS with `volume.zfs.use_refquota=true`, then LVM thin with a separate ext4 filesystem for each container. To select one explicitly, set `ALPM_POOL_DRIVER=zfs` or `ALPM_POOL_DRIVER=lvm` before bash in the install command. The host kernel and LXD must support the selected driver. If neither kernel module is available, automatic setup stops. The explicit compatibility option `ALPM_POOL_DRIVER=btrfs` retains shared reporting. Filesystem overhead and low pool space may reduce usable capacity. Monitor free space and snapshot usage. Avoid shrinking LVM volumes.

### Check an existing container

On the LXD host with the repository available, replace the example with the name shown by `lxc list`. Run while the VPS is running.

```bash
lxc storage list
python3 normal/check-disk.py alpm-75642291
```

The check reads the panel assignment, expanded root device and guest filesystem total. It does not write test data. If the root limit is missing or differs, check the panel disk setting before proceeding. If the reported capacity already matches, no migration is needed.

### Move an existing Btrfs guest

A panel update preserves all existing storage. Plan downtime, pause panel jobs and verify backups on separate storage. Check capacity for the new pool, existing data, snapshots and backups, including the physical space behind loop files. A second sparse file does not create free space. Use a separate storage device if space is tight.

1. Select a dedicated target pool with enough space. The following is an example for a ZFS-capable host with 50 GiB available for a new pool. Adjust the size before running. Skip creation if the target already exists and is configured appropriately.

```bash
lxc storage create vpsquota zfs size=50GiB volume.zfs.use_refquota=true
lxc storage info vpsquota
```

2. Move one managed container at a time. Replace the name and backup path. Check the backup before running the move. Stop on any error. Keep the original pool.

```bash
name=alpm-75642291
lxc stop "$name" && lxc export "$name" "/mnt/backups/$name.tar.gz"
```

```bash
lxc move "$name" --storage vpsquota &&
  lxc start "$name" &&
  python3 normal/check-disk.py "$name"
```

3. Verify the root pool, guest files, application and network. Check `df -h /` in the guest. If the move fails, inspect `lxc list` and the expanded instance configuration before restarting or restoring. Do not delete the source pool or backup.

4. The agent uses the default profile for future deployments and capacity reporting. On a dedicated ALPM host, after all managed guests are moved, inspect `lxc profile show default`. Only if every existing instance has its own explicit root pool and no other workload relies on this profile, point the profile to the new pool with `lxc profile device set default root pool vpsquota`. Verify the node's reported capacity before resuming jobs. A mixed-pool host cannot report per-pool capacity accurately in the current panel.

## Upgrading existing Normal Nodes

Back up the panel and database, wait for operations to finish and update the panel first. On each host use **Nodes → View Details → New installation command** and run the generated command on that same host. It includes ALPM_REENROLL=1 and rotates the agent key. Old agents must be updated before deployment, limit edits or reinstall. Verify LXD storage and host disk separately in View Details.

If a previous installation created a 30 GiB pool, changing panel limits cannot grow it. Check the default profile with `lxc profile show default`, then inspect the named pool with `lxc storage show NAME` and `lxc storage info NAME`. Check available space on its backing filesystem, including room for host growth and snapshots. After backup, only for an LXD-managed loop pool, use [LXD's pool growth procedure](https://canonical.com/lxd/docs/v5.21/howto/storage_pools/#resize-a-storage-pool). Do not shrink a pool. Wait for updated stats before deploying.

## Operations

Create and reinstall now return HTTP 202 with a job key. Poll GET /api/normal/jobs/KEY as the initiating user or an admin. A pending response contains pending=true and started in epoch milliseconds. The final response contains ok=true and server id, or error. Saving a template remains synchronous. The panel serializes tracked jobs on each node. Agent completion files are acknowledged after the database transaction commits. Check the agent journal and LXD state after a host crash, especially if a result reports interrupted work. Never retry an unknown operation blindly.

Reinstall requires a successful snapshot before stopping or rebuilding. Recovery attempts to restore the snapshot and prior power state after failure. Failed attempts retain snapshots. A snapshot is not a separate backup. Verify backups before reinstalling.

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

## Host reboot behavior

Update both the panel and each Normal Node agent before testing. In Create VPS or Edit VPS Specs, choose **After host reboot**. **Restore previous power state** (API field `startup: "restore"`, default) lets LXD restore its last known state. **Keep stopped** (`startup: "off"`) requires manual start. The panel reconciles existing assigned containers on agent reports. Suspended instances get automatic startup disabled while suspended. Unassigned instances are ignored. Avoid setting boot.autostart in inherited profiles because this overrides LXD's default behavior.

Changing the policy does not start a container that is currently offline. Start it once if it should be running. For a test, use a nonproduction host with one running container, one manually stopped and one suspended. After a clean host restart only the first should run. Check the agent journal if configuration updates fail.

## OS images and maintenance

Under Admin → Nodes → View Details, open OS images to search the agent's catalog, refresh its remotes, download a compatible image and see local storage use. Creation and reinstall prefer the local copy when its fingerprint matches the remote alias. Catalog discovery still requires access to the remotes. The manager only offers removal for unused private images with a single panel cache alias. It checks container references again before removing a copy. Never use the reserved alpm-cache- prefix for manual image aliases.

Start maintenance pauses new Normal Node deployments, including automatic placement. It does not interrupt existing jobs or power down containers. Existing VPS management and image preparation remain available. Choose End maintenance to resume placement. Maintenance persists in the panel database.

Admin API endpoints on /api/admin/nodes/:id include POST /maintenance with a boolean maintenance field and POST /images with action list, refresh, download or remove. Download accepts image from the catalog. Remove requires the full fingerprint. List returns local, remote and cached arrays. The other image actions return a job key and use the existing polling endpoint.

## Terminal and chart update

Update the panel from this repository with `git pull --ff-only`, run `npm ci` to install the pinned xterm dependencies and restart the panel. Serve WebSocket upgrades for all three paths, including the Authorization header on outbound agent connections.

| Path | Traffic |
|---|---|
| `/ws/normal-agent` | Agent control, jobs and resource samples |
| `/ws/normal-stream` | One outbound binary connection per modern shell |
| `/ws/normal/{node,server}/ID` | Authenticated browser terminal |

Use HTTPS. Upgrade existing nodes as described above once active jobs finish. A proxy restricted to the old paths needs the new stream route before you upgrade. With an older agent the terminal shows **Legacy agent**, keeps its 80 by 24 grid and measures latency to the panel. Updated nodes show the browser-to-agent round trip through the panel. This measures transport delay, excluding the time commands spend running.

Each tab starts its own shell. Closing it ends that session. Reconnect starts a new session and never repeats previous input. Use a session manager such as tmux inside the guest for work that must survive disconnection. The standard renderer starts immediately. Click **GPU off** to enable WebGL per shell. If GPU rendering slows down output, click **GPU on** to switch back. Each shell has 256 KiB of output credit. The browser acknowledges bytes processed by xterm. Input is bounded independently so slow paste operations do not block output acknowledgments.

### Optional Rust components

The compiled chart module ships with the frontend. No Rust install is required on the panel. Dense charts draw a maximum of 226 points per line with the Rust WebAssembly module. Tooltips and statistics still use the full history. The JavaScript path works without WebAssembly. To reproduce the build with rustc 1.101.0, install the wasm32-unknown-unknown target and run `sh rust/build-charts.sh` from the repository root.

The default agent handles PTY traffic directly with nonblocking I/O. A Rust helper can isolate PTY reads and writes in a separate process on Linux. The extra pipe hop can increase latency. Compare both paths on the target hardware before enabling it. With a local copy of the repository on the node and rustc installed, run from its root directory

```bash
rustc --edition 2021 -O rust/terminal.rs -o alpm-pty
ALPM_TEST_PTY="$PWD/alpm-pty" python3 normal/test_stream.py
sudo install -o root -g root -m 755 alpm-pty /opt/alpm-node/alpm-pty
```

New binary sessions show **Rust** if the helper starts. It inherits the shell descriptor from the agent and opens no network ports. To disable the helper for new sessions, rename the installed executable to `alpm-pty.disabled`. No key rotation is needed just to enable or disable the helper.

Run `npm test` and `python3 -m unittest discover -s normal -p 'test_*.py'` before deployment. The agent tests use a local PTY and simulated LXD calls. On a staging node verify `stty size` after resizing, open a second shell, try a long listing in the first, and check that the other session and node stats remain responsive.
