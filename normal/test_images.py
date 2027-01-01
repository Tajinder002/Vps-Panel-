"""Regression tests for mixed LXD VM and container image catalogs."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import agent


def image(digit, *aliases, arch="x86_64", kind="virtual-machine", version="12", date="2026"):
    return {"type":kind,"architecture":arch,"fingerprint":digit*64,
            "aliases":[{"name":alias} for alias in aliases],
            "properties":{"os":"Debian","version":version},"created_at":date}


class Catalog(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        original = os.getcwd()
        self.addCleanup(os.chdir, original)
        os.chdir(tmp.name)
        self.sources = {}
        def read(command, action, source):
            rows = self.sources.get(source, [])
            if isinstance(rows, Exception):
                raise rows
            return rows
        for stub in [patch.object(agent.platform, "machine", return_value="x86_64"),
                     patch.multiple(agent, read=read, images=set(), fingerprints={}, image_status={})]:
            stub.start()
            self.addCleanup(stub.stop)

    def test_cached_and_imported_images_with_no_remotes(self):
        self.sources.update({"images:":OSError("offline"),"ubuntu:":OSError("offline"),
                             "local:":[image("a"),image("b",kind="container"), image("c",arch="arm64")]})
        Path("image-aliases.json").write_text(json.dumps({
            "vm:images:debian/12":"a"*64, "vm:ubuntu:wrong-type":"b"*64,
            "vm:images:wrong-arch":"c"*64, "vm:ubuntu:stale":"d"*64}))
        local = "vm:local:Debian-12-" + "a"*12
        self.assertEqual(agent.discover(), {local, "vm:images:debian/12"})
        self.assertEqual(agent.image_source(local), "local:"+"a"*64)
        self.sources["local:"] = []
        self.assertRaises(ValueError, agent.image_source, local)
        self.assertEqual(agent.discover(), set())

    def test_arch_labels_and_shared_alias_keep_guest_type(self):
        self.sources["ubuntu:"] = [image("1","24.04",kind="container"),
                                   image("2","24.04","24.04/amd64",arch="amd64"),
                                   image("3","22.04/amd64",arch="amd64",version="22.04"),
                                   image("4","24.04/arm64",arch="arm64")]
        self.assertEqual(agent.discover(), {"ubuntu:24.04","vm:ubuntu:24.04","vm:ubuntu:22.04/amd64"})
        self.assertEqual(agent.image_source("vm:ubuntu:24.04"), "ubuntu:"+"2"*64)
        self.assertEqual(agent.image_source("ubuntu:24.04"), "ubuntu:24.04")

    def test_legacy_registry_uses_canonical_vm_only(self):
        self.sources["images:"] = [image("1","debian/12",kind="container")]
        self.sources["canonical:"] = [image("2","debian/12/cloud"),image("3","unwanted",kind="container")]
        alias = "vm:canonical:debian/12/cloud"
        self.assertEqual(agent.discover(), {"images:debian/12",alias})
        with patch.object(agent,"lxc") as lxc:
            self.assertEqual(agent.image_source(alias), "local:"+"2"*64)
            self.assertEqual(lxc.call_args.args[:5], ("image","copy","canonical:"+"2"*64,"local:","--vm"))

    def test_unnamed_versions_only_list_newest_matching_release(self):
        self.sources["images:"] = [image("1",date="2024"),image("2",date="2026"),
                                   image("3",version="13"),image("4","debian/13",version="13")]
        self.assertEqual(agent.discover(), {"vm:images:Debian-12","vm:images:debian/13"})
        self.assertEqual(agent.image_source("vm:images:Debian-12"), "images:"+"2"*64)

    def test_private_registry_config_is_scoped_and_removed(self):
        with patch.object(agent.subprocess, "run") as run:
            def inspect(cmd, **kw):
                self.folder = Path(kw["env"]["LXD_CONF"])
                cfg = json.loads((self.folder/"config.yml").read_text())
                self.assertEqual(cfg["remotes"]["canonical"]["addr"],"https://images.lxd.canonical.com")
                self.assertEqual(cfg["default-remote"], "local")
                return Mock(returncode=0,stdout="[]")
            run.side_effect = inspect
            agent.lxc("image", "list", "canonical:", "--format=json")
            self.assertFalse(self.folder.exists())
