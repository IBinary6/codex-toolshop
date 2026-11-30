#!/usr/bin/env python3
"""Install System Proxy for Codex and complete proxy configuration."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Sequence

import setup_proxy
from session_start import CodexClient, SessionStartError, ensure_feature, validate_codex_version


class InstallError(RuntimeError):
    """Indicate plugin installation or Codex CLI failure."""


PLUGIN_NAME = "system-proxy-codex"
MARKETPLACE_NAME = "codex-toolshop"


def install_plugin(home: Path, plugin_root: Path) -> str:
    """Register the bundled marketplace or use the copy in this Codex home's cache."""

    bundle_root = plugin_root.parent.parent
    bundle_installer = bundle_root / "install-marketplace.py"
    if (plugin_root == bundle_root / "plugins" / PLUGIN_NAME
            and (bundle_root / ".agents" / "plugins" / "marketplace.json").is_file()
            and bundle_installer.is_file()):
        try:
            result = subprocess.run(
                [sys.executable, str(bundle_installer), "--codex-home", str(home), PLUGIN_NAME],
                cwd=bundle_root,
            )
        except OSError as error:
            raise InstallError(f"Cannot run the offline marketplace installer: {error}") from error
        if result.returncode != 0:
            raise InstallError(f"Offline marketplace installation failed (exit {result.returncode})")
        return f"Installed or refreshed {PLUGIN_NAME} from the local marketplace."

    cache = home / "plugins" / "cache" / MARKETPLACE_NAME / PLUGIN_NAME
    if plugin_root.parent == cache.resolve() and (plugin_root / ".codex-plugin" / "plugin.json").is_file():
        return f"Using the cached {PLUGIN_NAME} files in {home}."

    raise InstallError(
        f"Extract the complete offline bundle and run `python install-marketplace.py {PLUGIN_NAME}` "
        "from its root, or use --skip-plugin-install to configure this Codex home directly."
    )


def _print_settings(settings: setup_proxy.ProxySettings) -> None:
    """Print only a redacted proxy configuration summary."""

    print(f"Proxy source: {settings.source}")
    for url in settings.urls():
        print(f"Proxy: {setup_proxy.redact_proxy_url(url)}")


def main(argv: Sequence[str] | None = None) -> int:
    """Install the plugin, merge .env, and enable system proxy support."""

    if sys.version_info < setup_proxy.MIN_PYTHON:
        required = ".".join(str(part) for part in setup_proxy.MIN_PYTHON)
        print(f"Error: Python {required} or later is required", file=sys.stderr)
        return 2
    parser = setup_proxy.build_parser(
        description="Install System Proxy from the local Codex Toolshop bundle and configure the Codex proxy",
        epilog=f"Install or update from the bundle root with `python install-marketplace.py {PLUGIN_NAME}`.",
    )
    args = parser.parse_args(argv)
    try:
        setup_proxy.validate_arguments(args)
        home = setup_proxy.codex_home_from_env(args.codex_home)
        if args.verbose:
            print(f"Python: {sys.version.split()[0]}")
            print(f"CODEX_HOME: {home}")
            print(f"Platform: {sys.platform}")
        client = CodexClient(codex_home=home)

        if args.dry_run:
            version = client.version()
            validate_codex_version(version)
            client.feature_enabled("respect_system_proxy")
            print(f"DRY RUN: Codex CLI {version} supports respect_system_proxy")
        elif not args.skip_plugin_install:
            print(install_plugin(home, Path(__file__).resolve().parents[1]))

        if not args.config_only:
            settings = setup_proxy.resolve_proxy_settings(
                port=args.port,
                proxy_url=args.proxy_url,
                http_proxy_url=args.http_proxy_url,
                https_proxy_url=args.https_proxy_url,
                all_proxy_url=args.all_proxy_url,
                validate_connection=not args.dry_run,
            )
            result = setup_proxy.merge_env_file(home, settings, dry_run=args.dry_run)
            _print_settings(settings)
            if args.dry_run:
                print(f"DRY RUN: {'Would update' if result.changed else 'No update needed'} {result.env_path}")
            else:
                print(f"{'Updated' if result.changed else 'No update needed'} {result.env_path}")
                if result.backup_path:
                    print(f"Backup: {result.backup_path}")
                if result.legacy_wss_proxy_present:
                    print("Note: wss_proxy was preserved, but current Codex does not read this nonstandard variable.")

        if not args.dry_run:
            data_dir = home / "plugins" / "data" / "system-proxy-codex"
            feature = ensure_feature(client, data_dir, force=True)
            print("respect_system_proxy enabled." if feature.changed else "respect_system_proxy is already enabled.")
            print("Configuration complete. Fully quit and reopen Codex.")
        return 0
    except (InstallError, SessionStartError, setup_proxy.ProxySetupError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2
    except OSError as error:
        print(f"Error: .env or plugin state file operation failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
