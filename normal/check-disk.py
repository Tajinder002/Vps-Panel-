#!/usr/bin/env python3
"""Read-only check for one ALPM container. Run on its LXD host."""
import argparse
import re
import subprocess
import sys

import yaml


def query(*args):
    return subprocess.check_output(["lxc", *args], text=True, timeout=30)


def inspect(name):
    if not re.fullmatch(r"alpm-[0-9]+", name):
        sys.exit("Expected a container name like alpm-12345")
    config = yaml.safe_load(query("config", "show", name, "--expanded"))
    if config["config"].get("user.alpm") != name:
        sys.exit("Not a managed ALPM instance")
    root = config["devices"]["root"]
    pool = root["pool"]
    driver = yaml.safe_load(query("storage", "show", pool))["driver"]
    limit = root.get("size", "unset")
    assigned = config["config"].get("user.disk", "")
    print(f"{name} | {pool} ({driver}) | panel {assigned} GiB | LXD root {limit}")
    if driver == "btrfs":
        print("Btrfs can report the shared pool. See NORMAL-NODES.md for migration.")
    if not assigned.isdecimal() or limit != assigned + "GiB":
        sys.exit("Check the LXD root limit against the panel before migrating.")
    # Query from inside the guest. Never run its output as a host command.
    raw = query("exec", name, "--", "df", "-Pk", "/")
    total = int(raw.strip().splitlines()[-1].split()[1]) / 1048576
    print(f"Guest root filesystem reports {total:.2f} GiB")
    if total > int(assigned) * 1.01:
        sys.exit("Reported capacity exceeds the assigned disk. This does not test write enforcement.")
    print("Reported capacity is within the assigned disk (1% rounding tolerance).")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("container")
    try:
        inspect(parser.parse_args().container)
    except (subprocess.SubprocessError, OSError, KeyError, IndexError, ValueError, yaml.YAMLError):
        sys.exit("Check LXD access, container state and availability of df -Pk inside the VPS.")
