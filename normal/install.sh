#!/bin/bash
set -euo pipefail
umask 022
[[ $EUID == 0 && $1 == https://* && $2 =~ ^[a-f0-9]{64}$ ]] || { echo "Run as root with HTTPS panel URL and enrollment code"; exit 1; }
export PATH=/snap/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl python3-websockets python3-psutil python3-yaml
if ! command -v lxd >/dev/null || { [[ ! -e /snap/bin/lxd ]] && ! lxd --version >/dev/null 2>&1; }; then
  apt-get install -y snapd
  systemctl enable --now snapd.socket
  snap wait system seed.loaded
  snap install lxd --channel=5.21/stable
fi
hash -r
lxd waitready
pools=$(lxc storage list -f csv -c n)
if [[ -z "$pools" ]]; then
  lxd init --auto --storage-backend btrfs
fi
lxc profile show default | grep -q 'type: nic' || { echo 'Configure an eth0 NIC on the default profile'; exit 1; }
lxc profile show default | grep -q 'path: /' || { echo 'Configure a root disk on the default profile'; exit 1; }
umask 077
install -d -m 700 /opt/alpm-node
cd /opt/alpm-node
curl -fsS "$1/normal/agent" -o agent.new
/usr/bin/python3 -m py_compile agent.new
mv agent.new agent.py
printf '%s\n' "$1" > panel
printf '%s' "$2" > secret
cat >/etc/systemd/system/alpm-node.service <<'UNIT'
[Unit]
Description=ALPM Normal Node
Wants=network-online.target
After=network-online.target snapd.service
[Service]
WorkingDirectory=/opt/alpm-node
Environment=PATH=/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/bin/python3 -u /opt/alpm-node/agent.py
Restart=always
RestartSec=5
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable alpm-node
systemctl restart alpm-node
echo 'Agent started. Check journalctl -u alpm-node for connection status.'
