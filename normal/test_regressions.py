"""Run with python3 normal/test_regressions.py in the agent environment."""
import json
import platform
import tempfile
import unittest
from contextlib import chdir
from unittest.mock import patch
import agent


class RegressionTests(unittest.TestCase):
    def test_partial_refresh_survives_restart(self):
        item = dict(type="container", architecture=platform.machine(),
                    aliases=[dict(name="debian/12")], fingerprint="a"*64)
        offline = RuntimeError("unreachable")
        with tempfile.TemporaryDirectory() as directory, chdir(directory), \
                patch.object(agent, "fingerprints", {}), \
                patch.object(agent, "read", side_effect=[
                    [item], offline, [item], offline, offline, [item],
                    offline, offline, []]):
            self.assertEqual(agent.discover(), {"images:debian/12"})
            agent.fingerprints = {}
            self.assertEqual(agent.discover(), {"images:debian/12"})
            self.assertEqual(agent.discover(), set())

    def test_local_only_without_alias_cache(self):
        fp = "a"*64
        item = dict(type="container",architecture="amd64",fingerprint=fp,
                    aliases=[{"name":"alpm-cache-"+"c"*32}], properties={"os":"Debian","release":"12"})
        vm = dict(item,type="virtual-machine",fingerprint="b"*64)
        with tempfile.TemporaryDirectory() as directory, chdir(directory), \
                patch.object(agent, "fingerprints", {}), \
                patch.object(agent.platform, "machine", return_value="x86_64"), \
                patch.object(agent, "read", side_effect=[[],[],[item,vm,dict(item,aliases=[],fingerprint="d"*64)],[item],[]]):
            alias = "local:Debian/12/" + fp[:12]
            self.assertEqual(agent.discover(), {alias})
            self.assertEqual(agent.image_source(alias), "local:"+fp)
            with self.assertRaisesRegex(ValueError, "Local image missing"):
                agent.image_source(alias)

    def test_restore_keeps_current_plan(self):
        current = dict(config={"limits.memory":"2GiB"}, devices={"root":{"size":"20GiB"}})
        old = dict(config={"limits.memory":"1GiB", "user.alpm.image":"ubuntu:24.04",
                           "boot.autostart":"false"}, devices={})
        with patch.object(agent, "managed"), patch.object(agent, "lxc") as cmd, \
                patch.object(agent, "read", side_effect=[[dict(status="Stopped")], current, old]):
            result = agent.operation("restore", dict(vmid=1, label="backup"))
            self.assertEqual(result["image"], "ubuntu:24.04")
            cfg = json.loads(cmd.call_args_list[2].kwargs["stdin"])
            self.assertEqual(cfg["devices"], current["devices"])
            self.assertEqual(cfg["config"]["limits.memory"], "2GiB")
            self.assertNotIn("boot.autostart", cfg["config"])

    def test_configuration_failure_rolls_back(self):
        with patch.object(agent, "managed"), patch.object(agent, "lxc") as cmd, \
                patch.object(agent, "read", side_effect=[[dict(status="Stopped")], {}, RuntimeError()]):
            with self.assertRaisesRegex(RuntimeError, "Rolled back"):
                agent.operation("restore", dict(vmid=1, label="backup"))
            self.assertEqual(cmd.call_args.args, ("restore", "alpm-1", cmd.call_args_list[0].args[2]))


if __name__ == "__main__":
    unittest.main()
