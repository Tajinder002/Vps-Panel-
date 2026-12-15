"""Local contract checks. No LXD daemon or privileged operations required."""

import json
from unittest.mock import patch
import unittest
import agent


class AgentTest(unittest.TestCase):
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

    def test_proxy(self):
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
