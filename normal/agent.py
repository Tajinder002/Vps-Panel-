"""ALPM outbound Linux agent. Only instances marked with user.alpm are managed."""

import uuid
import fcntl, struct, termios
import asyncio, base64, json, os, platform, pty, re, signal, subprocess, time
from pathlib import Path
import psutil
from websockets.legacy.client import connect

images = set()
image_status = 'Checking LXD image catalogs…'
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
    global fingerprints, image_status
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
    def native(item):
        names = {"amd64": "x86_64", "arm64": "aarch64"}
        arch = item.get("architecture")
        host = platform.machine()
        return (item.get("type") == "container" and
                names.get(arch, arch) == names.get(host, host))

    qualified = {}
    for remote in ("images", "ubuntu"):
        try:
            for image in read("image", "list", remote + ":"):
                if not native(image):
                    continue
                for a in image.get("aliases") or []:
                    name = a["name"]
                    if re.fullmatch(r"[a-zA-Z0-9._/-]+", name) and not re.search(
                        r"desktop|cloud", name
                    ):
                        if re.search(r"amd64|arm64", name):
                            qualified[remote + ":" + name] = image.get("fingerprint") or ""
                            continue
                        key = remote + ":" + name
                        result.add(key)
                        fp = image.get("fingerprint", "")
                        if re.fullmatch("[a-f0-9]{64}", fp):
                            index[key] = fp
        except Exception as e:
            failed.add(remote)
            print(remote, str(e))
    if not result:
        for alias, fp in qualified.items():
            if re.fullmatch("[0-9a-f]{64}", fp):
                result.add(alias)
                index[alias] = fp
    local_error = False
    if failed or not result:
        try:
            local = {i["fingerprint"]: i for i in read("image", "list", "local:")
                     if native(i) and re.fullmatch("[0-9a-f]{64}", i.get("fingerprint") or "")}
        except Exception as exc:
            print("Local image check failed", exc)
            local_error = True
            local = {}
        for alias, fp in prior.items():
            if (alias.partition(":")[0] in failed and isinstance(fp, str)
                    and re.fullmatch("[0-9a-f]{64}", fp) and fp in local):
                result.add(alias)
                index.setdefault(alias, fp)
        # A fresh agent may have no alias cache even though LXD already
        # holds usable images. Resolve local choices by fingerprint only.
        if not result:
            for fp, item in local.items():
                # Never publish arbitrary private host images to VPS owners.
                if not any(re.fullmatch("alpm-cache-[a-f0-9]{32}", a.get("name",""))
                           for a in item.get("aliases") or []):
                    continue
                props = item.get("properties") or {}
                label = "/".join(str(props[k]) for k in ("os","release") if props.get(k))
                label = re.sub(r"[^a-zA-Z0-9._/-]", "-", label).strip("/") or "container"
                alias = "local:" + label[:72] + "/" + fp[:12]
                result.add(alias)
                index[alias] = fp
    image_status = ""
    if not result:
        image_status = ("Cannot reach LXD remotes " + ", ".join(sorted(failed)) +
                        ". Check node DNS and outbound HTTPS." if failed else
                        "No compatible LXD container images for " + platform.machine() + ".")
        if local_error:
            image_status += " Could not read local images."
    # Retain failed remotes on disk for future retries. Only offer
    # aliases verified above against the local storage pool.
    saved_index = {k: v for k, v in prior.items() if k.partition(":")[0] in failed}
    saved_index.update(index)
    if saved_index != prior:
        try:
            tmp = cache.with_suffix(".tmp")
            tmp.write_text(json.dumps(saved_index))
            tmp.replace(cache)
        except OSError as exc:
            print("Image alias cache unavailable", exc)
    fingerprints = saved_index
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
        protocol=5,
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
    return dict(items=items, host=host, images=sorted(images), imageStatus=image_status)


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
            "limits.memory.swap": "true" if d["swap"] else "false",
        }
    )
    if d.get("image"):
        c["user.alpm.image"] = d["image"]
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
    if alias.startswith("local:"):
        raise ValueError("Local image missing. Refresh the catalog.")
    return alias


def operation(op, d, progress=lambda stage: None):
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
    elif op in ("snapshot", "restore"):
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,29}", d["label"]):
            raise ValueError("Invalid snapshot name")
        label = "panel-" + d["label"]
        if op == "snapshot":
            lxc("config", "set", n, "user.alpm.image", d["image"])
            lxc("snapshot", n, label, timeout=300)
        else:
            if read("list", n)[0]["status"] != "Stopped":
                raise ValueError("Stop the guest before restoring")
            current = read("config", "show", n)
            recovery = "recovery-" + uuid.uuid4().hex
            lxc("snapshot", n, recovery, timeout=300)
            try:
                lxc("restore", n, label, timeout=300)
                restored = read("config", "show", n)
                image = restored["config"].get("user.alpm.image", "local:unknown")
                # Keep the current resource plan and port mappings, but
                # preserve the restored filesystem's LXD image metadata.
                restored["devices"] = current["devices"]
                for key in ("boot.autostart", "limits.cpu", "limits.memory",
                            "limits.memory.swap", "raw.lxc", "user.memory", "user.disk"):
                    restored["config"].pop(key, None)
                    if key in current["config"]:
                        restored["config"][key] = current["config"][key]
                lxc("config", "edit", n, stdin=json.dumps(restored))
            except Exception as exc:
                try:
                    lxc("restore", n, recovery, timeout=300)
                except Exception as rollback:
                    raise RuntimeError(f"Recovery needed: {n}/{recovery}. {rollback}") from exc
                raise RuntimeError(f"Restore failed. Rolled back to {n}/{recovery}. {exc}") from exc
            try:
                lxc("delete", n + "/" + recovery, timeout=300)
            except Exception as exc:
                print("Recovery snapshot retained", recovery, exc)
            return {"image": image}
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


async def terminal(ws, m):
    key = m["term"]
    if m.get("end"):
        return close_shell(key)
    if m.get("open"):
        args = ["/bin/bash", "-il"]
        if m["vmid"]:
            n = instance(m["vmid"])
            await asyncio.to_thread(managed, n)
            args = [
                "lxc", "exec", n, "--mode=interactive", "--env", "TERM=xterm-256color",
                "--env", "HOME=/root", "--", "/bin/sh", "-c",
                'cd /root || cd /; '
                'if [ -x /bin/bash ]; then exec /bin/bash -il; fi; exec /bin/sh -il',
            ]
        pid, fd = pty.fork()
        if not pid:
            os.environ["TERM"] = "xterm-256color"
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
                os.chdir(os.path.expanduser("~"))
                os.execvp(args[0], args)
            except OSError:
                os._exit(127)
        shells[key] = (pid, fd)
        if m.get('stream'):
            return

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
        try:
            await refresh_images()
        except Exception as exc:
            print("Image discovery failed, retrying:", exc)
            await asyncio.sleep(60)
            continue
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


streams = {}


async def wait_fd(fd, write=False):
    loop = asyncio.get_running_loop()
    ready = loop.create_future()
    add = loop.add_writer if write else loop.add_reader
    remove = loop.remove_writer if write else loop.remove_reader
    def wake():
        if not ready.done():
            ready.set_result(None)
    add(fd, wake)
    try:
        await ready
    finally:
        remove(fd)


async def pump_terminal(ws, fd, bridge):
    # Bound the amount of output in transit until xterm has parsed it.
    window = 262144
    credit = window
    resume = asyncio.Event()

    async def output():
        nonlocal credit
        while True:
            if not credit:
                resume.clear()
                await resume.wait()
            size = min(32768, credit)
            if bridge:
                data = await bridge.stdout.read(size)
            else:
                try:
                    data = os.read(fd, size)
                except BlockingIOError:
                    await wait_fd(fd)
                    continue
                except OSError as exc:
                    if exc.errno == 5:
                        return
                    raise
            if not data:
                return
            credit -= len(data)
            await ws.send(data)

    # A stalled paste must not block the ACKs that release output credit.
    writes = asyncio.Queue(maxsize=2048)
    queued = 0

    async def writer():
        nonlocal queued
        while True:
            data = await writes.get()
            if bridge:
                bridge.stdin.write(data)
                await bridge.stdin.drain()
            else:
                pending = memoryview(data)
                while pending:
                    try:
                        pending = pending[os.write(fd, pending):]
                    except BlockingIOError:
                        await wait_fd(fd, True)
            queued -= len(data)

    async def inputs():
        nonlocal credit, queued
        async for data in ws:
            if isinstance(data, bytes):
                queued += len(data)
                if queued > 1048576 or writes.full():
                    await ws.close(1013, "Input queue full")
                    return
                writes.put_nowait(data)
            else:
                m = json.loads(data)
                if "ack" in m:
                    credit = min(window, credit + max(0, int(m["ack"])))
                    resume.set()
                elif "ping" in m:
                    await ws.send(json.dumps({"pong": m["ping"]}))
                elif "cols" in m:
                    fcntl.ioctl(fd, termios.TIOCSWINSZ,
                                struct.pack("HHHH", m["rows"], m["cols"], 0, 0))

    await ws.send(json.dumps({"ready": True, "engine": "rust" if bridge else "pty"}))
    jobs = [asyncio.create_task(f()) for f in (inputs, output, writer)]
    try:
        done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in jobs:
            task.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


async def dedicated(parent, m):
    key = m["term"]
    bridge = None
    try:
        url = panel_url() + "/ws/normal-stream"
        async with connect(url, extra_headers={"Authorization": "Bearer " + key},
                           ping_interval=15, max_size=65536, max_queue=8,
                           compression=None, close_timeout=2) as ws:
            await terminal(ws, m)
            _, fd = shells[key]
            helper = Path(__file__).resolve().with_name("alpm-pty")
            if os.access(helper, os.X_OK):
                try:
                    bridge = await asyncio.create_subprocess_exec(
                        str(helper), str(fd), pass_fds=(fd,),
                        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
                except OSError as error:
                    print("PTY helper unavailable", error)
            if not bridge:
                os.set_blocking(fd, False)
            await pump_terminal(ws, fd, bridge)
    except Exception as error:
        print("Terminal disconnected:", type(error).__name__)
        if not parent.closed:
            await parent.send(json.dumps(dict(term=key, end=True)))
    finally:
        close_shell(key)
        if bridge:
            if bridge.returncode is None:
                try:
                    bridge.kill()
                except ProcessLookupError:
                    pass
            await bridge.communicate()


def panel_url():
    return Path("panel").read_text().strip().replace("https://", "wss://").replace("http://", "ws://")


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
            term = m["term"]
            if m.get("open") and m.get("stream"):
                task = streams[term] = asyncio.create_task(dedicated(ws, m))
                task.add_done_callback(lambda task, key=term: streams.pop(key, None))
                continue
            if term in streams:
                if m.get("end"):
                    streams[term].cancel()
                continue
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
    url = panel_url() + "/ws/normal-agent"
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
            active = list(streams.values())
            for task in active:
                task.cancel()
            await asyncio.gather(*active, return_exceptions=True)
            for k in list(shells):
                close_shell(k)
        await asyncio.sleep(5)


if __name__ == "__main__":
    asyncio.run(main())
