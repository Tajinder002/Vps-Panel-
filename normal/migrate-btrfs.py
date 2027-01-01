#!/usr/bin/env python3
"""Plan one local LXD Btrfs move. Only --apply can export and move a stopped guest."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def query(path):
    return json.loads(subprocess.check_output(
        ["lxc", "query", "local:/1.0/" + path], timeout=30, text=True))


def plan(name, dest):
    require(re.fullmatch(r"alpm-[0-9]+", name), "Expected alpm-<vmid>")
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", dest), "Invalid pool")
    guest = query("instances/" + name)
    config = guest["config"]
    require(guest["type"] == "container" and config.get("user.alpm") == name,
            "Only managed ALPM containers are supported.")
    root = guest["devices"].get("root", {})
    quota = config.get("user.disk", "")
    require(quota.isdecimal() and int(quota) > 0 and root.get("size") == quota + "GiB"
            and root.get("path") == "/", "Check local root device and disk assignment.")
    source = root["pool"]
    require(source != dest and query("storage-pools/" + source)["driver"] == "btrfs",
            "Expected a different Btrfs source pool.")
    target = query("storage-pools/" + dest)
    require(target["driver"] == "lvm" or (target["driver"] == "zfs" and
            target["config"].get("volume.zfs.use_refquota") == "true"),
            "Use LVM or a ZFS pool configured with volume.zfs.use_refquota=true.")
    space = query("storage-pools/" + dest + "/resources")["space"]
    require(space["total"] - space["used"] >= int(quota) * 2**30,
            "Target pool has less free space than the assigned quota.")
    require(not query("instances/" + name + "/snapshots"),
            "Snapshots present. Use a separately reviewed migration plan.")
    return source, quota, guest["status"]


def migrate(name, dest, apply=False, backup_dir=None):
    before = plan(name, dest)
    source, quota, state = before
    print(f"{name} ({state}) | {source} -> {dest} | {quota} GiB")
    if not apply:
        print("Dry run. No changes. Verify physical free space and stop the VPS before applying.")
        return
    require(state == "Stopped", "Stop the VPS in the panel before applying.")
    require(backup_dir and backup_dir.is_absolute() and backup_dir.is_dir(),
            "Specify --backup-dir on a separate backup disk.")
    folder = Path(tempfile.mkdtemp(prefix=name + "-", dir=backup_dir))
    archive = folder / "backup.tar"
    print("Backup:", archive, flush=True)
    subprocess.run(["lxc", "export", "local:" + name, str(archive),
                    "--compression", "none"], check=True)
    with tarfile.open(archive, "r:") as backup:
        require(any(item.name.lstrip("./") == "backup/index.yaml" for item in backup),
                "Missing LXD backup index. Move cancelled.")
    require(plan(name, dest) == before, "Guest or pool changed. Move cancelled.")
    subprocess.run(["lxc", "move", "local:" + name, "--storage", dest], check=True)
    root = query("instances/" + name)["expanded_devices"]["root"]
    require(root["pool"] == dest and root["size"] == quota + "GiB",
            "Inspect the moved guest before starting it. Keep the backup.")
    print("Move complete. Start the VPS in the panel and run normal/check-disk.py", name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("pool")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--backup-dir", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    migrate(args.name, args.pool, args.apply, args.backup_dir)
