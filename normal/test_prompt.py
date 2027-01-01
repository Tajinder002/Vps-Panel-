"""Run on Linux with the Normal Node agent's Python dependencies."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from agent import container_shell


class TerminalPrompt(unittest.TestCase):
    def shell(self, owner, profile="", fallback=False):
        with tempfile.TemporaryDirectory() as home:
            Path(home, ".bash_profile").write_text(profile)
            args = container_shell("alpm-23054342", owner)
            cmd = args[args.index("--") + 1:]
            if fallback:
                cmd[-1] = cmd[-1].replace("[ -x /bin/bash ]", "false")
            result = subprocess.run(
                cmd, input="echo CHECK-OK\ncd /\nexit 0\n", capture_output=True,
                env=dict(os.environ, HOME=home, TERM="dumb"), text=True, timeout=8, check=True
            )
            self.assertIn("CHECK-OK", result.stdout)
            return result.stderr

    def test_profile_cannot_restore_internal_hostname(self):
        output = self.shell("Tajinder",
            "PS1='root@alpm-23054342:~# '\nPROMPT_COMMAND='PS1=old'\n")
        self.assertNotIn("alpm-", output)
        self.assertIn("@Tajinder:~", output)
        self.assertIn("@Tajinder:/", output)

    def test_label_and_fallback(self):
        self.assertIn("@a--id--b:", self.shell("a$(id);b"))
        self.assertIn("@vps:", self.shell(None))
        self.assertIn("root@VIP:", self.shell("VIP", fallback=True))


if __name__ == "__main__":
    unittest.main()
