#!/bin/bash
# Exercise the installer through a pipe with simulated hosts, no root or daemon.
set -euo pipefail
cd "$(dirname "$0")"
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
export sandbox
cat > "$sandbox/helpers" <<'MOCK'
apt-get(){ cat >/dev/null; }
timeout(){ :; }
lxd(){ :; }
snap(){ :; }
df(){ printf 'Avail\n128849018880\n'; }
curl(){ printf 'def sample(): return {}\n' > "${@: -1}"; }
systemctl(){
  case "$1" in
    is-active) test -f "$sandbox/up";;
    restart) touch "$sandbox/up"; echo paired > secret;;
  esac
}
lxc(){
  echo "$*" >> "$sandbox/actions"
  case "$1 $2" in
    'profile show') cat "$sandbox/profile";;
    'storage list') echo "$POOLS";;
    'network list') echo "$BRIDGE";;
    'network show') echo 'managed: true';;
    'list -f') echo "$guests";;
    'storage create'|'network create'|'profile device') return 0;;
    *) exit 99;;
  esac
}
MOCK
sed -e 's/\$EUID == 0/1 == 1/' -e "s|/opt/alpm-node|$sandbox/node|g;s|/etc/systemd/system/alpm-node.service|$sandbox/unit|g" install.sh >> "$sandbox/helpers"
export ALPM_POOL_DRIVER=btrfs
export POOLS='' BRIDGE='' guests=''
run_case(){
  : > "$sandbox/actions"
  rm -f "$sandbox/up"
  bash -s -- https://panel.example "$(printf '%064d' 1)" < "$sandbox/helpers" > "$sandbox/output" 2>&1 || { cat "$sandbox/output"; return 1; }
}
echo 'devices: {}' > "$sandbox/profile"
run_case
grep -q 'Node paired' "$sandbox/output"
grep -q 'storage create alpm btrfs size=96GiB' "$sandbox/actions"
grep -q 'network create lxdbr0' "$sandbox/actions"
ALPM_POOL_DRIVER=zfs run_case
grep -q 'storage create alpm zfs size=96GiB' "$sandbox/actions"
ALPM_POOL_DRIVER=lvm run_case
grep -q 'storage create alpm lvm size=96GiB' "$sandbox/actions"
ALPM_POOL_PERCENT=70 run_case
grep -q 'size=84GiB' "$sandbox/actions"
if ALPM_POOL_PERCENT=100 run_case; then exit 1; fi
POOLS=existing
BRIDGE=lxdbr0
run_case
! grep -q ' create ' "$sandbox/actions" || exit 1
grep -q 'pool=existing' "$sandbox/actions"
echo 'devices: {root: {type: disk, path: /, pool: existing}}' > "$sandbox/profile"
run_case
grep -q 'default eth0' "$sandbox/actions"
guests=existing
if run_case; then exit 1; fi
grep -q 'Existing instances' "$sandbox/output"
echo 'devices: {root: {type: disk, path: /, pool: existing}, eth0: {type: nic}}' > "$sandbox/profile"
run_case
grep -q 'Reusing default profile' "$sandbox/output"
echo '# enable-management' >> "$sandbox/node/agent.py"
if run_case; then exit 1; fi
grep -q 'Protected monitoring' "$sandbox/output"
echo 'PASS fresh, existing, partial, occupied, configured and protected hosts'
