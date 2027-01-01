# KVM on Normal Nodes

Normal Nodes can run LXD system containers and QEMU virtual machines side by side. Existing containers keep their original type. A VM boots its own kernel and needs hardware virtualization. A provider can expose CPU flags while still preventing nested guests from starting.

## Upgrade

Back up the panel database and configuration, wait for active jobs to finish and check that the working tree is clean. Run from the existing panel checkout.

```bash
git switch fix/unified-lxd-templates
git pull --ff-only origin fix/unified-lxd-templates
pm2 restart alpm
```

The panel adds node policy columns and a VM activity table on startup. Keep the same database, session secret and encryption key. No new environment variables are required.

1. Under **Admin → Nodes → View Details**, use **Copy agent update command** on each older Normal Node. Run that exact command as root in a separate SSH session on the node. It verifies the download and saves the previous agent. Terminals disconnect during restart. [Agent upgrade details](UPDATE.md).
2. Wait for **Agent protocol v8**. Fresh installs from this branch already include it.
3. The browser display uses a local ES module build of spice-html5 on the **panel host**. On a supported Debian or Ubuntu release install it with `sudo apt-get update && sudo apt-get install -y spice-html5`. Check for `/usr/share/spice-html5/src/main.js`. Without the viewer, serial and Linux shell access remain available where supported. Use HTTPS and forward WebSocket upgrades for `/ws/normal/` and `/ws/normal-agent`.
4. In **KVM virtual machines**, review access to `/dev/kvm`, QEMU, firmware and virtual TPM. For a missing device or denied nested virtualization contact the host provider. For a missing driver, inspect `lxc warning list` and `lxc warning show UUID`. The firmware and TPM indicators are local file checks. The boot test is the readiness check.
5. **Install KVM packages** is optional. On x86-64 Debian or Ubuntu using native LXD, first schedule downtime and stop all guests. Confirm the node name. The agent runs apt for QEMU, OVMF and swtpm, then restarts the LXD service. A package install can affect existing packages. This action skips snap LXD, which bundles its VM runtime. The panel never automatically restarts LXD during a normal upgrade.
6. **Run boot test** starts an empty disposable 1 vCPU VM with 512 MiB RAM and a 2 GiB disk. The agent checks its running state after three seconds and requests cleanup even on start failure. This checks a firmware launch. Test an actual OS, storage and networking before offering VMs. Repeat the test after kernel, driver, server version or certificate changes.
7. **Allow LXC** and **Allow KVM** control future placements independently. Maintenance blocks both. Current guests can still be managed.

## Deploy Linux

Choose **Create VPS → Normal Node · KVM**. Select a node or use automatic placement. Eligible nodes must be online, enabled, outside maintenance, tested and have capacity and the selected image. VM aliases use the `vm:` prefix. The host image manager caches both guest types separately. Use a VM image that includes the LXD guest agent. A cloud-init capable image is required for the optional SSH public key and hostname configuration. The key goes to the image's default cloud user. SSH server access depends on the guest.

Set the owner, hostname, Linux account, password, resources and expiration. Disk bandwidth limits are in MB/s and network limits use Mbit/s. Zero leaves a rate unlimited. UEFI is the default. Enable Secure Boot only for compatible signed images. Optional TPM support depends on LXD and swtpm. Guest swap is managed inside the VM.

**VM Templates → Create Template → Normal Node · KVM** saves a reusable configuration. Templates exclude passwords, SSH keys and manual addresses. Use **Manage IPs** for the default bridge's private IPv4 pool. The agent validates availability, the panel reserves an address at dispatch and releases it on failure or deletion. A late guest agent or unconfirmed DHCP address can leave a running VM with a warning in **Edit VPS Specs**. Check the guest, then set the Linux password and apply branding there if needed.

### If the OS dropdown is empty

1. Check **Nodes → View Details** for agent v8. For older agents use **Copy agent update command** on an idle node. Updating the panel alone leaves its agent unchanged.
2. In **Create VPS → Normal Node · KVM**, select the node and click **Refresh OS list**. The message below the selector distinguishes a scan in progress, a failed image lookup and a placement restriction. If the form says **Preview only**, resolve the boot test, policy or resource warning before deploying.
3. The agent checks VM images on the host and the configured `ubuntu:` and `images:` registries. When `images:` returns no matching VM, the agent also checks Canonical's public LXD image server with temporary client settings. This leaves existing remotes unchanged. Local VM images work without aliases. Container images cannot boot as VMs.
4. If no VM images appear, check `lxc image list local:`, `lxc image list ubuntu:` and `journalctl -u alpm-node -n 50` on the node. Verify the VM image architecture matches the host. An ISO uploaded under **Nodes → ISO library** is another option.

## Install from ISO

1. Under the node's **ISO library**, upload original, licensed OS media and an optional VirtIO driver ISO. Use filenames without spaces. Each file is limited to 16 GiB. Allow 32 MiB request bodies and long uploads at the reverse proxy. Uploads are forwarded in chunks over the existing agent connection. The format check cannot verify authenticity. Verify publisher checksums before uploading.
2. Select the ISO on a specific node. A Windows 11 preset sets minimum resource values, Secure Boot and TPM. Check the OS CPU and hardware requirements independently. For Windows 10, 11 or Server, complete setup manually in **Display**. Attach the driver CD and load the matching storage and network drivers if needed. Bring your own license. No Windows activation, passwords or RDP accounts are generated.
3. Stop the VM, open **VM tools**, eject the ISO or select disk-first boot and start it again. Set up remote access inside the guest. The Linux shell, login reset and Neofetch actions require a compatible Linux guest. Serial output depends on the OS. The web display relays the LXD CLI's private SPICE Unix socket through authenticated WebSockets. It requires a headless CLI that prints a `spice+unix` socket, plus a compatible viewer. Test this before starting a manual installation.

## Networks and recovery

- Use the default profile or a managed LXD bridge. For a fixed address, choose one already assigned to the node's network and outside dynamic allocations. IPv4 uses managed DHCP. IPv6 requires stateful DHCPv6. Public reachability requires provider routing and appropriate firewall rules. Selecting an address does not allocate public address space.
- For a shared node IP use **Edit VPS Specs → Port forwarding** with a fixed IPv4 and a real node interface address. Choose port 0 to pick a free panel port or enter a port from 1024 through 65535. LXD must support NAT proxy devices for VMs. Check the guest firewall and provider forwarding. Limit external access to trusted sources.
- **VM tools** manages snapshots, ISO drives, offline backups and activity. Stop before recovery, export, media changes or migration. Recovery labels start with a letter and contain up to 30 letters, numbers or dashes. Disk exports exclude snapshots and live under `/opt/alpm-node/vm-backups`. Allow space for a full disk and another GiB. Keep separate off-host backups. A restored export keeps the original stopped guest under a `recovery-` name. VM deletion does not erase exported archives. Plan retention and cleanup on the node.
- Cold migration requires two compatible tested nodes, matching architecture, compatible storage and profiles, and an existing authenticated LXD remote configured for the source agent's root account. Eject media, close terminals and remove forwards. Fixed-address guests require manual migration. The agent verifies the destination certificate, copies a stopped guest with autostart disabled and checks guest identity before retiring the source and switching the panel record. Backups remain on the original node. Verify the destination before removing any retained copy.
- After an interruption, inspect both hosts before retrying. Large exports and copies can outlast an HTTP proxy timeout. Check `lxc list`, `journalctl -u alpm-node` and the VM activity list. Never start two copies with the same identity.

## Discord and verification

With the existing bot enabled, sync the guild commands. Administrators can use `/create-kvm` and `/create-lxc` through the existing review flow and `/kvm-status` for readiness. `/vm-console` opens a session-checked display. `/vm-snapshot`, `/vm-reinstall`, `/vm-resources` and `/vm-migrate` open the relevant authenticated management pages. These links contain no credentials.

Run `node normal/vm.test.js` after installing panel dependencies and `python3 -m unittest discover -s normal -p 'test*.py'` with the agent dependencies installed. The tests simulate LXD. On a staging node verify Linux login, graphics, an IP reservation, a snapshot restore, a backup restore and an offline migration before using those features in production.
