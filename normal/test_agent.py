"""Local contract checks. No LXD daemon or privileged operations required."""

import json
from unittest.mock import patch
import unittest
import agent


class AgentTest(unittest.TestCase):
    def test_panel_snapshot(self):
        with patch.object(agent, "managed"), patch.object(agent, "lxc") as lxc:
            agent.operation("snapshot", dict(vmid=101, label="weekly", image=self.data["image"]))
            self.assertEqual(lxc.call_args_list[0].args, ("config","set","alpm-101","user.alpm.image",self.data["image"]))
            lxc.assert_called_with("snapshot", "alpm-101", "panel-weekly", timeout=300)
            with self.assertRaises(ValueError):
                agent.operation("restore", dict(vmid=101, label="../invalid"))
            with patch.object(agent, "read", return_value=[{"status":"Running"}]):
                with self.assertRaises(ValueError):
                    agent.operation("restore", dict(vmid=101, label="weekly"))
            with patch.object(agent, "read", side_effect=[
                [{"status":"Stopped"}], {"devices":{}, "config":{}}, {"config":{}}
            ]):
                restored = agent.operation("restore", dict(vmid=101, label="weekly"))
                self.assertEqual(restored, {"image":"local:unknown"})
                backup, restore, edit, cleanup = lxc.call_args_list[-4:]
                self.assertEqual(backup.args[0], "snapshot")
                self.assertEqual(restore.args, ("restore","alpm-101","panel-weekly"))
                self.assertEqual(edit.args, ("config","edit","alpm-101"))
                self.assertEqual(cleanup.args, ("delete", "alpm-101/"+backup.args[2]))

    def setUp(self):
        self.data = dict(
            vmid=101,
            cores=2,
            memory=512,
            swap=0,
            disk=4,
            rate=20,
            username="guest",
            password="sample-secret",
            name="unit-host",
            image="images:debian/12",
        )

    def test_image_filter(self):
        images = [
            dict(
                type="container",
                architecture=agent.platform.machine(),
                aliases=[dict(name="debian/12")],
            ),
            dict(
                type="virtual-machine",
                architecture=agent.platform.machine(),
                aliases=[dict(name="excluded")],
            ),
        ]
        with patch.object(agent, "read", return_value=images):
            self.assertIn("images:debian/12", agent.discover())
            self.assertNotIn("images:excluded", agent.discover())

    def test_limits_and_secret(self):
        profile = {
            "devices": {"root": {"type": "disk", "path": "/"}, "eth0": {"type": "nic"}}
        }
        with patch.object(
            agent, "read", side_effect=[dict(config={}, devices={}), profile]
        ), patch.object(agent, "lxc") as cli:
            agent.configure("alpm-101", self.data)
            sent = json.loads(cli.call_args.kwargs["stdin"])
            self.assertEqual(sent["config"]["security.privileged"], "false")
            self.assertEqual(sent["devices"]["eth0"]["limits.max"], "20Mbit")
            self.assertEqual(sent["devices"]["root"]["size"], "4GiB")
            self.assertNotIn(self.data["password"], str(sent))
            agent.credentials("alpm-101", self.data)
            self.assertNotIn(self.data["password"], str(cli.call_args.args))
            self.assertEqual(cli.call_args.kwargs["stdin"], "guest:sample-secret\n")

    def test_unmanaged(self):
        with patch.object(agent, "lxc", return_value="") as cli:
            with self.assertRaises(ValueError):
                agent.operation("delete", self.data)
            self.assertEqual(cli.call_count, 1)

    def test_cleanup(self):
        with patch.object(agent, "images", {self.data["image"]}), patch.object(
            agent, "configure", side_effect=ValueError
        ), patch.object(agent, "lxc") as cli:
            with self.assertRaises(ValueError):
                agent.operation("create", self.data)
            cli.assert_called_with("delete", "alpm-101", "--force")

    def test_empty_refresh_clears_previous_catalog(self):
        import asyncio
        from unittest.mock import AsyncMock
        with patch.object(agent, "images", {"images:stale"}), patch.object(
            agent, "discover", return_value=set()
        ), patch.object(agent.asyncio, "sleep", AsyncMock(side_effect=RuntimeError("end"))):
            with self.assertRaisesRegex(RuntimeError,"end"):
                asyncio.run(agent.refresh())
            self.assertEqual(agent.images,set())

    def test_storage_failure_never_uses_host_disk(self):
        with patch.object(agent, "read", side_effect=[RuntimeError("pool offline"), []]):
            h = agent.sample()["host"]
            self.assertGreater(h["hostTotal"], 0)
            self.assertEqual((h["maxdisk"], h["freeDisk"]), (0, 0))

    def test_reinstall_restore(self):
        with patch.object(agent, "images", {self.data["image"]}), patch.object(
            agent, "read", return_value=[{"status": "Running"}]
        ), patch.object(agent, "configure", side_effect=ValueError("setup failed")), patch.object(
            agent, "lxc", return_value="alpm-101"
        ) as cli:
            with self.assertRaisesRegex(RuntimeError, "Restored"):
                agent.operation("reinstall", self.data)
            calls = [c.args for c in cli.call_args_list]
            self.assertEqual([c[0] for c in calls], ["config","snapshot","stop","rebuild","stop","restore","start"])
            self.assertEqual(calls[1][2], calls[-2][2])

    def test_no_snapshot_no_rebuild(self):
        with patch.object(agent, "images", {self.data["image"]}), patch.object(
            agent, "read", return_value=[{"status": "Running"}]
        ), patch.object(agent, "lxc", side_effect=["alpm-101",RuntimeError("no snapshot")]) as cli:
            with self.assertRaisesRegex(RuntimeError,"no snapshot"):
                agent.operation("reinstall",self.data)
            self.assertEqual(cli.call_count,2)

    def test_receipt_survives_disconnect(self):
        import asyncio, tempfile, os
        from unittest.mock import AsyncMock
        key = "a"*64
        old = os.getcwd()
        with tempfile.TemporaryDirectory() as directory, patch.object(agent,"operation",return_value="OK"):
            try:
                os.chdir(directory)
                ws = AsyncMock()
                ws.send.side_effect = ConnectionError()
                with self.assertRaises(ConnectionError):
                    asyncio.run(agent.job(ws,dict(key=key,op="create",data=self.data,tracked=True)))
                result = agent.receipt(key).read_text()
                self.assertEqual(json.loads(result)["result"],"OK")
                self.assertNotIn(self.data["password"],result)
            finally:
                os.chdir(old)

    def test_boot_policy(self):
        for mode, expected in [("restore", None), ("off", "false")]:
            cfg = dict(config={"boot.autostart": "false"}, devices={"root": {}, "eth0": {}})
            with patch.object(agent, "read", side_effect=[cfg, {"devices": {}}]), patch.object(agent, "lxc") as cli:
                agent.configure("alpm-101", dict(self.data, startup=mode))
                result = json.loads(cli.call_args.kwargs["stdin"])["config"]
                self.assertEqual(result.get("boot.autostart"), expected)

    def test_legacy_boot_sync(self):
        with patch.object(agent, "lxc", return_value="alpm-101") as cli:
            agent.sync_boot(101, "restore")
            cli.assert_called_with("config", "unset", "alpm-101", "boot.autostart")
            agent.sync_boot(101, "false")
            cli.assert_called_with("config", "set", "alpm-101", "boot.autostart", "false")
        with patch.object(agent, "lxc", return_value="") as cli:
            with self.assertRaises(ValueError):
                agent.sync_boot(101, "restore")
            self.assertEqual(cli.call_count, 1)

    def test_image_protection(self):
        fp = "a"*64
        image = dict(fingerprint=fp, type="container", aliases=[dict(name="alpm-cache-"+"b"*32)])
        for instances, item in [
            ([{"config":{"volatile.base_image":fp}}], image),
            ([],dict(image, public=True)), ([],dict(image, aliases=[])),
            ([],dict(image, used_by=["volume"])),
        ]:
            with patch.object(agent,"read",side_effect=[instances,[item]]), patch.object(agent,"lxc") as cli:
                with self.assertRaises(ValueError):
                    agent.image_operation(dict(action="remove",fingerprint=fp))
                cli.assert_not_called()
        with patch.object(agent,"read",side_effect=[[],[image]]), patch.object(agent,"lxc") as cli:
            agent.image_operation(dict(action="remove",fingerprint=fp))
            cli.assert_called_once_with("image","delete","local:"+fp)

    def test_local_image_preferred(self):
        fp = "d"*64
        alias = self.data["image"]
        with patch.object(agent, "fingerprints", {alias:fp}), patch.object(
            agent,"read",side_effect=[[{"fingerprint":fp}],[]]
        ):
            self.assertEqual(agent.image_source(alias), "local:"+fp)
            self.assertEqual(agent.image_source(alias), alias)

    def test_image_download(self):
        fp = "b"*64
        alias = self.data["image"]
        with patch.object(agent,"images",{alias}), patch.object(agent,"fingerprints",{alias:fp}), patch.object(
            agent,"local_catalog",return_value=[]
        ), patch.object(agent,"lxc") as cli:
            agent.image_operation(dict(action="download",image=alias))
            self.assertEqual(cli.call_args.args[:4],("image","copy","images:"+fp,"local:"))
            with self.assertRaises(ValueError):
                agent.image_operation(dict(action="download",image="not-available"))

    def test_cached_image_fallback(self):
        fp = "b"*64
        local = dict(type="container", architecture=agent.platform.machine(), fingerprint=fp)
        with patch.object(agent, "fingerprints", {"images:debian/12":fp,"ubuntu:24.04":"c"*64}), patch.object(
            agent, "read", side_effect=[RuntimeError("offline"),RuntimeError("offline"),[local]]
        ):
            self.assertEqual(agent.discover(), {"images:debian/12"})

    def test_failed_restore_keeps_recovery(self):
        with patch.object(agent, "managed"), patch.object(agent, "read", return_value=[{"status":"Stopped"}]), patch.object(
            agent, "lxc", side_effect=[None,RuntimeError("failure"),RuntimeError("rollback failed")]
        ) as cli:
            with self.assertRaisesRegex(RuntimeError,"Recovery needed: alpm-101/recovery-"):
                agent.operation("restore", dict(vmid=101,label="weekly"))
            self.assertEqual(cli.call_count,3)
            self.assertEqual(cli.call_args.args,("restore","alpm-101",cli.call_args_list[0].args[2]))

    def test_stopped_password(self):
        with patch.object(agent, "managed"), patch.object(agent,"read",return_value=[{"status":"Stopped"}]), patch.object(agent,"credentials") as change:
            with self.assertRaisesRegex(ValueError,"Start the VPS"):
                agent.operation("password",self.data)
            change.assert_not_called()

    def test_proxy_update(self):
        with patch.object(agent,"managed"), patch.object(agent,"read",return_value={"devices":{"alpm-tcp-8080":{"type":"proxy"}}}), patch.object(agent,"lxc") as cli:
            agent.operation("forward",dict(self.data,proto="tcp",ipv6=False,host=8080,guest=81,remove=False))
            self.assertEqual(cli.call_args.args[:5],("config","device","set","alpm-101","alpm-tcp-8080"))
            self.assertIn("connect=tcp:127.0.0.1:81",cli.call_args.args)

    @patch.object(agent,"read",return_value={"devices":{}})
    def test_proxy(self, read):
        with patch.object(agent, "lxc", return_value="alpm-101") as cli:
            agent.operation(
                "forward",
                dict(
                    self.data, proto="tcp", ipv6=True, host=8080, guest=80, remove=False
                ),
            )
            self.assertIn("listen=tcp:[::]:8080", cli.call_args.args)


if __name__ == "__main__":
    unittest.main()
