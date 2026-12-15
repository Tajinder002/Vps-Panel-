"""ALPM outbound Linux agent. Only instances marked with user.alpm are managed."""

import asyncio, base64, json, os, platform, pty, re, signal, subprocess, time
from pathlib import Path
import psutil
from websockets.legacy.client import connect

images = set()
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
    result = set()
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
                        result.add(remote + ":" + name)
        except Exception as e:
            print(remote, str(e))
    return result


def sample():
    ram = psutil.virtual_memory()
    disk = psutil.disk_usage("/")
    total, free = disk.total, disk.free
    try:
        pool = read("profile", "show", "default")["devices"]["root"]["pool"]
        st = json.loads(lxc("query", "/1.0/storage-pools/" + pool + "/resources"))[
            "space"
        ]
        total = st["total"]
        free = max(0, total - st["used"])
    except Exception:
        pass
    net = psutil.net_io_counters()
    host = dict(
        cpu=psutil.cpu_percent() / 100,
        cpus=os.cpu_count(),
        mem=ram.total - ram.available,
        maxmem=ram.total,
        freeRam=ram.available,
        disk=total - free,
        maxdisk=total,
        freeDisk=min(free, disk.free),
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


def configure(n, d):
    cfg = read("config", "show", n)
    devices = cfg["devices"]
    profile = read("profile", "show", "default")["devices"]
    for k in ["root", "eth0"]:
        if k not in devices:
            devices[k] = profile[k]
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
            "boot.autostart": "false",
            "limits.memory.swap": "true" if d["swap"] else "false",
        }
    )
    if d["swap"]:
        if not Path("/sys/fs/cgroup/cgroup.controllers").exists():
            raise ValueError("Swap quota needs cgroup v2")
        c["raw.lxc"] = "lxc.cgroup2.memory.swap.max = " + str(int(d["swap"]) * 2**20)
    else:
        c.pop("raw.lxc", None)
    lxc("config", "edit", n, stdin=json.dumps(cfg))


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


def operation(op, d):
    n = instance(d["vmid"])
    if op != "create":
        managed(n)
    if op in ("create", "reinstall"):
        if d["image"] not in images:
            raise ValueError("Image unavailable")
        if op == "create":
            lxc("init", d["image"], n, timeout=240)
        else:
            if read("list", n)[0]["status"] == "Running":
                lxc("stop", n, "--force")
            lxc("rebuild", d["image"], n, timeout=240)
        try:
            configure(n, d)
            lxc("start", n)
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
        except Exception:
            if op == "create":
                lxc("delete", n, "--force")
            raise
    elif op == "password":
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
            lxc(
                *args,
                "add",
                n,
                key,
                "proxy",
                "listen=" + proto + ":" + addr + ":" + str(int(d["host"])),
                "connect=" + proto + ":127.0.0.1:" + str(int(d["guest"]))
            )
    elif op in ("start", "stop", "delete", "shutdown", "reset", "reboot"):
        cmd = {"reboot": "restart", "reset": "restart", "shutdown": "stop"}.get(op, op)
        lxc(cmd, n, *(["--force"] if op in ("stop", "delete", "reset") else []))
    else:
        raise ValueError("Unsupported command")
    return "OK"


async def job(ws, m):
    d = m["data"]
    reply = {"key": m.get("key")}
    try:
        async with locks.setdefault(d["vmid"], asyncio.Lock()):
            reply["result"] = await asyncio.to_thread(operation, m["op"], d)
    except Exception as e:
        reply["error"] = str(e)[:350]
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


async def terminal(ws, m):
    key = m["term"]
    if m.get("end"):
        return close_shell(key)
    if m.get("open"):
        args = ["/bin/bash", "-l"]
        if m["vmid"]:
            n = instance(m["vmid"])
            await asyncio.to_thread(managed, n)
            args = ["lxc", "exec", n, "--mode=interactive", "--", "/bin/sh", "-l"]
        pid, fd = pty.fork()
        if not pid:
            os.environ["TERM"] = "xterm-256color"
            os.chdir("/root")
            try:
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


async def refresh():
    global images
    while True:
        found = await asyncio.to_thread(discover)
        if found:
            images = found
        await asyncio.sleep(1800 if images else 60)


async def report(ws):
    while True:
        await ws.send(json.dumps(await asyncio.to_thread(sample)))
        await asyncio.sleep(5)


async def receive(ws):
    async for raw in ws:
        m = json.loads(raw)
        if "secret" in m:
            Path("secret.tmp").write_text(m["secret"])
            os.replace("secret.tmp", "secret")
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


async def main():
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
