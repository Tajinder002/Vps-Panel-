"""ALPM outbound Linux agent. Only instances marked with user.alpm are managed."""

import uuid
import ipaddress
import hashlib
import functools
import fcntl, struct, termios
import asyncio, base64, json, os, platform, pty, re, signal, subprocess, time
from pathlib import Path
import psutil
from websockets.legacy.client import connect

images = set()
fingerprints = {}
refresh_lock = asyncio.Lock()
current_items = []
previous = {}
shells = {}
locks = {}


def lxc(*args, stdin="", timeout=60):
    p = subprocess.run(
        ["lxc", *args], input=stdin, text=True, capture_output=True, timeout=timeout
    )
    if p.returncode:
        raise RuntimeError(p.stderr.strip()[:300] or "LXD command failed")
    return p.stdout


def read(*args):
    if args[:2] in (("profile", "show"), ("config", "show")):
        import yaml

        return yaml.safe_load(lxc(*args))
    return json.loads(lxc(*args, "--format=json"))


def instance(i):
    return "alpm-" + str(int(i))


def managed(n):
    if lxc("config", "get", n, "user.alpm").strip() != n:
        raise ValueError("Unmanaged instance")


def discover():
    global fingerprints
    index = {}
    result = set()
    # Keep the alias map across agent restarts, but offer fallback images
    # only after verifying the fingerprint is still stored on this host.
    cache = Path("image-aliases.json")
    prior = dict(fingerprints)
    if not prior:
        try:
            saved = json.loads(cache.read_text())
            if isinstance(saved, dict):
                prior = saved
        except (OSError, ValueError):
            pass
    failed = set()
    arch = platform.machine()
    for remote in ("images", "ubuntu"):
        try:
            for image in read("image", "list", remote + ":"):
                if image.get("type") != "container" or image["architecture"] != arch:
                    continue
                for a in image.get("aliases") or []:
                    name = a["name"]
                    if re.fullmatch(r"[a-zA-Z0-9._/-]+", name) and not re.search(
                        r"desktop|cloud|arm64|amd64", name
                    ):
                        key = remote + ":" + name
                        result.add(key)
                        fp = image.get("fingerprint", "")
                        if re.fullmatch("[a-f0-9]{64}", fp):
                            index[key] = fp
        except Exception as e:
            failed.add(remote)
            print(remote, str(e))
    if failed:
        try:
            local = {i.get("fingerprint") for i in read("image", "list", "local:")
                     if i.get("type") == "container" and i.get("architecture") == arch}
        except Exception as exc:
            print("Local image check failed", exc)
            local = set()
        for alias, fp in prior.items():
            if (alias.partition(":")[0] in failed and isinstance(fp, str)
                    and re.fullmatch("[0-9a-f]{64}", fp) and fp in local):
                result.add(alias)
                index.setdefault(alias, fp)
    if not failed and index:
        try:
            tmp = cache.with_suffix(".tmp")
            tmp.write_text(json.dumps(index))
            tmp.replace(cache)
        except OSError as exc:
            print("Image alias cache unavailable", exc)
    fingerprints = index
    return result


def local_catalog():
    bases = {(x.get("config") or {}).get("volatile.base_image") for x in read("list")}
    result = []
    for item in read("image", "list", "local:"):
        fp = item.get("fingerprint", "")
        if item.get("type") != "container" or not re.fullmatch("[0-9a-f]{64}", fp):
            continue
        aliases = [a["name"] for a in item.get("aliases") or []]
        owned = len(aliases) == 1 and re.fullmatch("alpm-cache-[a-f0-9]{32}", aliases[0])
        used = fp in bases or bool(item.get("used_by"))
        result.append(dict(
            fingerprint=fp,
            label=(item.get("properties") or {}).get("description") or ", ".join(aliases) or fp[:12],
            size=int(item.get("size") or 0),
            inUse=used,
            removable=bool(owned and not used and not item.get("public")),
        ))
    return result


def image_operation(d):
    action = d["action"]
    if action == "download":
        source = d["image"]
        if source not in images:
            raise ValueError("Image unavailable. Refresh the catalog.")
        fingerprint = fingerprints.get(source)
        if not fingerprint:
            raise ValueError("Missing image fingerprint. Refresh the catalog.")
        if any(i["fingerprint"] == fingerprint for i in local_catalog()):
            raise ValueError("Already cached")
        remote = source.split(":")[0]
        lxc("image", "copy", remote + ":" + fingerprint, "local:", "--alias",
            "alpm-cache-" + uuid.uuid4().hex, timeout=900)
    elif action == "remove":
        fp = d["fingerprint"]
        if not any(i["fingerprint"] == fp and i["removable"] for i in local_catalog()):
            raise ValueError("Image is protected, in use or no longer present")
        lxc("image", "delete", "local:" + fp)
    elif action != "list":
        raise ValueError("Unknown image operation")
    if action != "list":
        return "OK"
    local = local_catalog()
    cached = {x["fingerprint"] for x in local}
    return dict(local=local, remote=sorted(images),
                cached=sorted(k for k in images if fingerprints.get(k) in cached))


def sample():
    ram = psutil.virtual_memory()
    disk = psutil.disk_usage("/")
    total = free = 0
    pool = None
    try:
        pool = read("profile", "show", "default")["devices"]["root"]["pool"]
        st = json.loads(lxc("query", "/1.0/storage-pools/" + pool + "/resources"))[
            "space"
        ]
        total = int(st["total"])
        free = max(0, total - int(st["used"]))
        if total <= 0 or free > total:
            raise ValueError("Invalid pool size")
    except Exception as exc:
        print("LXD storage unavailable:", exc)
        total = free = 0
    net = psutil.net_io_counters()
    host = dict(
        cpu=psutil.cpu_percent() / 100,
        cpus=os.cpu_count(),
        mem=ram.total - ram.available,
        maxmem=ram.total,
        freeRam=ram.available,
        disk=total - free,
        maxdisk=total,
        freeDisk=free,
        hostTotal=disk.total,
        hostFree=disk.free,
        pool=pool,
        protocol=6,
        netin=net.bytes_recv,
        netout=net.bytes_sent,
        uptime=time.time() - psutil.boot_time(),
    )
    items = []
    for x in read("list"):
        n = x["name"]
        cfg = x.get("config") or {}
        if not re.fullmatch("alpm-[0-9]+", n) or cfg.get("user.alpm") != n:
            continue
        s = x.get("state") or {}
        now = time.monotonic()
        cpu = (s.get("cpu") or {}).get("usage", 0) / 1e9
        last, old = previous.get(n, (now, cpu))
        previous[n] = (now, cpu)
        cores = int(cfg.get("limits.cpu", 1))
        nic = (s.get("network") or {}).get("eth0", {}).get("counters", {})
        root = (s.get("disk") or {}).get("root", {})
        try:
            uptime = (
                time.time() - psutil.Process(s["pid"]).create_time()
                if s.get("pid", 0) > 0
                else 0
            )
        except psutil.Error:
            uptime = 0
        items.append(
            dict(
                vmid=int(n[5:]),
                boot=cfg.get("boot.autostart", "restore"),
                status=x["status"].lower(),
                cpu=max(0, (cpu - old) / max(0.01, now - last) / cores),
                cpus=cores,
                mem=(s.get("memory") or {}).get("usage", 0),
                maxmem=int(cfg.get("user.memory", 0)) * 2**20,
                disk=root.get("usage", 0),
                maxdisk=int(cfg.get("user.disk", 0)) * 2**30,
                netin=nic.get("bytes_received", 0),
                netout=nic.get("bytes_sent", 0),
                uptime=uptime,
            )
        )
    current_items[:] = items
    return dict(items=items, host=host, images=sorted(images))


def bridge_info(nic, addresses, owner=None):
    bridge = nic.get("network", "")
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+", bridge):
        raise ValueError("eth0 needs an LXD managed bridge")
    url = "/1.0/networks/" + bridge
    info = json.loads(lxc("query", url))
    cfg = info["config"]
    if (not info.get("managed") or info["type"] != "bridge"
            or cfg.get("ipv4.dhcp", "true").lower() not in ("true", "yes", "1", "on")):
        raise ValueError("Enable DHCP on the managed LXD bridge")
    iface = ipaddress.IPv4Interface(cfg.get("ipv4.address", "none"))
    network = iface.network
    if network.prefixlen > 30 or not any(network.subnet_of(ipaddress.IPv4Network(block))
            for block in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise ValueError("Use a private IPv4 subnet on the LXD bridge")
    if addresses:
        leases = json.loads(lxc("query", url + "/leases"))
        occupied = {x["address"] for x in leases if not owner or x.get("hostname") != owner}
        for instance_info in read("list"):
            if instance_info["name"] == owner:
                continue
            for dev in instance_info.get("expanded_devices", {}).values():
                if dev.get("network") == bridge or dev.get("parent") == bridge:
                    occupied.add(dev.get("ipv4.address"))
        for address in addresses:
            ip = ipaddress.IPv4Address(address)
            if ip not in network or ip in (iface.ip, network.network_address, network.broadcast_address):
                raise ValueError(f"{ip} is not a usable host on {network}")
            if address in occupied:
                raise ValueError(f"{ip} is already in use on {bridge}")
    return dict(name=bridge, gateway=str(iface.ip), prefix=network.prefixlen, subnet=str(network))


def configure(n, d):
    cfg = read("config", "show", n)
    devices = cfg["devices"]
    profile = read("profile", "show", "default")["devices"]
    for k in ["root", "eth0"]:
        if k not in devices:
            devices[k] = profile[k]
    if d.get("ipv4"):
        bridge_info(devices["eth0"], [d["ipv4"]], n)
        devices["eth0"]["ipv4.address"] = d["ipv4"]
    devices["root"]["size"] = str(int(d["disk"])) + "GiB"
    if d["rate"]:
        devices["eth0"]["limits.max"] = str(int(d["rate"])) + "Mbit"
    else:
        devices["eth0"].pop("limits.max", None)
    c = cfg["config"]
    c.update(
        {
            "user.alpm": n,
            "user.disk": str(d["disk"]),
            "user.memory": str(d["memory"]),
            "limits.cpu": str(int(d["cores"])),
            "limits.memory": str(int(d["memory"])) + "MiB",
            "security.privileged": "false",
            "limits.memory.swap": "true" if d["swap"] else "false",
        }
    )
    # An unset key restores LXD's last state. True would also start
    # containers that the owner deliberately stopped.
    if d.get("startup", "restore") == "restore":
        c.pop("boot.autostart", None)
    else:
        c["boot.autostart"] = "false"
    if d["swap"]:
        if not Path("/sys/fs/cgroup/cgroup.controllers").exists():
            raise ValueError("Swap quota needs cgroup v2")
        c["raw.lxc"] = "lxc.cgroup2.memory.swap.max = " + str(int(d["swap"]) * 2**20)
    else:
        c.pop("raw.lxc", None)
    lxc("config", "edit", n, stdin=json.dumps(cfg))


# The upstream 7.1.0 script includes its MIT license. Download at most once
# per agent process and never run it on the host.
NEOFETCH_SHA256 = "3dc33493e54029fb1528251552093a9f9a2894fcf94f9c3a6f809136a42348c7"


@functools.lru_cache(maxsize=1)
def neofetch_source():
    result = subprocess.run(
        ["curl", "-fsS", "--proto", "=https", "--max-time", "15",
         "--max-filesize", "524288",
         "https://raw.githubusercontent.com/dylanaraps/neofetch/7.1.0/neofetch"],
        capture_output=True, check=True, timeout=20,
    )
    if hashlib.sha256(result.stdout).hexdigest() != NEOFETCH_SHA256:
        raise ValueError("Neofetch download failed verification")
    return result.stdout.decode("utf-8")


def install_neofetch(n):
    # The script and package managers below run only in the guest.
    cmd = ("exec", n, "--mode=non-interactive", "--", "/bin/sh", "-ec")
    try:
        source = neofetch_source()
    except (OSError, ValueError, subprocess.SubprocessError):
        # A network-restricted node may still have working guest mirrors.
        source = ""
    lxc(*cmd, r"""
command -v neofetch >/dev/null && exit 0
install_package() {
    if command -v apk >/dev/null; then
        apk add --no-cache "$1"
    elif command -v apt-get >/dev/null; then
        export DEBIAN_FRONTEND=noninteractive
        apt-get -o Acquire::Retries=1 -o Acquire::http::Timeout=10 update -qq
        apt-get -o DPkg::Lock::Timeout=20 install -qq -y --no-install-recommends "$1"
    elif command -v dnf >/dev/null; then
        dnf -q -y install "$1"
    else
        echo "No supported package manager for $1" >&2
        exit 1
    fi
}
if [ "$1" = package ]; then
    install_package neofetch </dev/null
else
    if ! command -v bash >/dev/null; then install_package bash </dev/null; fi
    dest=/usr/local/bin/neofetch
    mkdir -p /usr/local/bin
    tmp=$(mktemp /usr/local/bin/.neofetch.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    cat >"$tmp"
    echo "$2  $tmp" | sha256sum -c - >/dev/null
    chmod 755 "$tmp"
    ln "$tmp" "$dest"
fi
command -v neofetch >/dev/null
""", "install-neofetch", "script" if source else "package", NEOFETCH_SHA256,
        stdin=source, timeout=150)


def neofetch_host(n, label):
    """Configure root’s Host label and install Neofetch if needed."""
    if not isinstance(label, str) or not re.fullmatch(r"[A-Za-z0-9 ._-]{0,48}", label):
        raise ValueError("Invalid Neofetch Host label")
    # Never execute guest config. Build a replacement in the same directory
    # and keep the first original for recovery. Empty label removes our line.
    script = r"""
set -eu
umask 077
dir="$HOME/.config/neofetch"
file="$dir/config.conf"
if [ ! -e "$file" ] && [ -f "$dir/config" ]; then file="$dir/config"; fi
if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
    echo "Expected a regular Neofetch config" >&2
    exit 1
fi
if [ -z "$1" ] && [ ! -f "$file" ]; then exit 0; fi
mkdir -p "$dir"
tmp=$(mktemp "$dir/.panel.XXXXXX")
trap 'rm -f "$tmp"' EXIT
if [ -f "$file" ]; then
    if [ -z "$1" ] && ! grep -q '# alpm-neofetch-host$' "$file"; then exit 0; fi
    if [ ! -e "$file.before-panel" ] && [ ! -L "$file.before-panel" ]; then
        cp -p "$file" "$file.before-panel"
    fi
    awk '
        /^get_model\(\) .*# alpm-neofetch-host$/ { next }
        /^[[:space:]]*prin "Host" "(VIP Host|LXD Container)"[[:space:]]*$/ {
            print "    info \"Host\" model"; next
        }
        { print }
    ' "$file" >"$tmp"
fi
if [ -n "$1" ]; then
    printf "get_model() { model='%s'; } # alpm-neofetch-host\\n" "$1" >>"$tmp"
fi
mv -f "$tmp" "$file"
if [ -n "$1" ] && ! command -v neofetch >/dev/null; then echo install; fi
"""
    result = lxc("exec", n, "--mode=non-interactive", "--env", "HOME=/root",
        "--", "/bin/sh", "-ec", script, "panel-neofetch", label)
    if result.strip() == "install":
        install_neofetch(n)


def credentials(n, d):
    user = d["username"]
    if not re.fullmatch("[a-z_][a-z0-9_-]{0,30}", user):
        raise ValueError("Invalid username")
    lxc(
        "exec",
        n,
        "--mode=non-interactive",
        "--",
        "/bin/sh",
        "-ec",
        'id "$1" >/dev/null 2>&1 || { if command -v useradd >/dev/null; then useradd -m "$1"; else adduser -D "$1"; fi; }; chpasswd',
        "setup",
        user,
        stdin=user + ":" + d["password"] + "\n",
    )


def image_source(alias):
    fp = fingerprints.get(alias)
    if fp and any(item["fingerprint"] == fp for item in read("image", "list", "local:")):
        return "local:" + fp
    return alias


def operation(op, d, progress=lambda stage: None):
    if op == "bridge":
        nic = read("profile", "show", "default")["devices"]["eth0"]
        return bridge_info(nic, d["addresses"])
    n = instance(d["vmid"])
    if op != "create":
        managed(n)
    if op in ("create", "reinstall"):
        if d["image"] not in images:
            raise ValueError("Image unavailable")
        progress("image")
        source = image_source(d["image"])
        snapshot = None
        running = False
        if op == "create":
            progress("init")
            lxc("init", source, n, timeout=900)
        else:
            running = read("list", n)[0]["status"] == "Running"
            snapshot = "before-reinstall-" + uuid.uuid4().hex
            # Refuse destructive work unless the recovery point exists.
            lxc("snapshot", n, snapshot, timeout=900)
        try:
            if snapshot:
                if running:
                    lxc("stop", n, "--timeout=30")
                lxc("rebuild", source, n, timeout=900)
            progress("configure")
            configure(n, d)
            progress("start")
            lxc("start", n)
            progress("credentials")
            for i in range(15):
                try:
                    lxc(
                        "exec",
                        n,
                        "--",
                        "sh",
                        "-ec",
                        'echo "$1" > /etc/hostname; hostname "$1"',
                        "setup",
                        d["name"],
                    )
                    credentials(n, d)
                    break
                except RuntimeError:
                    if i == 14:
                        raise
                    time.sleep(1)
            if d.get("ipv4"):
                for _ in range(30):
                    state = json.loads(lxc("query", "/1.0/instances/" + n + "/state"))
                    addresses = (state.get("network") or {}).get("eth0", {}).get("addresses", [])
                    if any(x["address"] == d["ipv4"] for x in addresses):
                        break
                    time.sleep(1)
                else:
                    raise RuntimeError("The guest did not obtain its reserved IPv4 address via DHCP")
        except Exception as original:
            if not snapshot:
                lxc("delete", n, "--force")
                raise
            try:
                if read("list", n)[0]["status"] == "Running":
                    lxc("stop", n, "--force")
                lxc("restore", n, snapshot, timeout=900)
                if running:
                    lxc("start", n)
            except Exception as recovery:
                raise RuntimeError(f"Recovery needed. Keep {n}/{snapshot}. {recovery}") from original
            raise RuntimeError(f"Reinstall failed. Restored {n}/{snapshot}. {original}") from original
        if snapshot:
            try:
                lxc("delete", n + "/" + snapshot, timeout=900)
            except Exception as exc:
                print("Snapshot retained:", snapshot, exc)
        if d.get("neofetchHost"):
            # A cosmetic failure must never roll back a working deployment.
            try:
                progress("neofetch")
                neofetch_host(n, d["neofetchHost"])
            except Exception as exc:
                print("Neofetch setting failed:", n, exc)
                return {"neofetchPending": True}
    elif op == "neofetch":
        neofetch_host(n, d["neofetchHost"])
    elif op in ("snapshot", "restore"):
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,29}", d["label"]):
            raise ValueError("Invalid snapshot name")
        label = "panel-" + d["label"]
        if op == "snapshot":
            lxc("snapshot", n, label, timeout=300)
        else:
            if read("list", n)[0]["status"] != "Stopped":
                raise ValueError("Stop the guest before restoring")
            recovery = "recovery-" + uuid.uuid4().hex
            lxc("snapshot", n, recovery, timeout=300)
            try:
                lxc("restore", n, label, timeout=300)
            except Exception as exc:
                raise RuntimeError(f"Restore failed. Recovery snapshot {n}/{recovery} retained. {exc}") from exc
            try:
                lxc("delete", n + "/" + recovery, timeout=300)
            except Exception as exc:
                print("Recovery snapshot retained", recovery, exc)
    elif op == "password":
        if read("list", n)[0]["status"] != "Running":
            raise ValueError("Start the VPS before changing its password.")
        credentials(n, d)
    elif op == "edit":
        old = read("config", "show", n)
        was_running = read("list", n)[0]["status"] == "Running"
        if was_running:
            lxc("stop", n, "--timeout=20")
        try:
            configure(n, d)
            if was_running:
                lxc("start", n)
        except Exception:
            lxc("config", "edit", n, stdin=json.dumps(old))
            if was_running:
                lxc("start", n)
            raise
    elif op == "forward":
        proto = d["proto"]
        key = "alpm-" + proto + "-" + str(int(d["host"]))
        args = ["config", "device"]
        if d["remove"]:
            lxc(*args, "remove", n, key)
        else:
            addr = "[::]" if d["ipv6"] else "0.0.0.0"
            existing = read("config", "show", n).get("devices", {}).get(key)
            if existing is not None and existing.get("type") != "proxy":
                raise ValueError("Conflicting device name")
            command = ["set", n, key] if existing is not None else ["add", n, key, "proxy"]
            lxc(
                *args, *command,
                "listen=" + proto + ":" + addr + ":" + str(int(d["host"])),
                "connect=" + proto + ":127.0.0.1:" + str(int(d["guest"]))
            )
    elif op in ("start", "stop", "delete", "shutdown", "reset", "reboot"):
        cmd = {"reboot": "restart", "reset": "restart", "shutdown": "stop"}.get(op, op)
        lxc(cmd, n, *(["--force"] if op in ("stop", "delete", "reset") else []))
    else:
        raise ValueError("Unsupported command")
    return "OK"


# Keep completed operations until the panel commits them and acknowledges.
def receipt(key):
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError("Invalid operation ID")
    return Path("result-" + key + ".json")


async def job(ws, m):
    d = m["data"]
    reply = {"key": m.get("key")}
    if m.get("tracked"):
        dest = receipt(m["key"])
        # Survives process death. Never replay a destructive command.
        marker = dest.with_suffix(".active")
        marker.write_text(str(d["vmid"]))
    try:
        async with locks.setdefault(d["vmid"], asyncio.Lock()):
            if m["op"] == "images":
                if d["action"] == "refresh":
                    await refresh_images()
                    reply["result"] = "OK"
                else:
                    reply["result"] = await asyncio.to_thread(image_operation, d)
            else:
                loop = asyncio.get_running_loop()

                def progress(stage):
                    if m.get("tracked") and m["op"] == "create":
                        packet = json.dumps(dict(progress=m["key"], stage=stage))
                        asyncio.run_coroutine_threadsafe(ws.send(packet), loop)

                reply["result"] = await asyncio.to_thread(operation, m["op"], d, progress)
    except Exception as e:
        reply["error"] = str(e)[:350]
    if m.get("tracked"):
        dest = receipt(m["key"])
        tmp = dest.with_suffix(".tmp")
        tmp.write_text(json.dumps(reply))
        os.replace(tmp, dest)
        marker.unlink(missing_ok=True)
    if m.get("key"):
        await ws.send(json.dumps(reply))


def close_shell(key):
    if key not in shells:
        return
    pid, fd = shells.pop(key)
    asyncio.get_running_loop().remove_reader(fd)
    os.close(fd)
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    asyncio.create_task(asyncio.to_thread(os.waitpid, pid, 0))


def container_shell(n, owner):
    # The owner is a prompt label only. Never pass shell syntax from a username.
    label = re.sub(r"[^a-zA-Z0-9_.-]", "-", str(owner or ""))[:64] or "vps"
    # Apply the panel prompt after startup files, which can replace both PS1
    # and PROMPT_COMMAND. The here-document leaves stdin attached to the PTY.
    startup = r"""
cd "$HOME" || cd /
if [ -x /bin/bash ] && [ -d /dev/fd ]; then
    exec /bin/bash --rcfile /dev/fd/3 -i 3<<'PANEL_RC'
exec 3<&-
if [ -r /etc/profile ]; then . /etc/profile; fi
if [ -r ~/.bash_profile ]; then . ~/.bash_profile
elif [ -r ~/.bash_login ]; then . ~/.bash_login
elif [ -r ~/.profile ]; then . ~/.profile
elif [ -r ~/.bashrc ]; then . ~/.bashrc
fi
unset PROMPT_COMMAND
PS1='\u@__OWNER__:\w\$ '
PANEL_RC
fi
unset ENV
export PS1='root@__OWNER__:# '
exec /bin/sh -i
"""
    return [
        "lxc", "exec", n, "--mode=interactive", "--env", "TERM=xterm-256color",
        "--env", "HOME=/root", "--", "/bin/sh", "-c",
        startup.replace("__OWNER__", label),
    ]


async def terminal(ws, m):
    key = m["term"]
    if m.get("end"):
        return close_shell(key)
    if m.get("open"):
        args = ["/bin/bash", "-il"]
        if m["vmid"]:
            n = instance(m["vmid"])
            await asyncio.to_thread(managed, n)
            args = container_shell(n, m.get("owner"))
        pid, fd = pty.fork()
        if not pid:
            os.environ["TERM"] = "xterm-256color"
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
                os.chdir("/root")
                os.execvp(args[0], args)
            except OSError:
                os._exit(127)
        shells[key] = (pid, fd)

        def output():
            try:
                data = os.read(fd, 8192)
            except OSError:
                data = b""
            if not data:
                close_shell(key)
            asyncio.create_task(
                ws.send(
                    json.dumps(
                        dict(
                            term=key,
                            output=base64.b64encode(data).decode(),
                            end=not data,
                        )
                    )
                )
            )

        asyncio.get_running_loop().add_reader(fd, output)
    elif key in shells:
        os.write(shells[key][1], base64.b64decode(m["input"]))


async def refresh_images():
    global images
    async with refresh_lock:
        images = await asyncio.to_thread(discover)


async def refresh():
    while True:
        await refresh_images()
        await asyncio.sleep(300 if images else 60)


async def report(ws):
    while True:
        await ws.send(json.dumps(await asyncio.to_thread(sample)))
        for path in Path(".").glob("result-*.json"):
            try:
                await ws.send(path.read_text())
            except FileNotFoundError:
                pass
        await asyncio.sleep(5)


def sync_boot(vmid, desired):
    n = instance(vmid)
    managed(n)
    if desired == "restore":
        lxc("config", "unset", n, "boot.autostart")
    elif desired == "false":
        lxc("config", "set", n, "boot.autostart", "false")


async def sync_policies(policies):
    for policy in policies:
        vmid = policy["vmid"]
        lock = locks.setdefault(vmid, asyncio.Lock())
        if lock.locked():
            continue
        async with lock:
            try:
                await asyncio.to_thread(sync_boot, vmid, policy["boot"])
            except Exception as exc:
                print("Startup policy update failed", vmid, exc)


async def receive(ws):
    async for raw in ws:
        m = json.loads(raw)
        if "probe" in m:
            key = m["probe"]
            dest = receipt(key)
            if dest.exists():
                await ws.send(dest.read_text())
            elif not dest.with_suffix(".active").exists():
                await ws.send(json.dumps(dict(key=key, error="Agent did not receive the operation. Check node state before retrying.")))
        elif "ack" in m:
            receipt(m["ack"]).unlink(missing_ok=True)
        elif "secret" in m:
            Path("secret.tmp").write_text(m["secret"])
            os.replace("secret.tmp", "secret")
        elif "bootPolicies" in m:
            asyncio.create_task(sync_policies(m["bootPolicies"]))
        elif "locked" in m:
            for vmid in m["locked"]:
                if any(
                    x["vmid"] == vmid and x["status"] == "running"
                    for x in current_items
                ):
                    asyncio.create_task(job(ws, dict(op="stop", data=dict(vmid=vmid))))
        elif "term" in m:
            try:
                await terminal(ws, m)
            except Exception:
                await ws.send(json.dumps(dict(term=m["term"], end=True)))
        elif "key" in m:
            asyncio.create_task(job(ws, m))


def recover_interrupted():
    for marker in Path(".").glob("result-*.active"):
        key = marker.stem[7:]
        dest = receipt(key)
        if not dest.exists():
            vmid = int(marker.read_text())
            tmp = dest.with_suffix(".tmp")
            tmp.write_text(json.dumps(dict(key=key, error=f"Agent restarted during operation. Inspect alpm-{vmid} and its snapshots before retrying.")))
            os.replace(tmp, dest)
        marker.unlink()


async def main():
    recover_interrupted()
    url = (
        Path("panel").read_text().strip().replace("https://", "wss://")
        + "/ws/normal-agent"
    )
    refresh_task = asyncio.create_task(refresh())
    while True:
        try:
            async with connect(
                url,
                extra_headers={
                    "Authorization": "Bearer " + Path("secret").read_text().strip()
                },
                ping_interval=15,
            ) as ws:
                print("Agent connected")
                tasks = [asyncio.create_task(f(ws)) for f in (report, receive)]
                done, pending = await asyncio.wait(
                    tasks, return_when=asyncio.FIRST_COMPLETED
                )
                for t in pending:
                    t.cancel()
                for t in done:
                    t.result()
        except Exception as e:
            print("Reconnect:", str(e))
        finally:
            for k in list(shells):
                close_shell(k)
        await asyncio.sleep(5)


if __name__ == "__main__":
    asyncio.run(main())
