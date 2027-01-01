"""Run the guest script in a temporary home, with no LXD daemon required."""
import hashlib
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import agent


class NeofetchHost(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.bin = self.home / "bin"
        self.bin.mkdir()
        for tool in ("bash", "awk", "cat", "mkdir", "mktemp", "rm", "grep", "cp",
                     "mv", "ln", "sha256sum", "chmod", "touch"):
            (self.bin / tool).symlink_to(shutil.which(tool))
        self.binary = self.bin / "neofetch"
        self.binary.touch(mode=0o755)
        self.config = self.home / ".config/neofetch/config.conf"
        stub = patch.object(agent, "lxc", side_effect=self.guest)
        self.addCleanup(stub.stop)
        stub.start()

    def guest(self, *args, stdin="", timeout=60):
        self.assertEqual(args[:2], ("exec", "alpm-7"))
        cmd = list(args[args.index("--") + 1:])
        self.assertEqual(cmd[:2], ["/bin/sh", "-ec"])
        cmd[2] = cmd[2].replace("/usr/local/bin", '"$HOME/bin"')
        return subprocess.check_output(cmd, text=True, input=stdin, timeout=5,
                                       env=dict(HOME=str(self.home), PATH=str(self.bin)))

    def apply(self, label):
        with patch.object(agent, "managed"):
            agent.operation("neofetch", {"vmid": 7, "neofetchHost": label})

    def model(self):
        return subprocess.check_output(
            ["bash", "-ec", 'get_model() { model=KVM; }; source "$1"; get_model; printf %s "$model"',
             "test", str(self.config)], text=True)

    def test_create_change_and_clear(self):
        self.apply("VIP Host")
        self.assertEqual(self.model(), "VIP Host")
        self.apply("VIP India")
        self.assertEqual(self.model(), "VIP India")
        self.assertEqual(self.config.read_text().count("alpm-neofetch-host"), 1)
        self.apply("")
        self.assertEqual(self.model(), "KVM")

    def test_preserve_config(self):
        original = 'print_info() {\n    prin "Host" "VIP Host"\n}\ncustom_var=1'
        self.config.parent.mkdir(parents=True)
        self.config.write_text(original)
        self.apply("My Lab")
        self.assertEqual(self.model(), "My Lab")
        self.assertIn('info "Host" model', self.config.read_text())
        self.assertIn("custom_var=1", self.config.read_text())
        self.assertEqual(Path(str(self.config)+".before-panel").read_text(), original)

    def test_missing_neofetch_triggers_install_once(self):
        self.binary.unlink()
        with patch.object(agent, "install_neofetch") as install:
            self.apply("VIP Host")
            install.assert_called_once_with("alpm-7")
            self.apply("")
            install.assert_called_once()

    def test_download_integrity_and_cache(self):
        agent.neofetch_source.cache_clear()
        self.addCleanup(agent.neofetch_source.cache_clear)
        with patch.object(agent.subprocess, "run") as fetch:
            fetch.return_value.stdout = b"bad download"
            with self.assertRaises(ValueError):
                agent.neofetch_source()
            digest = hashlib.sha256(b"verified").hexdigest()
            with patch.object(agent, "NEOFETCH_SHA256", digest):
                fetch.return_value.stdout = b"verified"
                self.assertEqual(agent.neofetch_source(), "verified")
                self.assertEqual(agent.neofetch_source(), "verified")
                self.assertEqual(fetch.call_count, 2)

    def test_install_and_reuse(self):
        self.binary.unlink()
        script = "#!/bin/sh\necho test\n"
        with patch.object(agent, "neofetch_source", return_value=script) as download, \
                patch.object(agent, "NEOFETCH_SHA256", hashlib.sha256(script.encode()).hexdigest()):
            self.apply("VIP Host")
            self.assertEqual(self.binary.read_text(), script)
            self.assertTrue(os.access(self.binary, os.X_OK))
            self.apply("Second Host")
            download.assert_called_once()

    def test_package_fallback(self):
        self.binary.unlink()
        apk = self.bin / "apk"
        apk.write_text('#!/bin/sh\n[ "$3" = neofetch ] || exit 1\ntouch "$HOME/bin/neofetch"\nchmod +x "$HOME/bin/neofetch"\n')
        apk.chmod(0o755)
        with patch.object(agent, "neofetch_source", side_effect=OSError("offline")):
            self.apply("VIP Host")
        self.assertTrue(self.binary.exists())

    def test_failed_setup_keeps_deployment(self):
        spec = dict(vmid=7, image="ubuntu:22.04", name="demo", neofetchHost="VIP Host")
        with patch.object(agent, "images", {spec["image"]}), \
                patch.object(agent, "managed"), patch.object(agent, "image_source", return_value="test"), \
                patch.object(agent, "configure"), patch.object(agent, "credentials"), \
                patch.object(agent, "read", return_value=[{"status":"Stopped"}]), \
                patch.object(agent, "lxc") as lxc, patch("builtins.print"), \
                patch.object(agent, "neofetch_host", side_effect=RuntimeError("offline")) as brand:
            for op in ("create", "reinstall"):
                self.assertEqual(agent.operation(op, spec), {"neofetchPending": True})
            self.assertEqual(brand.call_count, 2)
            self.assertFalse(any(c.args[:2] == ("delete", "alpm-7") for c in lxc.call_args_list))
            spec["neofetchHost"] = ""
            self.assertEqual(agent.operation("create", spec), "OK")
            self.assertEqual(brand.call_count, 2)

    def test_invalid_labels(self):
        for value in ["a'b", "a\nb", "$(id)", "a" * 49, None]:
            with self.assertRaises(ValueError):
                self.apply(value)
        self.assertFalse(self.config.exists())


if __name__ == "__main__":
    unittest.main()
