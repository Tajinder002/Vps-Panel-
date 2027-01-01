# Normal Node updates and automatic Neofetch setup

Update the panel first. Wait for any deployment, reinstall or image job to finish before restarting services. The agent restart disconnects open panel terminals. You can reconnect after the node shows online.

## Update an existing Normal Node

Go to **Admin → Nodes**, open the Normal Node and check **Agent protocol**. If it shows an older version, click **Copy agent update command** when the node is idle. Run the command as root on the LXD host. Prefer a separate SSH session since the agent will restart. The copied command checks the download against the SHA-256 hash of the agent bundled with your panel.

If you cannot use the copy button, run the following as root on each enrolled Normal Node. It downloads the new agent from the configured HTTPS panel and backs up the previous agent. It preserves the existing node secret, LXD containers, and panel database.

```bash
(
  set -eu
  cd /opt/alpm-node
  test -s secret && test -s panel && test -f agent.py || exit 1
  tmp=$(mktemp ./agent-update.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  curl -fsS --proto '=https' --max-time 90 "$(cat panel)/normal/agent" -o "$tmp"
  grep -q 'protocol=8,' "$tmp" || { echo "Update the panel first"; exit 1; }
  /usr/bin/python3 -m py_compile "$tmp"
  cp -p agent.py agent.py.previous
  mv "$tmp" agent.py
  systemctl restart alpm-node
  systemctl is-active alpm-node
)
```

If this update fails to start, restore the saved agent with `cd /opt/alpm-node && cp -p agent.py.previous agent.py && systemctl restart alpm-node`. Rolling back disables automatic Neofetch setup.

## Automatic Neofetch setup

New nodes enrolled from this branch get [agent v8 with KVM support](KVM.md) automatically. Update existing agents once using the steps above. The panel applies additive database updates on startup. Keep your existing environment variables.

Creating or reinstalling an LXD VPS sets the Host line in root’s Neofetch configuration to **VIP Host** by default. Set a different **Neofetch Host** on the template or creation form if needed. Clear it to skip the automatic installation and use standard detection. This changes the displayed model only. It leaves the hostname, virtualization and account permissions alone.

The agent keeps an existing Neofetch installation. If it is missing, the node downloads the [upstream Neofetch 7.1.0 script](https://github.com/dylanaraps/neofetch/blob/7.1.0/neofetch) once per agent process, verifies its SHA-256 digest and installs it inside the guest under `/usr/local/bin`. The guest also verifies the transferred script. APT, APK or DNF can supply missing Bash or install the distribution package if the download fails. Package availability depends on the image and network access.

Existing VPSs stay unchanged until an admin applies the setting or reinstalls the OS. To apply without a restart, open the running VPS, select **Edit → VPS branding** and click **Apply Neofetch Host**. The agent backs up the first existing root configuration with a `.before-panel` suffix. Run `neofetch` in a root terminal to verify the Host line. If setup fails, the deployment still completes and the edit page shows a warning. Retry there after checking network access and available disk space.

## Using the pool

1. Open **VM Templates → Create Template → Normal Node · LXC** or **Normal Node · KVM**. Choose a node, OS and resources, and save. You can also use an existing LXD template.
2. Open **Manage IPs** on the template card. Check the displayed bridge subnet. Enter free private IPv4 addresses separated by commas or newlines. Use the managed DHCP-enabled bridge attached to the default profile's eth0.
3. Use **Deploy VPS** on that card. Choose automatic allocation or select an available address. A nonempty pool with no free addresses blocks deployment. An empty pool keeps ordinary DHCP.
4. The panel releases the reservation after VPS deletion. To move a template to another node, first clear the pool. A live VPS keeps its address.

The pool does not provision public IPs. Use your existing port forwarding for external access. Keep addresses reserved for the pool outside the dynamic DHCP range where possible. Adding a free address to the panel alone does not reserve it in LXD until deployment. If a lease conflicts or the guest fails to acquire the selected address, check the bridge and DHCP configuration before retrying.

Once **Agent protocol** shows **v8**, close the existing terminal and open a new VPS terminal. The prompt is applied after Bash reads its startup files, including on existing containers. The prompt uses the VPS owner's panel username after @. Linux account privileges, internal container names, host terminals and SSH sessions stay unchanged.
