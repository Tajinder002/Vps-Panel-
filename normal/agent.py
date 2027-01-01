"""ALPM outbound Linux agent. Only instances marked with user.alpm are managed."""

import uuid
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
import ipaddress
import hashlib
import functools
import fcntl, struct, termios
import asyncio, base64, json, os, platform, pty, re, signal, subprocess, time
from pathlib import Path
import psutil
from websockets.legacy.client import connect

images = set()
image_status = {"scanning":True, "failed":[]}
fingerprints = {}
refresh_lock = asyncio.Lock()
current_items = []
previous = {}
shells = {}
locks = {}


def lxc(*args, stdin="", timeout=60):
    def execute(env=None):
        return subprocess.run(["lxc", *args], input=stdin, text=True,
                              capture_output=True, timeout=timeout, env=env)
    if (args[:2] in (("image","list"), ("image","copy"))
            and len(args)>2 and args[2].startswith("canonical:")):
        # Older LXD versions can point images: at a retired server. Restrict
        # this additional registry to the two image operations above.
        root = Path("/var/snap/lxd/common")
        with tempfile.TemporaryDirectory(dir=root if root.is_dir() else None) as folder:
            config = {"default-remote":"local", "remotes":{
                "local":{"addr":"unix://","public":False},
                "canonical":{"addr":"https://images.lxd.canonical.com",
                             "protocol":"simplestreams","public":True}}}
            Path(folder,"config.yml").write_text(json.dumps(config))
            p = execute({**os.environ, "LXD_CONF":folder})
    else:
        p = execute()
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


# VM resources live on the node. Never accept file paths or raw QEMU flags.
import shutil
import socket
VM_TEST = Path("vm-boot-ok")
MEDIA = Path("/var/snap/lxd/common/alpm-iso" if Path("/var/snap/lxd/common").is_dir() else "/var/lib/alpm-iso")
BACKUPS = Path("vm-backups").absolute()
vm_cache = (0, {})


def media_path(name):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,94}\.iso", name, re.I):
        raise ValueError("Use a simple .iso filename")
    return MEDIA / name


def media_files():
    if not MEDIA.is_dir():
        return []
    return [p.name for p in MEDIA.iterdir() if p.is_file() and not p.is_symlink()
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,94}\.iso", p.name, re.I)]


def media_job(d):
    MEDIA.mkdir(mode=0o700, parents=True, exist_ok=True)
    file = media_path(d["name"])
    if d["action"] == "remove":
        if file.name not in media_files():
            raise ValueError("Unknown ISO")
        for row in read("list"):
            if any(v.get("source") == str(file) for v in row["expanded_devices"].values()):
                raise ValueError("Eject the ISO before removing it")
        file.unlink()
        return "OK"
    ref = d["ref"]
    if not re.fullmatch("[a-f0-9]{32}", ref):
        raise ValueError("Bad upload ID")
    tmp = MEDIA / ("." + ref + ".part")
    if d["action"] == "abort":
        tmp.unlink(missing_ok=True)
        return "OK"
    if file.exists():
        raise ValueError("ISO already exists")
    pos = int(d["offset"])
    if pos == 0:
        for partial in MEDIA.glob(".*.part"):
            if (re.fullmatch(r"\.[0-9a-f]{32}\.part",partial.name)
                    and partial.stat().st_mtime < time.time() - 86400):
                partial.unlink(missing_ok=True)
    if d["action"] == "finish":
        if pos != tmp.stat().st_size or pos < 34816:
            raise ValueError("Incomplete disk image")
        with tmp.open("rb") as stream:
            stream.seek(32768)
            if not any(stream.read(2048)[1:6] in (b"CD001", b"BEA01", b"NSR02", b"NSR03") for _ in range(16)):
                raise ValueError("Expected ISO 9660 or UDF media")
        os.link(tmp, file)
        tmp.unlink()
        return "OK"
    block = base64.b64decode(d["chunk"], validate=True)
    if pos<0 or not (0 < len(block) <= 2*2**20) or pos + len(block) > 16 * 2**30 or shutil.disk_usage(MEDIA).free < len(block) + 2**30:
        raise ValueError("Insufficient ISO space")
    if pos and not tmp.is_file():
        raise ValueError("Upload expired. Start again")
    with tmp.open("ab" if pos else "xb") as stream:
        if stream.tell() != pos:
            raise ValueError("Unexpected upload offset")
        stream.write(block)
    return pos + len(block)


def vm_capabilities(force=False):
    global vm_cache
    if not force and time.monotonic() - vm_cache[0] < 30 and vm_cache[1]:
        return vm_cache[1]
    info = json.loads(lxc("query", "/1.0"))
    env = info.get("environment", {})
    drivers = [k.strip() for k in env.get("driver", "").split("|")]
    kvm = os.access("/dev/kvm", os.R_OK | os.W_OK)
    ready = kvm and "qemu" in drivers
    signature = "|".join([env.get("certificate_fingerprint", ""), env.get("driver_version",""),
                           env.get("server_version",""), platform.release()])
    tested = ready and VM_TEST.exists() and VM_TEST.read_text() == signature
    bridges = []
    try:
        for net in read("network", "list"):
            if net.get("managed") and net.get("type") == "bridge":
                cfg = net.get("config", {})
                bridges.append(dict(name=net["name"], ipv4=cfg.get("ipv4.address","none"),
                                    ipv6=cfg.get("ipv6.address","none"), nat=cfg.get("ipv4.nat")=="true"))
    except Exception:
        pass
    vm_cache = (time.monotonic(), dict(kvm=kvm, qemu="qemu" in drivers, tested=tested,
        arch=platform.machine(), fingerprint=env.get("certificate_fingerprint",""),
        firmware=any(Path(p).is_dir() for p in ("/usr/share/OVMF","/usr/share/AAVMF","/snap/lxd/current/share/qemu")),
        tpm=bool(shutil.which("swtpm") or Path("/snap/lxd/current/bin/swtpm").exists()),
        signature=signature,bridges=bridges, isos=sorted(media_files()),
        ips=[a.address for addrs in psutil.net_if_addrs().values() for a in addrs
             if a.family == socket.AF_INET and not ipaddress.ip_address(a.address).is_loopback]))
    return vm_cache[1]


def test_vm():
    info = vm_capabilities(True)
    if not info["kvm"] or not info["qemu"]:
        raise ValueError("KVM access and the LXD QEMU driver are required")
    name = "alpm-probe-" + uuid.uuid4().hex[:12]
    VM_TEST.unlink(missing_ok=True)
    info["tested"] = False
    lxc("init", "--vm", "--empty", name, "-c", "limits.cpu=1", "-c", "limits.memory=512MiB",
        "-c", "boot.autostart=false", "-d", "root,size=2GiB")
    try:
        lxc("start", name)
        time.sleep(3)
        if json.loads(lxc("query", "/1.0/instances/"+name+"/state"))["status"] != "Running":
            raise ValueError("Test VM exited before the firmware check finished")
    finally:
        lxc("delete", name, "--force")
    VM_TEST.write_text(info["signature"])
    return vm_capabilities(True)


def iso_device(name, priority=1):
    if name not in media_files():
        raise ValueError("ISO is missing on this node")
    return {"type":"disk", "source":str(media_path(name)), "readonly":"true", "boot.priority":str(priority)}


def vm_config(cfg, d):
    devices, c = cfg["devices"], cfg["config"]
    root, nic = devices["root"], devices["eth0"]
    c.setdefault("user.alpm.id",uuid.uuid4().hex)
    c["security.secureboot"] = "true" if d.get("secureBoot") else "false"
    if d.get("tpm"):
        devices["panel-tpm"] = {"type":"tpm"}
    for key in ("read","write"):
        rate = int(d.get(key+"Rate") or 0)
        if rate:
            root["limits."+key] = str(rate)+"MB"
        else:
            root.pop("limits."+key,None)
    root["boot.priority"] = "5"
    if d.get("network"):
        nic["network"] = d["network"]
        nic.pop("parent",None)
        nic.pop("nictype",None)
    if d.get("ipv6") and nic.get("ipv6.address") != d["ipv6"]:
        network = nic.get("network")
        if not network:
            raise ValueError("IPv6 reservations require a managed bridge")
        bridge = json.loads(lxc("query","/1.0/networks/"+network))["config"]
        gateway = ipaddress.IPv6Interface(bridge.get("ipv6.address","none"))
        address = ipaddress.IPv6Address(d["ipv6"])
        if (address not in gateway.network or address in (gateway.ip,gateway.network.network_address)
                or bridge.get("ipv6.dhcp.stateful") != "true"):
            raise ValueError("Choose a free IPv6 on a stateful DHCPv6 bridge")
        for row in read("list"):
            if row["name"] == c.get("user.alpm"):
                continue
            for other in row.get("expanded_devices",{}).values():
                if other.get("network") == network and other.get("ipv6.address") == str(address):
                    raise ValueError("IPv6 is already assigned on this bridge")
        nic["ipv6.address"] = str(address)
    if d.get("iso"):
        devices["panel-cd"] = iso_device(d["iso"], 10)
    if d.get("drivers"):
        devices["panel-drivers"] = iso_device(d["drivers"])
    if d.get("cloudInit") and not d.get("iso"):
        data = {"hostname":d["name"],"manage_etc_hosts":True}
        if d.get("sshKey"):
            data["ssh_authorized_keys"] = [d["sshKey"]]
        c["cloud-init.user-data"] = "#cloud-config\n" + json.dumps(data)


def keep_vm_policy(n, policy):
    # Disk recovery must not restore an obsolete port mapping or resource limit.
    if not policy.get("config", {}).get("user.alpm.id"):
        return
    current = read("config", "show", n)
    if current["config"].get("user.alpm.id") != policy["config"]["user.alpm.id"]:
        raise RuntimeError("VM identity changed during recovery")
    current["devices"] = policy["devices"]
    current["config"] = {**{k:v for k,v in current["config"].items() if k.startswith("volatile.")},
                         **{k:v for k,v in policy["config"].items() if not k.startswith("volatile.")}}
    lxc("config","edit",n,stdin=json.dumps(current))


def lifecycle(n, op, d):
    managed(n)
    guest_id = lxc("config","get",n,"user.alpm.id").strip()
    if not re.fullmatch("[0-9a-f]{32}",guest_id):
        raise ValueError("Missing VM identity")
    if op == "inventory":
        snaps = read("list",n)
        row = next(x for x in snaps if x["name"] == n)
        devices = row["expanded_devices"]
        return dict(identity=guest_id,snapshots=[s["name"].split("/")[-1][6:] for s in row.get("snapshots") or []
                              if s["name"].split("/")[-1].startswith("panel-")],
                    media={k:Path(v["source"]).name for k,v in devices.items()
                           if k in ("panel-cd","panel-drivers")},
                    backups=[{"name":p.stem,"size":p.stat().st_size} for p in (BACKUPS/guest_id).glob("*.tar")])
    if json.loads(lxc("query", "/1.0/instances/"+n+"/state"))["status"] != "Stopped":
        raise ValueError("Stop the VM first")
    if op == "retire":
        previous = "recovery-"+uuid.uuid4().hex[:12]
        lxc("config","set",n,"boot.autostart","false")
        lxc("move",n,previous)
        return {"retained":previous}
    if op == "media":
        cfg = read("config","show",n)
        key = "panel-drivers" if d.get("drivers") else "panel-cd"
        if d["name"]:
            cfg["devices"][key] = iso_device(d["name"],10 if d.get("boot") else 1)
        else:
            cfg["devices"].pop(key,None)
        lxc("config","edit",n,stdin=json.dumps(cfg))
        return "OK"
    if op == "migrate":
        remote = d["remote"]
        if not re.fullmatch("[A-Za-z0-9][A-Za-z0-9_-]{0,40}",remote) or remote=="local":
            raise ValueError("Select a trusted LXD remote")
        target = json.loads(lxc("query",remote+":/1.0"))["environment"]
        if not d.get("fingerprint") or target.get("certificate_fingerprint") != d["fingerprint"]:
            raise ValueError("The configured LXD remote does not match the destination node")
        if lifecycle(n,"inventory",{})["media"]:
            raise ValueError("Eject all media before migrating")
        lxc("copy",n,remote+":"+n,"-c","boot.autostart=false",timeout=1800)
        return "OK"
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,29}",d["label"]):
        raise ValueError("Invalid recovery label")
    label = d["label"]
    if op == "dropSnapshot":
        lxc("delete",n+"/panel-"+label)
        return "OK"
    directory = BACKUPS/guest_id
    directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    archive = directory/(label+".tar")
    if op == "backup":
        if archive.exists():
            raise ValueError("Backup already exists")
        size = int(lxc("config","get",n,"user.disk").strip())
        if shutil.disk_usage(directory).free < (size+1)*2**30:
            raise ValueError("Insufficient backup space. Reserve the virtual disk size plus 1 GiB")
        temp = directory/(uuid.uuid4().hex+".partial")
        try:
            lxc("export", n, str(temp), "--instance-only", "--compression=none",timeout=1800)
            temp.rename(archive)
        finally:
            temp.unlink(missing_ok=True)
    elif op == "dropBackup":
        archive.unlink()
    elif op == "recover":
        if not archive.is_file():
            raise ValueError("Backup not found")
        policy = read("config", "show", n)
        previous = "recovery-"+uuid.uuid4().hex[:12]
        lxc("config","set",n,"boot.autostart","false")
        lxc("move", n, previous)
        try:
            lxc("import",str(archive),n,timeout=1800)
            managed(n)
            keep_vm_policy(n, policy)
        except Exception as exc:
            try:
                if any(x["name"] == n for x in read("list",n)):
                    lxc("move",n,"failed-import-"+uuid.uuid4().hex[:12])
                lxc("move",previous,n)
                keep_vm_policy(n, policy)
            except Exception:
                raise RuntimeError("Restore failed, original retained as "+previous) from exc
            raise
        return {"retained":previous}
    return "OK"


def image_arch(value):
    value = str(value).lower()
    return {"amd64": "x86_64", "arm64": "aarch64", "i386": "i686"}.get(value, value)


def compatible_image(row, arch):
    if not isinstance(row, dict):
        return False
    properties = row.get("properties") or {}
    return (row.get("type") in ("container", "virtual-machine")
            and image_arch(row.get("architecture") or properties.get("architecture")) == arch
            and isinstance(row.get("fingerprint"), str)
            and bool(re.fullmatch("[a-f0-9]{64}", row["fingerprint"])))


def vm_label(row):
    props = row.get("properties") or {}
    fields = [props.get("os"), props.get("version") or props.get("release"), props.get("variant")]
    label = "-".join(str(x) for x in fields if x and x != "default")
    return re.sub(r"[^A-Za-z0-9._-]+", "-", label).strip(".-")[:46] or "VM"


def image_entries(remote, rows, arch):
    entries = {}
    unnamed = {}
    named = set()
    for row in rows:
        if not compatible_image(row, arch):
            continue
        vm = row["type"] == "virtual-machine"
        fp = row["fingerprint"]
        if remote == "local":
            if vm:
                # Keep local images deployable even if they have no aliases.
                entries["vm:local:" + vm_label(row) + "-" + fp[:12]] = fp
            continue
        if remote == "canonical" and not vm:
            continue
        aliases = []
        for item in row.get("aliases") or []:
            name = item.get("name") if isinstance(item, dict) else item
            if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9._/-]+", name):
                continue
            if not vm and re.search("desktop|cloud|arm64|amd64", name):
                continue
            aliases.append(name)
        if vm:
            # Some LXD releases only expose arch-qualified aliases. Use the
            # exact VM fingerprint for retrieval even when a container shares the name.
            short = [x for x in aliases if not x.endswith(("/amd64","/arm64","/x86_64","/aarch64"))]
            aliases = short or aliases
            label = vm_label(row)
            if aliases:
                named.add(label)
            elif label != "VM":
                rank = str(row.get("created_at") or (row.get("properties") or {}).get("serial") or "")
                if label not in unnamed or rank > unnamed[label][0]:
                    unnamed[label] = (rank, fp)
        for name in aliases:
            key = ("vm:" if vm else "") + remote + ":" + name
            entries.setdefault(key, fp)
    # SimpleStreams can include many old revisions with aliases only on the
    # current build. Expose one verified build per otherwise unnamed release.
    for label, (_, fp) in unnamed.items():
        if label not in named:
            entries.setdefault("vm:" + remote + ":" + label, fp)
    return entries


def scan_images(remote, arch):
    try:
        rows = read("image", "list", remote + ":") or []
        local = ({row["fingerprint"]:row["type"] for row in rows if compatible_image(row, arch)}
                 if remote == "local" else {})
        return image_entries(remote, rows, arch), local, None
    except Exception as exc:
        print("Image scan failed", remote, str(exc)[:250])
        # Never put CLI stderr, remote URLs or credentials into panel responses.
        return {}, {}, remote


def discover():
    global fingerprints, images, image_status
    cache = Path("image-aliases.json")
    prior = dict(fingerprints)
    if not prior:
        try:
            saved = json.loads(cache.read_text())
            if isinstance(saved, dict):
                prior = saved
        except (OSError, ValueError):
            pass
    arch = image_arch(platform.machine())
    failed = []
    index = {}
    local = {}
    # An unreachable legacy images: endpoint must not prevent ubuntu: or
    # local: from being checked. Use a private, temporary client configuration
    # for the Canonical fallback, leaving the admin's remote list untouched.
    with ThreadPoolExecutor(max_workers=3) as pool:
        tasks = [pool.submit(scan_images, key, arch) for key in ("local","ubuntu","images")]
        for task in as_completed(tasks):
            entries, local_types, error = task.result()
            if error:
                failed.append(error)
            local.update(local_types)
            index.update(entries)
            # Publish verified additions while slower registries are still
            # loading. Drop stale aliases when the complete scan finishes.
            if entries:
                fingerprints = {**fingerprints, **entries}
                images = images.union(entries)
        if not any(k.startswith("vm:images:") for k in index):
            entries, _, error = scan_images("canonical", arch)
            if error:
                failed.append(error)
            index.update(entries)

    # Reuse a previously cached alias only when the fingerprint, guest type
    # and architecture match a local image.
    if prior:
        for key, fp in prior.items():
            if (isinstance(fp, str) and re.fullmatch(r"(?:vm:)?(?:ubuntu|images|canonical):[a-zA-Z0-9._/-]+",key)
                    and local.get(fp) == ("virtual-machine" if key.startswith("vm:") else "container")):
                index.setdefault(key,fp)
    # Retain alias history for an unavailable registry, but do not advertise
    # those entries until the fingerprint has been verified above.
    saved = {k:v for k,v in prior.items() if k.removeprefix("vm:").partition(":")[0] in failed}
    saved.update(index)
    try:
        tmp = cache.with_suffix(".tmp")
        tmp.write_text(json.dumps(saved))
        tmp.replace(cache)
    except OSError as exc:
        print("Image alias cache unavailable", exc)
    fingerprints = index
    images = set(index)
    image_status = {"scanning":False, "failed":sorted(failed)}
    return images


def local_catalog():
    bases = {(x.get("config") or {}).get("volatile.base_image") for x in read("list")}
    result = []
    for item in read("image", "list", "local:") or []:
        fp = item.get("fingerprint", "")
        if item.get("type") not in ("container","virtual-machine") or not re.fullmatch("[0-9a-f]{64}", fp):
            continue
        aliases = [a["name"] for a in item.get("aliases") or []]
        owned = len(aliases) == 1 and re.fullmatch("alpm-cache-[a-f0-9]{32}", aliases[0])
        used = fp in bases or bool(item.get("used_by"))
        result.append(dict(
            fingerprint=fp, kind=item.get("type"),
            label=(item.get("properties") or {}).get("description") or ", ".join(aliases) or fp[:12],
            size=int(item.get("size") or 0),
            inUse=used,
            removable=bool(owned and not used and not item.get("public")),
        ))
    return result


def copy_image(source, fingerprint):
    remote = source.removeprefix("vm:").split(":")[0]
    if remote not in ("images","ubuntu","canonical") or not re.fullmatch("[0-9a-f]{64}",fingerprint):
        raise ValueError("Refresh the catalog and choose an available image")
    flags = ["--vm"] if source.startswith("vm:") else []
    lxc("image","copy",remote+":"+fingerprint,"local:",*flags,
        "--alias","alpm-cache-"+uuid.uuid4().hex,timeout=900)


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
        copy_image(source, fingerprint)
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
        protocol=8,
        netin=net.bytes_recv,
        netout=net.bytes_sent,
        uptime=time.time() - psutil.boot_time(),
    )
    try:
        host["vm"] = vm_capabilities()
    except Exception as exc:
        host["vm"] = {"error":str(exc)[:200]}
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
        interfaces = s.get("network") or {}
        nic = interfaces.get("eth0", next((v for k,v in interfaces.items() if k!="lo"), {})).get("counters", {})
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
                kind="vm" if x.get("type")=="virtual-machine" else "container",
                addresses=[a["address"] for v in (s.get("network") or {}).values()
                           for a in v.get("addresses",[]) if a.get("scope")=="global"],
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


def bridge_info(nic, addresses, owner=None, routed=False):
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
    if network.prefixlen > 30 or not (routed or any(network.subnet_of(ipaddress.IPv4Network(block))
            for block in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))):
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
    if d.get("kind") == "vm":
        vm_config(cfg, d)
    if d.get("ipv4") and devices["eth0"].get("ipv4.address") != d["ipv4"]:
        bridge_info(devices["eth0"], [d["ipv4"]], n, routed=d.get("kind")=="vm" and not d.get("poolIpId"))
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
    if d.get("kind") == "vm":
        c.pop("security.privileged",None)
        c.pop("limits.memory.swap",None)
    elif d["swap"]:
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
    if fp and any(item["fingerprint"] == fp for item in (read("image", "list", "local:") or [])):
        return "local:" + fp
    if alias.startswith("vm:"):
        if not fp or alias.startswith("vm:local:"):
            raise ValueError("VM image is no longer available. Refresh the catalog")
        if alias.startswith("vm:canonical:"):
            copy_image(alias, fp)
            return "local:" + fp
        return alias.split(":")[1] + ":" + fp
    return alias


def operation(op, d, progress=lambda stage: None):
    if op == "vm-install":
        return install_vm_support()
    if op == "vm-check":
        return test_vm() if d.get("boot") else vm_capabilities(True)
    if op == "iso":
        result = media_job(d)
        if d["action"] in ("finish","remove"):
            vm_capabilities(True)
        return result
    if op == "bridge":
        nic = read("profile", "show", "default")["devices"]["eth0"]
        return bridge_info(nic, d["addresses"])
    n = instance(d["vmid"])
    if op in ("media","backup","recover","inventory","dropBackup","dropSnapshot","migrate","retire"):
        return lifecycle(n,op,d)
    if op != "create":
        managed(n)
    if op in ("create", "reinstall"):
        vm = d.get("kind") == "vm"
        iso = vm and d.get("iso")
        if vm and not vm_capabilities(True)["tested"]:
            raise ValueError("KVM boot test required")
        if iso and (op != "create" or iso not in media_files()):
            raise ValueError("Select a local installation ISO")
        if not iso and (d["image"] not in images or d["image"].startswith("vm:") != vm):
            raise ValueError("Image unavailable")
        progress("image")
        source = "--empty" if iso else image_source(d["image"])
        snapshot = None
        running = False
        if op == "create":
            progress("init")
            opts = ["--vm", "-d","root,size="+str(int(d["disk"]))+"GiB"] if vm else []
            lxc("init", source, n, *opts, timeout=900)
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
            if iso:
                return "OK"
            progress("credentials")
            attempts = 60 if vm else 15
            for i in range(attempts):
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
                    if i == attempts-1:
                        if vm and not snapshot:
                            # Do not destroy a booting guest when its agent is late.
                            return {"loginPending":True,"neofetchPending":bool(d.get("neofetchHost"))}
                        raise
                    time.sleep(2 if vm else 1)
            if d.get("ipv4"):
                for _ in range(30):
                    state = json.loads(lxc("query", "/1.0/instances/" + n + "/state"))
                    addresses = [a for v in (state.get("network") or {}).values() for a in v.get("addresses", [])]
                    if any(x["address"] == d["ipv4"] for x in addresses):
                        break
                    time.sleep(1)
                else:
                    if vm and not snapshot:
                        return {"networkPending":True,"neofetchPending":bool(d.get("neofetchHost"))}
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
            policy = read("config","show",n)
            recovery = "recovery-" + uuid.uuid4().hex
            lxc("snapshot", n, recovery, timeout=300)
            try:
                lxc("restore", n, label, timeout=300)
                keep_vm_policy(n, policy)
            except Exception as exc:
                try:
                    lxc("restore",n,recovery,timeout=300)
                except Exception as rollback:
                    raise RuntimeError(f"Inspect {n}/{recovery} before starting the VM. {rollback}") from exc
                raise RuntimeError(f"Restore failed. Prior state restored from {n}/{recovery}. {exc}") from exc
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
            if d.get("vm"):
                host = d["listen"]
                if any(con.laddr and con.laddr.port == int(d["host"]) for con in
                       psutil.net_connections(kind="tcp" if proto == "tcp" else "udp")):
                    raise ValueError("Node port in use, choose a different port")
                if host not in vm_capabilities(True)["ips"] or not d.get("ipv4"):
                    raise ValueError("VM forwarding requires a host interface and reserved guest IPv4")
                lxc(*args, *command, "nat=true",
                    "listen="+proto+":"+host+":"+str(int(d["host"])),
                    "connect="+proto+":"+str(ipaddress.IPv4Address(d["ipv4"]))+":"+str(int(d["guest"])))
                return "OK"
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
                    # Publish before acknowledging the refresh, so the browser's
                    # next query does not see the previous five-second snapshot.
                    await ws.send(json.dumps(await asyncio.to_thread(sample)))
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


# LXD creates a private Unix socket. All SPICE channels for one browser
# session must use the same console process. Never publish a TCP listener.
viewers = {}
channels = {}


async def connect_graphics(ws, key, n, group):
    identity = (n, group)
    if identity not in viewers:
        if len(viewers) >= 12 or sum(k[0] == n for k in viewers) >= 2:
            raise ValueError("Too many displays")
        proc = await asyncio.create_subprocess_exec(
            "lxc", "console", n, "--type=vga", stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, stdin=asyncio.subprocess.DEVNULL)
        try:
            async def find_socket():
                while line := await proc.stdout.readline():
                    line = line.decode().strip()
                    if line.startswith("spice+unix:///"):
                        return line[len("spice+unix://"):]
                raise RuntimeError("LXD did not return a SPICE socket")
            path = await asyncio.wait_for(find_socket(), 8)
            if not path.endswith(".spice") or not Path(path).is_socket():
                raise ValueError("Invalid SPICE socket")
            viewers[identity] = (proc, path, set())
        except BaseException:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            raise
    proc, path, group_keys = viewers[identity]
    if len(group_keys) >= 12:
        raise ValueError("Too many display channels")
    group_keys.add(key)
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(path), 5)
        channels[key] = writer

        async def pump():
            try:
                while data := await reader.read(65536):
                    await ws.send(json.dumps(dict(term=key,output=base64.b64encode(data).decode())))
            finally:
                writer.close()
                channels.pop(key, None)
                await release_display(identity, key)
                if not ws.closed:
                    await ws.send(json.dumps(dict(term=key,end=True)))

        asyncio.create_task(pump())
    except BaseException:
        await release_display(identity, key)
        raise


async def release_display(identity, key):
    proc, _, keys = viewers[identity]
    keys.discard(key)
    if not keys:
        viewers.pop(identity)
        if proc.returncode is None:
            proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), 3)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()


def install_vm_support():
    if platform.machine() != "x86_64" or not Path("/etc/debian_version").exists():
        raise ValueError("Automatic setup requires Debian or Ubuntu on x86-64")
    if not os.access("/dev/kvm", os.R_OK | os.W_OK):
        raise ValueError("The provider must expose /dev/kvm first")
    if Path("/snap/bin/lxd").exists():
        raise ValueError("Snap LXD bundles QEMU. Check lxc warning show and nested virtualization")
    if any(x.get("status") != "Stopped" for x in read("list")):
        raise ValueError("Stop all instances before installing packages and restarting LXD")
    for cmd in (["apt-get","update"],
                ["apt-get","install","-y","--no-remove","--no-install-recommends",
                 "qemu-system-x86","qemu-utils","ovmf","swtpm","swtpm-tools"],
                ["systemctl","restart","lxd.service"],["lxd","waitready"]):
        result = subprocess.run(cmd, env={**os.environ,"DEBIAN_FRONTEND":"noninteractive"},
                                capture_output=True,text=True,timeout=900)
        if result.returncode:
            raise RuntimeError(" ".join(cmd[:2])+" failed. "+result.stderr[-240:])
    return vm_capabilities(True)


async def terminal(ws, m):
    key = m["term"]
    if key in channels:
        writer = channels[key]
        if m.get("end"):
            writer.close()
        else:
            writer.write(base64.b64decode(m["input"]))
            if writer.transport.get_write_buffer_size() > 2**20:
                writer.close()
        return
    if m.get("end"):
        return close_shell(key)
    if m.get("open"):
        args = ["/bin/bash", "-il"]
        if m["vmid"]:
            n = instance(m["vmid"])
            await asyncio.to_thread(managed, n)
            if m.get("graphics"):
                return await connect_graphics(ws, key, n, m["graphics"])
            args = ["lxc","console",n] if m.get("serial") else container_shell(n, m.get("owner"))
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
    global image_status
    async with refresh_lock:
        image_status = {**image_status, "scanning":True}
        try:
            await asyncio.to_thread(discover)
        finally:
            image_status = {**image_status, "scanning":False}


async def refresh():
    while True:
        try:
            await refresh_images()
        except Exception as exc:
            print("Image refresh failed:", str(exc)[:200])
        ready = images and (not image_status["failed"] or any(x.startswith("vm:") for x in images))
        await asyncio.sleep(300 if ready else 60)


async def report(ws):
    while True:
        try:
            snapshot = await asyncio.to_thread(sample)
        except Exception as exc:
            # The package setup can briefly interrupt LXD. Do not disconnect
            # the agent or keep reporting the last good state as available.
            print("LXD sampling failed:", str(exc)[:200])
            snapshot = dict(host=dict(protocol=8,vm=dict(error="LXD is unavailable")),items=[],images=[])
        await ws.send(json.dumps(snapshot))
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
                max_size=4194304, ping_interval=15,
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
            for writer in list(channels.values()):
                writer.close()
            for k in list(shells):
                close_shell(k)
        await asyncio.sleep(5)


if __name__ == "__main__":
    asyncio.run(main())
