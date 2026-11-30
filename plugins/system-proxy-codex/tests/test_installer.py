import contextlib
import io
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = PLUGIN_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import install_system_proxy_codex as installer


class PluginInstallTest(unittest.TestCase):
    def make_bundle(self, root):
        """Create the path layout used by an unpacked release."""
        plugin_root = root / "plugins" / "system-proxy-codex"
        plugin_root.mkdir(parents=True)
        catalog = root / ".agents" / "plugins" / "marketplace.json"
        catalog.parent.mkdir(parents=True)
        catalog.write_text("{}", encoding="utf-8")
        (root / "install-marketplace.py").touch()
        return plugin_root

    def test_inspection_does_not_install_enable_or_write_configuration(self):
        """Exercise read-only diagnostics through real arguments without installing, enabling, or writing configuration."""
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp) / "codex-home"
            client = mock.Mock()
            client.version.return_value = "0.146.1"
            client.feature_enabled.return_value = False
            with mock.patch.object(installer, "CodexClient", return_value=client), \
                    mock.patch.object(installer, "install_plugin") as install, \
                    mock.patch.object(installer, "ensure_feature") as enable, \
                    contextlib.redirect_stdout(io.StringIO()):
                code = installer.main(["--codex-home", str(home), "--dry-run",
                                       "--port", "7890"])
            self.assertEqual(code, 0)
            self.assertFalse(home.exists())
            install.assert_not_called()
            enable.assert_not_called()
            client.feature_enabled.assert_called_once_with("respect_system_proxy")

    def test_bundled_install_uses_only_local_installer(self):
        """Pass the same Codex home and this plugin's name to the local installer."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "bundle with spaces"
            home = root.parent / "codex-home"
            plugin_root = self.make_bundle(root)
            with mock.patch.object(installer.subprocess, "run", return_value=mock.Mock(returncode=0)) as run:
                message = installer.install_plugin(home, plugin_root)
            run.assert_called_once_with(
                [sys.executable, str(root / "install-marketplace.py"), "--codex-home", str(home),
                 "system-proxy-codex"],
                cwd=root,
            )
            self.assertIn("local marketplace", message)

    def test_cached_plugin_does_not_invoke_marketplace(self):
        """Reuse a cache in the selected home, including a copy installed before migration."""
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            plugin_root = home / "plugins" / "cache" / "codex-toolshop" / "system-proxy-codex" / "1.0.0"
            manifest = plugin_root / ".codex-plugin" / "plugin.json"
            manifest.parent.mkdir(parents=True)
            manifest.touch()
            with mock.patch.object(installer.subprocess, "run") as run:
                self.assertIn("Using the cached", installer.install_plugin(home, plugin_root))
                with self.assertRaisesRegex(installer.InstallError, "install-marketplace.py system-proxy-codex"):
                    installer.install_plugin(home / "other-home", plugin_root)
            run.assert_not_called()

    def test_install_failure_is_not_reported_as_success(self):
        """A failed local install stops the combined setup."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            plugin_root = self.make_bundle(root)
            with mock.patch.object(installer.subprocess, "run", return_value=mock.Mock(returncode=7)):
                with self.assertRaisesRegex(installer.InstallError, "installation failed.*exit 7"):
                    installer.install_plugin(root / "home", plugin_root)

    def test_offline_wrapper_uses_siblings_and_propagates_exit_code(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            wrapper = root / "scripts" / "install_system_proxy_codex.py"
            wrapper.parent.mkdir()
            shutil.copyfile(PLUGIN_ROOT.parents[1] / "scripts" / wrapper.name, wrapper)
            command = [sys.executable, str(wrapper), "--dry-run"]
            missing = subprocess.run(command, cwd=root.parent, capture_output=True, text=True)
            self.assertEqual(missing.returncode, 2)
            self.assertIn("complete offline bundle", missing.stderr)

            bundled = root / "plugins" / "system-proxy-codex" / "scripts"
            bundled.mkdir(parents=True)
            (bundled / "setup_proxy.py").touch()
            (bundled / "session_start.py").touch()
            (bundled / wrapper.name).write_text(
                "import sys\nprint(sys.argv[1:])\nraise SystemExit(7)\n", encoding="utf-8"
            )
            installed = subprocess.run(command, cwd=root.parent, capture_output=True, text=True)
            self.assertEqual(installed.returncode, 7)
            self.assertIn("['--dry-run']", installed.stdout)


if __name__ == "__main__":
    unittest.main()
