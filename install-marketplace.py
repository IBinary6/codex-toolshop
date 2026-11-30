#!/usr/bin/env python3
"""Register an extracted Codex Toolshop bundle and manually update its enabled plugins."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


MARKET = "codex-toolshop"


def catalog(root):
    """Validate the local sources before replacing an existing marketplace registration."""
    data = json.loads((root / ".agents/plugins/marketplace.json").read_text(encoding="utf-8"))
    if data.get("name") != MARKET or not data.get("plugins"):
        raise ValueError("This directory does not contain the Codex Toolshop marketplace.")
    versions = {}
    for entry in data["plugins"]:
        name = entry["name"]
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name) or name in versions:
            raise ValueError(f"Invalid or duplicate plugin name: {name}")
        if entry["source"] != {"source": "local", "path": f"./plugins/{name}"}:
            raise ValueError(f"Expected a bundled local source for {name}.")
        manifest = root / "plugins" / name / ".codex-plugin/plugin.json"
        plugin = json.loads(manifest.read_text(encoding="utf-8"))
        if plugin["name"] != name or not plugin["version"] or plugin["version"] != entry["version"]:
            raise ValueError(f"Plugin manifest and marketplace disagree for {name}.")
        versions[name] = entry["version"]
    return versions


def install(root, home, requested, executable):
    import tomllib

    # Removing a Git registration may also remove its Codex-managed source checkout.
    managed = [home / ".tmp", home / "plugins/cache", home / "marketplaces"]
    if ((root / ".codex-marketplace-install.json").exists()
            or any(root.is_relative_to(path.resolve()) for path in managed)):
        raise ValueError("Extract the ZIP into a permanent directory outside the Codex cache first.")
    versions = catalog(root)
    unknown = set(requested) - versions.keys()
    if unknown:
        raise ValueError("Unknown plugin(s): " + ", ".join(sorted(unknown)))
    config_file = home / "config.toml"

    def read_config():
        try:
            with config_file.open("rb") as stream:
                return tomllib.load(stream)
        except FileNotFoundError:
            return {}

    # Use the host's config writer. Read only the source and enabled selections here.
    config = read_config()
    registrations = config.get("plugins", {})
    selected = [name for name in versions if name in requested
                or registrations.get(f"{name}@{MARKET}", {}).get("enabled") is True]

    env = dict(os.environ, CODEX_HOME=str(home), GIT_ALLOW_PROTOCOL="file",
               GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never")

    def codex(*args):
        result = subprocess.run([executable, "plugin", *args, "--json"], env=env,
                                capture_output=True, encoding="utf-8", errors="replace", timeout=120)
        if result.returncode:
            raise RuntimeError(result.stderr.strip() or f"codex plugin {args[0]} failed ({result.returncode})")
        return json.loads(result.stdout)

    def same_source(entry):
        if entry.get("source_type") != "local" or not entry.get("source"):
            return False
        try:
            # Codex can persist a Windows path with its extended-length prefix.
            return root.samefile(entry["source"])
        except FileNotFoundError:
            return False

    previous = config.get("marketplaces", {}).get(MARKET)
    if previous and not same_source(previous):
        # Codex rejects adding a different source under the same name. Remove only this
        # registration after checking the replacement. The enabled choices are kept by Codex.
        codex("marketplace", "remove", MARKET)
    added = codex("marketplace", "add", str(root))
    if (added.get("marketplaceName") != MARKET
            or not same_source(read_config().get("marketplaces", {}).get(MARKET, {}))):
        raise RuntimeError("Codex did not register the extracted directory as the local source.")
    print(f"Local marketplace: {root}", flush=True)
    for name in selected:
        result = codex("add", f"{name}@{MARKET}")
        if result.get("pluginId") != f"{name}@{MARKET}" or result.get("version") != versions[name]:
            raise RuntimeError(f"Codex did not install {name} {versions[name]}.")
        print(f"Installed {name} {versions[name]}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plugins", nargs="*", help="additional plugin names to install or enable")
    parser.add_argument("--codex-home", type=Path, help="defaults to CODEX_HOME or ~/.codex")
    parser.add_argument("--codex", default="codex", help="Codex CLI executable or full path")
    args = parser.parse_args()
    if sys.version_info < (3, 11):
        parser.exit(2, "Use Python 3.11 or newer to run the bundle installer.\n")
    executable = shutil.which(args.codex)
    if not executable:
        parser.exit(2, "Codex CLI was not found. Put codex on PATH or pass --codex PATH.\n")
    home = args.codex_home or Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    try:
        install(Path(__file__).resolve().parent, home.expanduser().resolve(), args.plugins, executable)
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.TimeoutExpired) as exc:
        parser.exit(1, f"Installation incomplete: {exc}\nAfter resolving the error, rerun this command.\n")


if __name__ == "__main__":
    main()
