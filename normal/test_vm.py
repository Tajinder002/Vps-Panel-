"""Agent contract tests using simulated LXD responses and local temporary files."""
import base64
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock
import agent


class VirtualMachines(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.spec = dict(vmid=123, kind="vm", image="vm:ubuntu:22.04",
                         name="demo", cores=2, disk=16, memory=2048, rate=100,
                         swap=0, username="root", password="test-password")
        for key, value in (("MEDIA", self.root / "media"), ("BACKUPS", self.root / "backups"),
                           ("VM_TEST", self.root / "test"), ("images", {self.spec["image"]}),
                           ("fingerprints", {self.spec["image"]: "a"*64}), ("vm_cache", (0, {})),
                           ("read", Mock(return_value=[]))):
            self.stub(key, value)

    def stub(self, name, value):
        change = patch.object(agent, name, value)
        self.addCleanup(change.stop)
        return change.start()

    def test_boot_test_only_unlocks_after_cleanup(self):
        info = {"kvm": True, "qemu": True, "tested": False, "signature": "abc"}
        self.stub("vm_capabilities", Mock(return_value=info))
        lxc = self.stub("lxc", Mock(return_value='{"status":"Stopped"}'))
        with patch.object(agent.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "exited"):
                agent.test_vm()
            self.assertFalse(agent.VM_TEST.exists())
            self.assertEqual(lxc.call_args.args[0], "delete")
            lxc.return_value = '{"status":"Running"}'
            agent.test_vm()
        self.assertEqual(agent.VM_TEST.read_text(), "abc")
        self.assertIn("--vm", lxc.call_args_list[0].args)
        self.assertEqual(lxc.call_args_list[0].args[3], lxc.call_args_list[3].args[1])

    def test_failed_capability_and_wrong_image_block_launch(self):
        lxc = self.stub("lxc", Mock())
        gate = self.stub("vm_capabilities", Mock(return_value={"tested": False}))
        with self.assertRaisesRegex(ValueError, "boot test"):
            agent.operation("create", self.spec)
        gate.return_value["tested"] = True
        with self.assertRaisesRegex(ValueError, "Image unavailable"):
            agent.operation("create", dict(self.spec, kind="container"))
        lxc.assert_not_called()

    def test_linux_vm_device_and_cloud_init_settings(self):
        cfg = {"devices": {}, "config": {}}
        profile = {"devices": {"root": {"type": "disk"}, "eth0": {"type": "nic"}}}
        self.stub("read", Mock(side_effect=[cfg, profile]))
        lxc = self.stub("lxc", Mock())
        agent.configure("alpm-123", dict(self.spec, secureBoot=True, tpm=True,
                        cloudInit=True, sshKey="ssh-ed25519 public", readRate=25, network="vmnet"))
        result = json.loads(lxc.call_args.kwargs["stdin"])
        c, dev = result["config"], result["devices"]
        self.assertEqual(c["security.secureboot"], "true")
        self.assertNotIn("security.privileged", c)
        self.assertNotIn("limits.memory.swap", c)
        self.assertNotIn("raw.lxc", c)
        self.assertIn("ssh-ed25519 public", c["cloud-init.user-data"])
        self.assertNotIn(self.spec["password"], str(c))
        self.assertEqual(dev["panel-tpm"]["type"], "tpm")
        self.assertEqual(dev["eth0"]["network"], "vmnet")
        self.assertEqual(dev["root"]["limits.read"], "25MB")

    def test_manual_install_never_executes_a_linux_command_in_guest(self):
        self.stub("vm_capabilities", Mock(return_value={"tested": True}))
        self.stub("media_files", Mock(return_value=["win.iso"]))
        self.stub("configure", Mock())
        lxc = self.stub("lxc", Mock())
        spec = dict(self.spec, image="iso:win.iso", iso="win.iso")
        self.assertEqual(agent.operation("create", spec), "OK")
        self.assertIn("--empty", lxc.call_args_list[0].args)
        self.assertIn("--vm", lxc.call_args_list[0].args)
        self.assertEqual([x.args[0] for x in lxc.call_args_list], ["init", "start"])

    def test_late_guest_agent_keeps_booting_vm(self):
        self.stub("vm_capabilities", Mock(return_value={"tested": True}))
        self.stub("configure", Mock())
        def simulate(*args, **kwargs):
            if args[0] == "exec":
                raise RuntimeError("guest not ready")
        lxc = self.stub("lxc", Mock(side_effect=simulate))
        with patch.object(agent.time, "sleep"):
            self.assertTrue(agent.operation("create", self.spec)["loginPending"])
        self.assertNotIn("delete", [x.args[0] for x in lxc.call_args_list])

    def test_configuration_failure_cleans_up_new_guest(self):
        self.stub("vm_capabilities", Mock(return_value={"tested": True}))
        self.stub("configure", Mock(side_effect=RuntimeError("network")))
        lxc = self.stub("lxc", Mock())
        with self.assertRaisesRegex(RuntimeError, "network"):
            agent.operation("create", self.spec)
        self.assertEqual(lxc.call_args.args, ("delete", "alpm-123", "--force"))

    def test_media_integrity_and_paths(self):
        self.stub("shutil", Mock(disk_usage=Mock(return_value=Mock(free=10*2**30))))
        with self.assertRaises(ValueError):
            agent.media_path("../os.iso")
        d = dict(name="os.iso", ref="0"*32)
        block = bytearray(34816)
        chunk = lambda: base64.b64encode(block).decode()
        agent.media_job(dict(d, action="chunk", offset=0, chunk=chunk()))
        with self.assertRaisesRegex(ValueError, "Expected ISO"):
            agent.media_job(dict(d, action="finish", offset=len(block)))
        agent.media_job(dict(d, action="abort"))
        block[32769:32774] = b"CD001"
        agent.media_job(dict(d, action="chunk", offset=0, chunk=chunk()))
        with self.assertRaisesRegex(ValueError, "offset"):
            agent.media_job(dict(d, action="chunk", offset=22, chunk=chunk()))
        agent.media_job(dict(d, action="finish", offset=len(block)))
        self.assertEqual(agent.media_files(), ["os.iso"])
        self.assertEqual(agent.iso_device("os.iso", 10)["boot.priority"], "10")
        self.assertRaises(ValueError, agent.iso_device, "missing.iso")

    def test_remote_identity_mismatch_stops_migration(self):
        self.stub("managed", Mock())
        lxc = self.stub("lxc", Mock(side_effect=[
            "a"*32, '{"status":"Stopped"}', '{"environment":{"certificate_fingerprint":"other"}}']))
        with self.assertRaisesRegex(ValueError, "does not match"):
            agent.lifecycle("alpm-123", "migrate", {"remote":"target", "fingerprint":"expected"})
        self.assertFalse(any(c.args[0]=="copy" for c in lxc.call_args_list))

    def test_unmanaged_or_busy_node_cannot_be_prepared(self):
        with patch.object(agent.platform, "machine", return_value="x86_64"), \
                patch.object(agent.os, "access", return_value=True), \
                patch.object(agent.Path, "exists", side_effect=[True,False]), \
                patch.object(agent, "read", return_value=[{"status":"Running"}]), \
                patch.object(agent.subprocess, "run") as cmd:
            self.assertRaisesRegex(ValueError, "Stop all", agent.install_vm_support)
            cmd.assert_not_called()


if __name__ == "__main__":
    unittest.main()
