# ALPM — Proxmox VPS Management Panel (v3.0)
 
**[Quick installation](#installation-and-setup)** · Normal Node edition · Start with [NORMAL-NODES.md](NORMAL-NODES.md) for installation, migration, testing and the LXD API. The upstream guide below covers the original Proxmox features.


<p align="center">
  <img src="https://img.shields.io/badge/ALPM-v3.0-orange?style=for-the-badge" alt="ALPM Version">
  <img src="https://img.shields.io/badge/Developer-Atyro%20Labs-white?style=for-the-badge" alt="Atyro Labs">
  <img src="https://img.shields.io/badge/Platform-Proxmox%20VE%207%20%2F%208%20%2F%209-orange?style=for-the-badge" alt="Proxmox VE">
  <img src="https://img.shields.io/badge/Node.js-22%2B-green?style=for-the-badge" alt="Node.js">
  <img src="https://img.shields.io/badge/noVNC%20%2B%20xterm.js-Consoles-0ea5e9?style=for-the-badge" alt="noVNC and xterm.js">
  <img src="https://img.shields.io/badge/Discord%202FA-Enabled-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord 2FA">
  <img src="https://img.shields.io/badge/Encryption-HKDF--SHA256%20%2B%20AES--256--GCM-10b981?style=for-the-badge" alt="Encryption">
</p>

<p align="center">
  <b>A modern, high-performance, self-hosted Proxmox VE control panel built for VPS hosting providers, cloud operators, and infrastructure administrators.</b>
</p>

<p align="center">
  <a href="https://github.com/atyrolabs/alpm">GitHub Repository</a> •
  <a href="https://github.com/atyrolabs">Atyro Labs</a> •
  <a href="ALPM-API_DOCS.md">API Documentation</a> •
  <a href="https://github.com/atyrolabs/alpm/issues">Report Issues</a>
</p>

---

## 🚀 Introduction

**ALPM (Atyro Labs Proxmox Management) v3.0** is a full-featured Proxmox VE VPS management panel developed by **Atyro Labs**.

Built on **Node.js, Express.js, EJS, SQLite (`better-sqlite3`), and Socket.IO** communicating directly with the official Proxmox VE REST API, ALPM v3.0 provides a fast, responsive, multi-view control panel for provisioning, monitoring, and managing **QEMU/KVM Virtual Machines** and **LXC Containers** across multiple Proxmox nodes — including Cloudflare-proxied endpoints.

### ✨ What's New in v3.0

- **Modular EJS Views & Dark/Light Matte UI**: Dedicated server-rendered views (`views/auth/`, `views/user/`, `views/admin/`) with a sleek dark/light theme, sidebar navigation, and mobile-optimized responsive layouts.
- **Graphical noVNC + xterm.js Consoles**: Built-in **noVNC** graphical VNC console for KVM/LXC VMs, **xterm.js** serial/container terminal, and an admin-only **Proxmox Node Root Shell** (`xterm.js`) directly inside Node Details.
- **Cloudflare Proxied Proxmox Node Support**: Connect Proxmox VE nodes behind Cloudflare Proxy (`https://<domain>:443`) or direct IP (`:8006`) with proper TLS SNI and timeout resilience.
- **Full Proxmox VE Hardware Parity (Create & Edit)**:
  - Custom **CPU Sockets** (`1–128`), vCPU cores, CPU models (`host`, `x86-64-v2-AES`, `x86-64-v3`, etc.), NUMA, CPU limits/units.
  - All **14 Proxmox Display / VGA** adapters (`std`, `virtio`, `virtio-gl`, `qxl`–`qxl4`, `vmware`, `cirrus`, `serial0`–`serial3`, `none`), **Q35 / i440fx** machine types, **SeaBIOS / OVMF (UEFI)**, **SCSI controllers**, **Disk Cache** modes, and **NIC models** (`virtio`, `e1000`, `e1000e`, `vmxnet3`, `rtl8139`, etc.).
- **Dynamic OS CDN Icons & Guest Agent Detection**: Automatic OS icon resolution (`thesvg.org`) and real OS/ISO/Cloud-Init image labels via Proxmox **QEMU Guest Agent** (`agent/get-osinfo`), Cloud-Init metadata, and mounted ISO detection.
- **Node Locations, Country Flags & Alert Muting**: Assign ISO country flags (`flagcdn.com`) to Proxmox nodes, mute noisy node alerts per node, and keep node-down alerts strictly admin-only.
- **Safe OS Reinstall**: Reinstalling a VPS preserves its original CPU, RAM, disk size, and IP/network configuration.
- **Admin Overview & Upstream Version Check**: Live cluster capacity overview, recent audit events, and one-click upstream version check against `atyrolabs/alpm`.
- **Hardened Security & Encryption**: **HKDF-SHA256 + AES-256-GCM** credential encryption at rest, `session_version` instant session invalidation, strict CSRF + Origin checks, WebSocket session-cookie binding, zero-trust file shield, and user-enumeration protection.

---

## ⚡ Core Features

### 🖥️ Virtual Machine & Container Management
- **QEMU/KVM & LXC Support**: Provision via Cloud-Init OS templates, bootable ISO installers, or LXC container templates.
- **Power & Lifecycle Controls**: Start, graceful ACPI shutdown, stop, reboot, hard reset, clone, suspend/unsuspend, renew, assign/unassign, and destroy.
- **Live Specifications Editor**: Edit cores, custom sockets (`1–128`), CPU model, RAM, ballooning/swap, disk resize & I/O/IOPS limits, network bridge, NIC model, VLAN, MAC, firewall, rate limits, IPv4/IPv6, Cloud-Init credentials, BIOS, VGA, and boot order.
- **Proxmox Auto-Detection**: Live discovery of node storage pools, ISOs, templates, bridges, CPU models, and machine types.
- **Admin Raw Config Viewer**: Inspect raw Proxmox configuration parameters (`admin` only).

### 🔐 Security, Encryption & Discord 2FA
- **End-to-End & At-Rest Protection**:
  - Proxmox API tokens encrypted at rest using **HKDF-SHA256** key derivation and **AES-256-GCM** (`v2` authenticated ciphertexts, backwards-compatible with `v1`).
  - **Session Versioning (`session_version`)**: Password changes, 2FA resets, role updates, or account deactivation immediately invalidate all old sessions and Socket.IO connections.
  - **WebSocket Session Binding**: `/ws/vnc`, `/ws/console`, and `/ws/node-shell` verify both `Origin` and the authenticated HTTP session owner.
  - **CSRF & Zero-Trust File Shield**: Timing-safe `x-csrf-token` + `Origin` verification, `no-store` API cache headers, Helmet CSP/HSTS, rate limiting, and strict blocking of `.env`, `.sqlite`, and source file access.
- **Discord Bot DM 2FA & OAuth2**:
  - 6-digit single-use OTPs delivered via Discord Bot DM (with Simulation Mode fallback when `DISCORD_BOT_TOKEN` is unset).
  - OAuth2 Discord account linking, 10 hashed backup recovery codes (`XXXX-XXXX-XXXX`), and Discord-verified password reset.

### 💻 Consoles & Real-Time Telemetry
- **noVNC Graphical Console**: Full interactive VNC display in the browser with no Proxmox login prompt required.
- **xterm.js Terminal & Node Root Shell**: Responsive web terminal for LXC/serial consoles and Proxmox host root shell (`xterm.js` + `xterm-addon-fit`).
- **Live Charts & RRD Graphs**: Real-time CPU, RAM, Disk I/O, and Network RX/TX telemetry via Socket.IO plus Hour/Day/Week/Month/Year RRD charts.

### 🔑 REST API, IP Pools & Expiration
- **Bearer API Keys**: `Authorization: Bearer atyro_live_...` with SHA-256 hashed storage, granular scopes, per-key rate limits, and CIDR IP whitelisting. See [ALPM-API_DOCS.md](ALPM-API_DOCS.md).
- **Dedicated IP Pools**: Attach static IPv4/IPv6 pools to VM templates with automatic lease on deploy and release on delete.
- **Plan Expiration & Auto-Suspend**: Configurable durations (`7d` to `Lifetime`) with automatic suspension and one-click renewal.

---

## 🛠️ Technology Stack

| Component | Technology | Purpose |
|---|---|---|
| **Runtime** | Node.js 22 or 24 | High-performance asynchronous JavaScript engine |
| **Backend Framework** | Express.js 4 | REST API routing, EJS rendering, and security middleware |
| **Views & Frontend** | EJS + Vanilla JS + CSS3 | Dedicated auth/user/admin views with Dark & Light themes |
| **Database** | SQLite 3 via `better-sqlite3` | Fast embedded SQL engine in WAL mode |
| **Session Store** | `better-sqlite3` | Persistent SQLite sessions (`SameSite=Lax`, `session_version`) |
| **Virtualization API** | Proxmox VE REST API v2 | Direct HTTPS / Cloudflare Proxy management of QEMU & LXC |
| **Real-Time Stream** | Socket.IO & `ws` | Scoped live telemetry, node alerts, VNC, and terminal proxying |
| **Consoles** | `noVNC`, `@xterm/xterm`, `@xterm/addon-fit` | Graphical VNC display, serial terminal, and node root shell |
| **Security & Crypto** | Node.js `crypto` & `bcryptjs` | HKDF-SHA256 + AES-256-GCM encryption, HMAC-SHA256, bcrypt |
| **HTTP Security** | `helmet` & `express-rate-limit` | CSP, HSTS, CSRF/Origin checks, and brute-force mitigation |

---

## 📋 Requirements

| Requirement | Minimum | Recommended |
|---|---|---|
| **Operating System** | Ubuntu 22.04 / 24.04, Debian 12 / 13 | Ubuntu 24.04 LTS or Debian 12 |
| **Node.js** | Node.js 22 | Node.js 24 |
| **Memory (RAM)** | 512 MB | 1 GB or more |
| **Disk Space** | 1 GB free | 5 GB free (for logs and backups) |
| **Proxmox VE** | Optional for LXD-only setups | Proxmox VE 8.x / 9.x |
| **Network** | HTTPS for LXD agents or Proxmox port `8006` | Low-latency private network / VPN |

---

## Installation and setup

Use Node.js 22 or 24 with npm. On Debian or Ubuntu install the SQLite build prerequisites with `sudo apt install -y git python3 build-essential`. Check `node -v` and `npm -v` before continuing. Run the panel as a regular user.

Clone the repository or open the project directory if you already downloaded it.

```bash
git clone https://github.com/Tajinder002/Vps-Panel-.git vps-panel
cd vps-panel
```

### First run

```bash
npm ci
npm run setup
npm start
```

Setup asks for an installation type and panel port. Press Enter for **localhost** and port **3000**. The setup command reads the default port from the original template. The selected mode sets the host, cookie and proxy values. Both secrets are generated independently. The table describes wizard output. The original template uses direct IP settings and placeholder secrets. No manual editing is needed for a fresh installation.

| Setting | 1. Direct VPS IP | 2. HTTPS reverse proxy on same host | 3. Localhost |
|---|---|---|---|
| HOST | `0.0.0.0` | `127.0.0.1` | `127.0.0.1` |
| PORT | `3000` | `3000` | `3000` |
| COOKIE_SECURE | `auto` | `true` | `auto` |
| TRUST_PROXY | `0` | `1` | `0` |
| SESSION_SECRET | Automatic | Automatic | Automatic |
| ENCRYPTION_KEY | Automatic | Automatic | Automatic |

1. **Direct VPS IP** listens on all IPv4 interfaces. Keep access restricted to trusted networks. Use `http://VPS_IP:3000` for private testing. HTTP traffic is unencrypted.
2. **HTTPS proxy** is recommended for public access and Normal Nodes. Enter an optional domain such as `panel.example.com` to set the Discord callback. Configure DNS, TLS and WebSocket forwarding separately. Point one trusted proxy at `http://127.0.0.1:3000` and access the panel through your HTTPS domain.
3. **Localhost** uses `http://127.0.0.1:3000`. For a remote VPS, open a second terminal on your computer and run `ssh -L 3000:127.0.0.1:3000 USER@VPS_IP`.

Replace 3000 with your chosen port where applicable. Keep setup private until the first administrator exists. If prompted in the terminal, create the administrator there and open `/login`. Otherwise open `/setup` at your panel address.

For unattended installation, choose one command in place of `npm run setup`. Without a terminal or explicit mode the default is localhost.

```bash
npm run setup -- --mode direct
npm run setup -- --mode proxy --domain panel.example.com
npm run setup -- --mode local --port 3000
```

Back up `.env` with your database. Setup preserves existing files. To change an existing installation, edit only the connection settings using the table, keep both secrets unchanged and restart the panel.

### Connect a node

Keep one panel process running. See [Normal Nodes](NORMAL-NODES.md) for proxy headers and agent installation. In **Admin → Nodes → Add node**, choose **Normal Node** for LXD or **Proxmox VE** for a Proxmox host.

### Existing installations

Stop the panel and back up the application, database, uploads, setup lock and original `.env`. Apply the code changes, run `npm ci` and restart using your existing process manager. Do not regenerate the encryption key. Update each Normal Node agent using **View Details → New installation command** after active jobs finish.


## ⚙️ Environment Variables Reference

| Variable | Required | Default | Description |
|---|:---:|---|---|
| `PORT` | No | `3000` | The TCP port ALPM listens on. |
| `HOST` | No | `127.0.0.1` | Network interface to bind (`0.0.0.0` for all interfaces, `127.0.0.1` for localhost). |
| `NODE_ENV` | No | `production` | Set to `production` or `development`. |
| `DB_PATH` | No | `./data/atyro.sqlite` | File path to the SQLite database. |
| `SESSION_SECRET` | **Yes** | — | Cryptographic secret used to sign session cookies and OAuth state tokens (min. 32 chars). |
| `ENCRYPTION_KEY` | **Yes** | — | AES-256-GCM master key used to encrypt Proxmox token secrets and API keys at rest. |
| `COOKIE_SECURE` | No | `auto` | Set to `true` when serving over HTTPS/TLS so session cookies require HTTPS. |
| `TRUST_PROXY` | No | `0` | Use the number of trusted proxy hops. |
| `DISCORD_BOT_TOKEN` | No | — | Discord Bot Token from Discord Developer Portal for sending 2FA OTP DMs. |
| `DISCORD_CLIENT_ID` | No | — | OAuth2 Client ID from Discord Developer Portal. |
| `DISCORD_CLIENT_SECRET` | No | — | OAuth2 Client Secret from Discord Developer Portal. |
| `DISCORD_REDIRECT_URI` | No | `http://localhost:3000/api/auth/discord/callback` | OAuth2 redirect URL (must match the Redirects in Discord Developer Portal). |
| `DISCORD_2FA_ENABLED` | No | `true` | Enables or disables Discord Two-Factor Authentication features. |

---

## 🤖 Discord Bot & OAuth2 Setup Guide

To enable Discord 2FA and OAuth2 linking:

1. Visit the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. **Bot Setup**:
   - Go to **Bot** in the left sidebar.
   - Click **Reset Token** to copy your `DISCORD_BOT_TOKEN`.
   - Under **Privileged Gateway Intents**, enable **Server Members Intent** and **Message Content Intent**.
   - Invite the bot to your Discord community server using the URL Generator (**OAuth2** &rarr; **URL Generator** &rarr; Select `bot` with `Send Messages` and `Embed Links` permissions).
3. **OAuth2 Setup**:
   - Go to **OAuth2** &rarr; **General**.
   - Copy your **Client ID** (`DISCORD_CLIENT_ID`) and **Client Secret** (`DISCORD_CLIENT_SECRET`).
   - Under **Redirects**, add your callback URL:
     ```text
     https://panel.example.com/api/auth/discord/callback
     ```
     *(If using a custom domain with SSL: `https://panel.yourdomain.com/api/auth/discord/callback`)*
4. Set the credentials and exact callback URL in `.env`, set `DISCORD_2FA_ENABLED=true`, then restart the panel.
5. Verify connectivity under **Admin** &rarr; **Settings** or test with `GET /api/admin/security/discord-bot-status`.

---

## 📖 REST API Documentation

ALPM provides a comprehensive RESTful API for automated provisioning, server monitoring, and integration with third-party billing platforms (WHMCS, Blesta, payment gateways, custom bots).

### Authentication
Include your secret API key with every request in the `Authorization` header:
```http
Authorization: Bearer atyro_live_a073...ac22
```

### Example Requests

#### Get Infrastructure Overview
```bash
curl -X GET "http://localhost:3000/api/overview" \
  -H "Authorization: Bearer atyro_live_..."
```

#### List Virtual Servers
```bash
curl -X GET "http://localhost:3000/api/servers" \
  -H "Authorization: Bearer atyro_live_..."
```

#### Perform VPS Power Action
```bash
curl -X POST "http://localhost:3000/api/servers/12/action" \
  -H "Authorization: Bearer atyro_live_..." \
  -H "Content-Type: application/json" \
  -d '{"action": "start"}'
```

For the complete API documentation with all request/response schemas, scopes, and error codes, refer to:
👉 **[ALPM-API_DOCS.md](ALPM-API_DOCS.md)**

---

## 📁 Project Directory Layout

```text
alpm/
├── app.js                    # Core backend server (Express, Proxmox client, Discord 2FA/OAuth2, WebSockets)
├── views/                    # Dedicated EJS templates (auth/, user/, admin/, partials/)
├── public/assets/            # Frontend controller (panel-core.js) & Dark/Light theme styles (theme.css)
├── package.json              # Project dependencies and npm scripts
├── package-lock.json         # Dependency lockfile
├── .env                      # Active server configuration (ignored in git)
├── .env.example              # Template environment configuration
├── ALPM-API_DOCS.md          # Comprehensive REST API reference guide
├── README.md                 # Project documentation (v3.0)
│
└── data/                     # Automatic persistent application storage
    ├── atyro.sqlite          # Primary SQLite database (users, nodes, servers, api_keys, identities, etc.)
    ├── sessions.sqlite       # Session store
    └── uploads/              # Custom brand logo files and user avatars
```

---

## 🔒 Security Best Practices

1. **Use Reverse Proxy with HTTPS**: Always deploy behind Nginx or Caddy with automated Let's Encrypt certificates (`COOKIE_SECURE=true`).
2. **Proxmox API Token Scoping**: In Proxmox VE Datacenter Permissions, assign API tokens only the required roles (e.g. `PVEVMAdmin`, `PVEAuditor`, `Datastore.AllocateSpace`) rather than cluster-wide `Administrator`.
3. **Keep Encryption Key Safe**: Never commit `.env` or encryption secrets to version control.
4. **Regular Database Backups**: Back up `data/atyro.sqlite` regularly:
   ```bash
   sqlite3 data/atyro.sqlite ".backup 'backup_$(date +%F).sqlite'"
   ```

---

## 🐛 Troubleshooting & FAQ

<details>
<summary><b>Q: Proxmox node shows "CONNECTION TIMEOUT (15s)"</b></summary>
<br>
Verify that the ALPM server can reach the Proxmox node's IP on port <code>8006</code>:

```bash
curl -k https://PROXMOX_NODE_IP:8006/api2/json
```
If this fails, check your Proxmox firewall (`pve-firewall`), network routes, or TLS certificate verification settings.
</details>

<details>
<summary><b>Q: Discord 2FA says "Cannot send Discord DM to this account" (Error 50007)</b></summary>
<br>
Discord requires that the user and the bot share at least one mutual server and that the user's Discord privacy settings allow Direct Messages from server members.
</details>

<details>
<summary><b>Q: Discord link returns "invalid_oauth_state"</b></summary>
<br>
Verify that your <code>DISCORD_REDIRECT_URI</code> in <code>.env</code> matches the exact URL configured under <b>Redirects</b> in the Discord Developer Portal, and confirm that your session cookie policy is set to <code>SameSite: Lax</code> (standard in ALPM v2.1+).
</details>

---

## 📜 License

ALPM is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

---

<p align="center">
  <b>Developed & Maintained with ❤️ by Atyro Labs</b><br>
  <sub>Next-Generation Cloud & Virtualization Management Infrastructure</sub><br><br>
  <a href="https://github.com/atyrolabs/alpm">⭐ Star ALPM on GitHub</a>
</p>
