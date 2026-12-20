#!/bin/bash
# Keep the entire installer in a function so child processes cannot eat the
# remaining script when the panel pipes it into bash.
set -Eeuo pipefail
stage=validation
trap 'echo "ALPM failed during $stage (line $LINENO, exit $?). Check the error above." >&2' ERR
step() { stage=$1; printf '\n[ALPM] %s\n' "$stage"; }
fail() { echo "ALPM: $*" >&2; exit 1; }

setup_lxd() {
  step "waiting for LXD"
  timeout 120 lxd waitready
  local profile missing pools bridge free size instances
  profile=$(lxc profile show default)
  missing=$(printf '%s' "$profile" | /usr/bin/python3 -c '
import sys,yaml
devices=yaml.safe_load(sys.stdin).get("devices") or {}
for name,device in devices.items():
    if device.get("type")=="disk" and device.get("path")=="/" and name!="root":
        sys.exit("Existing root disk must be named root for ALPM")
if "root" in devices:
    root=devices["root"]
    if root.get("type")!="disk" or root.get("path")!="/" or not root.get("pool"):
        sys.exit("Existing root device is incompatible with ALPM")
if "eth0" in devices and devices["eth0"].get("type")!="nic":
    sys.exit("Existing eth0 is not a NIC")
print(" ".join(k for k in ("root","eth0") if k not in devices))')
  if [[ -z "$missing" ]]; then echo "Reusing default profile"; return 0; fi
  instances=$(lxc list -f csv -c n)
  [[ -z "$instances" ]] || fail "Existing instances found. Configure missing default devices manually: $missing"
  if [[ "$missing" == *root* ]]; then
    step "configuring storage"
    pools=$(lxc storage list -f csv -c n)
    if [[ -z "$pools" ]]; then
      free=$(df -B1 --output=avail /var | awk 'NR==2 {print int($1/1073741824)}')
      local pct=${ALPM_POOL_PERCENT:-80}
      [[ "$pct" =~ ^([1-9]|[1-8][0-9]|90)$ ]] || fail "ALPM_POOL_PERCENT must be 1 to 90"
      size=$((free * pct / 100))
      if (( size > free - 5 )); then size=$((free - 5)); fi
      (( size >= 2 )) || fail "Insufficient space on /var for LXD storage"
      # A Btrfs subvolume shares statfs totals with its parent pool.
      # Prefer a quota-aware dataset, then an independent ext4 filesystem.
      local driver=${ALPM_POOL_DRIVER:-auto}
      if [[ "$driver" == auto ]]; then
        if [[ -d /sys/module/zfs ]] || modprobe zfs 2>/dev/null; then
          driver=zfs
        elif [[ -d /sys/module/dm_thin_pool ]] || modprobe dm_thin_pool 2>/dev/null; then
          driver=lvm
        else
          fail "No ZFS or LVM thin support. Enable one on the host or explicitly choose ALPM_POOL_DRIVER=btrfs for shared disk reporting."
        fi
      fi
      echo "Creating a ${size} GiB $driver loop pool"
      case "$driver" in
        zfs) lxc storage create alpm zfs "size=${size}GiB" volume.zfs.use_refquota=true ;;
        lvm) lxc storage create alpm lvm "size=${size}GiB" lvm.use_thinpool=true volume.block.filesystem=ext4 ;;
        btrfs) lxc storage create alpm btrfs "size=${size}GiB" ;;
        *) fail "ALPM_POOL_DRIVER must be auto, zfs, lvm or btrfs" ;;
      esac
      pools=alpm
    fi
    [[ "$pools" != *$'\n'* ]] || fail "Multiple storage pools. Select the default profile root pool manually."
    lxc profile device add default root disk path=/ "pool=$pools"
  fi
  if [[ "$missing" == *eth0* ]]; then
    step "configuring LXD networking"
    bridge=$(lxc network list -f csv -c n | awk '$0=="lxdbr0" {print}')
    if [[ -z "$bridge" ]]; then
      lxc network create lxdbr0 ipv4.address=auto ipv4.nat=true ipv6.address=none
    else
      lxc network show lxdbr0 | grep '^managed: true$' >/dev/null || fail "Existing lxdbr0 is unmanaged"
    fi
    lxc profile device add default eth0 nic network=lxdbr0 name=eth0
  fi
}

install_node() {
  umask 022
  [[ $EUID == 0 && ${1:-} == https://* && ${2:-} =~ ^[a-f0-9]{64}$ ]] || fail "Run as root with HTTPS panel URL and enrollment code"
  export PATH=/snap/bin:/usr/sbin:/usr/bin:/sbin:/bin
  export DEBIAN_FRONTEND=noninteractive
  local dir=/opt/alpm-node panel=${1%/} tmp
  if [[ -f "$dir/agent.py" ]] && grep -q 'enable-management' "$dir/agent.py"; then
    fail "Protected monitoring installation detected. Leaving this agent unchanged."
  fi
  if [[ -s "$dir/secret" ]] && systemctl is-active --quiet alpm-node && [[ ${ALPM_REENROLL:-0} != 1 ]]; then
    fail "Agent already running. For intentional key rotation only, use ALPM_REENROLL=1 before bash with a fresh command."
  fi
  step "installing dependencies"
  apt-get update
  apt-get install -y ca-certificates curl python3-websockets python3-psutil python3-yaml
  if ! command -v lxd >/dev/null || { [[ ! -e /snap/bin/lxd ]] && ! lxd --version >/dev/null 2>&1; }; then
    step "installing LXD"
    apt-get install -y snapd
    systemctl enable --now snapd.socket
    timeout 300 snap wait system seed.loaded
    snap install lxd --channel=5.21/stable
  fi
  hash -r
  setup_lxd
  step "validating agent"
  umask 077
  install -d -m 700 "$dir"
  cd "$dir"
  tmp=$(mktemp -d)
  curl -fsS --max-time 90 "$panel/normal/agent" -o "$tmp/agent.py"
  /usr/bin/python3 -m py_compile "$tmp/agent.py"
  (cd "$tmp" && /usr/bin/python3 -c 'import agent; agent.sample(); print("Resource check passed")')
  printf '%s\n' "$panel" > "$tmp/panel"
  printf '%s' "$2" > "$tmp/secret"
  step "starting agent"
  if systemctl is-active --quiet alpm-node; then systemctl stop alpm-node; fi
  mv "$tmp/agent.py" "$tmp/panel" "$tmp/secret" .
  rm -rf -- "$tmp"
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
  step "waiting for panel enrollment"
  for ((i=0; i<60; i++)); do
    if [[ -s secret && $(<secret) != "$2" ]] && systemctl is-active --quiet alpm-node; then
      echo "Node paired. Check Admin > Nodes > View Details."
      return 0
    fi
    sleep 1
  done
  fail "Enrollment not confirmed. Check journalctl -u alpm-node -n 20 and use a fresh key if expired."
}
install_node "$@" </dev/null
