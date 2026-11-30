#!/usr/bin/env python3
"""Exercise the released ZIP with an isolated, real Codex CLI."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import zipfile


ROOT = Path(__file__).resolve().parents[1]
MARKETPLACE = "codex-toolshop"
CATALOG = ".agents/plugins/marketplace.json"
ENABLED = "context7-codex"
DISABLED = "tavily-codex"
EXTRA = "fetch-codex"
LEGACY_URL = "https://legacy-marketplace.invalid/example/codex-toolshop.git"


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def run(*args, cwd, env=None, check=True):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8",
                            errors="replace", timeout=60)
    if check and result.returncode:
        raise AssertionError(f"{args!r} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result


def isolated_env():
    env = {name: value for name, value in os.environ.items() if not name.startswith(("GIT_", "GCM_"))}
    for name in ("OPENAI_API_KEY", "CODEX_API_KEY"):
        env.pop(name, None)
    env.update(
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_ALLOW_PROTOCOL="",
        GIT_TERMINAL_PROMPT="0",
        GCM_INTERACTIVE="never",
        HTTP_PROXY="http://127.0.0.1:1",
        HTTPS_PROXY="http://127.0.0.1:1",
        ALL_PROXY="http://127.0.0.1:1",
        NO_PROXY="",
    )
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        env[name.lower()] = env[name]
    return env


def config(home):
    return tomllib.loads((home / "config.toml").read_text(encoding="utf-8"))


def selector(name):
    return f"{name}@{MARKETPLACE}"


def check_marketplace(home, bundle):
    source = config(home)["marketplaces"][MARKETPLACE]
    require(source["source_type"] == "local", f"expected local marketplace, got {source}")
    require(bundle.samefile(source["source"]), f"marketplace source is outside the extracted ZIP: {source}")


def check_extracted_zip(archive, expansion, commit, *, repository_archive=False):
    with zipfile.ZipFile(archive) as package_zip:
        require(package_zip.comment.decode("ascii") == commit, "ZIP provenance does not match the Git revision")
        require(package_zip.testzip() is None, "ZIP contains corrupt entries")
        roots = set()
        excluded = {"", ".", "..", ".git", ".env", "node_modules"}
        for entry in package_zip.namelist():
            parts = entry.rstrip("/").split("/")
            require("\\" not in entry and not excluded.intersection(parts) and (len(parts) > 1 or entry.endswith("/")),
                    f"unexpected ZIP path: {entry}")
            roots.add(parts[0])
        require(len(roots) == 1, "ZIP must contain one root directory")
        root, = roots
        require(repository_archive or root == MARKETPLACE, f"unexpected marketplace ZIP root: {root}")
        package_zip.extractall(expansion)

    bundle = (expansion / root).resolve()
    for path in ("README.md", "install-marketplace.py", "scripts/install_system_proxy_codex.py"):
        require((bundle / path).is_file(), f"missing {path} in the extracted ZIP")
    catalog = json.loads((bundle / CATALOG).read_bytes())
    require(catalog["name"] == MARKETPLACE, "ZIP marketplace was renamed")
    plugins = {entry["name"] for entry in catalog["plugins"]}
    require(plugins == {path.name for path in (bundle / "plugins").iterdir()}, "ZIP differs from the catalog")
    for name in plugins:
        manifest = bundle / "plugins" / name / ".codex-plugin" / "plugin.json"
        require(json.loads(manifest.read_bytes())["name"] == name, f"payload has wrong manifest for {name}")
    return bundle, len(plugins)


def prepare_legacy_source(bundle, scratch, env):
    """Make a throwaway repo and verify packaging never includes its live edits."""
    source = scratch / "legacy marketplace"
    shutil.copytree(bundle, source)
    stale = "fixture version from the legacy Git marketplace\n"
    for name in (ENABLED, DISABLED):
        (source / "plugins" / name / "README.md").write_text(stale, encoding="utf-8", newline="\n")
    (source / "unrelated.txt").write_text("tracked outside the payload\n", encoding="utf-8")
    run("git", "init", "--quiet", "-b", "legacy", cwd=source, env=env)
    run("git", "add", ".", cwd=source, env=env)
    identity = ("-c", "user.name=Marketplace test", "-c", "user.email=test@example.invalid")
    run("git", *identity, "commit", "--quiet", "-m", "Legacy marketplace", cwd=source, env=env)
    commit = run("git", "rev-parse", "HEAD", cwd=source, env=env).stdout.strip()
    run("git", "switch", "--quiet", "-c", "later", cwd=source, env=env)
    run("git", *identity, "commit", "--quiet", "--allow-empty", "-m", "Later commit", cwd=source, env=env)
    (source / "plugins" / ENABLED / "README.md").write_text("uncommitted content\n", encoding="utf-8")
    (source / "plugins" / ENABLED / "credentials.json").write_text("synthetic untracked fixture\n", encoding="utf-8")

    archive = scratch / "selected revision.zip"
    command = (sys.executable, ROOT / "scripts/package-marketplace.py", "--repo", source,
               "--ref", "legacy", "--output", archive)
    run(*command, cwd=scratch, env=env)
    with zipfile.ZipFile(archive) as package_zip:
        files = package_zip.namelist()
        require(package_zip.comment.decode("ascii") == commit, "packager ignored --ref")
        require(package_zip.read(f"{MARKETPLACE}/plugins/{ENABLED}/README.md").decode() == stale,
                "packager included live worktree content")
        require(not any(path.endswith(("/unrelated.txt", "/credentials.json")) for path in files),
                "packager leaked untracked or unrelated files")
    original = archive.read_bytes()
    refused = run(*command, cwd=scratch, env=env, check=False)
    require(refused.returncode != 0 and archive.read_bytes() == original, "packager overwrote an existing ZIP")
    return source


def test_fresh_install(bundle, scratch, env):
    home = scratch / "fresh codex home"
    home.mkdir()
    trace = scratch / "git-fresh.jsonl"
    install_env = env | {"CODEX_HOME": str(home), "GIT_TRACE2_EVENT": trace.as_posix()}
    command = (sys.executable, bundle / "install-marketplace.py")
    run(*command, cwd=scratch, env=install_env)
    check_marketplace(home, bundle)
    require(not config(home).get("plugins"), "bare registration enabled plugins in a clean Codex home")

    run(*command, ENABLED, EXTRA, cwd=scratch, env=install_env)
    plugins = config(home)["plugins"]
    require(set(plugins) == {selector(ENABLED), selector(EXTRA)}, "installed unexpected plugins in a clean home")
    for name in (ENABLED, EXTRA):
        require(plugins[selector(name)]["enabled"] is True, f"{name} was not enabled")
        manifest = Path(".codex-plugin/plugin.json")
        original = (bundle / "plugins" / name / manifest).read_bytes()
        version = json.loads(original)["version"]
        installed = home / "plugins/cache" / MARKETPLACE / name / version / manifest
        require(installed.read_bytes() == original, f"{name} was not installed from the extracted ZIP")

    relocated = scratch / "relocated marketplace" / MARKETPLACE
    shutil.copytree(bundle, relocated)
    run(sys.executable, relocated / "install-marketplace.py", cwd=scratch, env=install_env)
    check_marketplace(home, relocated)
    require(config(home)["plugins"] == plugins, "changing the local bundle path changed enabled plugins")
    require(not trace.exists(), "clean offline installation invoked Git")


def test_bundled_proxy_installer(bundle, scratch, env):
    home = scratch / "proxy codex home"
    home.mkdir()
    trace = scratch / "git-proxy.jsonl"
    install_env = env | {"CODEX_HOME": str(home), "GIT_TRACE2_EVENT": trace.as_posix()}
    run(sys.executable, bundle / "scripts/install_system_proxy_codex.py", "--config-only", cwd=scratch, env=install_env)
    check_marketplace(home, bundle)
    configured = config(home)
    require(configured["plugins"][selector("system-proxy-codex")]["enabled"] is True,
            "bundled proxy installer did not enable its local plugin")
    require(configured["features"]["respect_system_proxy"] is True, "bundled proxy installer did not configure Codex")
    require(not trace.exists(), "bundled proxy installer invoked Git")


def test_legacy_migration(codex, bundle, source, scratch, env):
    home = scratch / "legacy codex home"
    home.mkdir()
    seed_trace = scratch / "git-seed.jsonl"
    seed_env = env | {
        "CODEX_HOME": str(home),
        "GIT_ALLOW_PROTOCOL": "file",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": f"url.{source.as_uri()}.insteadOf",
        "GIT_CONFIG_VALUE_0": LEGACY_URL,
        "GIT_TRACE2_EVENT": seed_trace.as_posix(),
    }
    run(codex, "plugin", "marketplace", "add", LEGACY_URL, "--ref", "legacy", cwd=scratch, env=seed_env)
    require(seed_trace.stat().st_size > 0, "legacy fixture did not confirm Git tracing is active")
    require(config(home)["marketplaces"][MARKETPLACE]["source"] == LEGACY_URL, "wrong legacy Git fixture")

    plugin_cache = {}
    for name in (ENABLED, DISABLED):
        installed = run(codex, "plugin", "add", selector(name), "--json", cwd=scratch, env=seed_env)
        plugin_cache[name] = Path(json.loads(installed.stdout)["installedPath"]) / "README.md"
    stale_disabled = plugin_cache[DISABLED].read_bytes()
    current_enabled = (bundle / "plugins" / ENABLED / "README.md").read_bytes()
    require(plugin_cache[ENABLED].read_bytes() != current_enabled, "enabled fixture is not stale")

    path = home / "config.toml"
    text = path.read_text(encoding="utf-8")
    disabled_setting = f'[plugins."{selector(DISABLED)}"]\nenabled = '
    require(disabled_setting + "true" in text, "native install did not seed the disabled plugin")
    path.write_text('model = "fixture-model"\n\n' + text.replace(disabled_setting + "true", disabled_setting + "false"),
                    encoding="utf-8")

    trace = scratch / "git-migration.jsonl"
    install_env = env | {"CODEX_HOME": str(home), "GIT_TRACE2_EVENT": trace.as_posix()}
    run(sys.executable, bundle / "install-marketplace.py", cwd=scratch, env=install_env)
    check_marketplace(home, bundle)
    updated = config(home)
    require(updated["model"] == "fixture-model", "migration changed unrelated Codex settings")
    require(updated["plugins"][selector(ENABLED)]["enabled"] is True, "migration disabled an active plugin")
    require(updated["plugins"][selector(DISABLED)]["enabled"] is False, "migration enabled a disabled plugin")
    require(plugin_cache[ENABLED].read_bytes() == current_enabled, "migration kept stale enabled plugin files")
    require(plugin_cache[DISABLED].read_bytes() == stale_disabled, "migration refreshed a disabled plugin")
    require(not trace.exists(), "migration invoked Git against the unavailable legacy source")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    archives = parser.add_mutually_exclusive_group(required=True)
    archives.add_argument("--archive", type=Path, help="ZIP produced by package-marketplace.py")
    archives.add_argument("--repository-archive", type=Path, help="GitHub repository source ZIP for this commit")
    parser.add_argument("--repo", type=Path, default=ROOT, help="Git repository used to build the ZIP")
    parser.add_argument("--ref", default="HEAD", help="Git revision used to build the ZIP")
    args = parser.parse_args()
    codex = shutil.which("codex")
    if not codex:
        parser.error("a real Codex CLI must be on PATH")

    env = isolated_env()
    commit = run("git", "rev-parse", "--verify", "--end-of-options", f"{args.ref}^{{commit}}",
                 cwd=args.repo, env=env).stdout.strip()
    with tempfile.TemporaryDirectory(prefix="toolshop-") as directory:
        scratch = Path(directory).resolve()
        version = run(codex, "--version", cwd=scratch, env=env).stdout.strip()
        if args.repository_archive:
            bundle, count = check_extracted_zip(args.repository_archive, scratch / "downloaded marketplace", commit,
                                                repository_archive=True)
            test_fresh_install(bundle, scratch, env)
            test_bundled_proxy_installer(bundle, scratch, env)
            print(f"Verified GitHub repository ZIP for {commit} with {count} plugins, clean and relocated "
                  f"registration, and bundled System Proxy setup using {version}.")
            return

        bundle, count = check_extracted_zip(args.archive, scratch / "released marketplace", commit)
        source = prepare_legacy_source(bundle, scratch, env)
        test_fresh_install(bundle, scratch, env)
        test_legacy_migration(codex, bundle, source, scratch, env)
        test_bundled_proxy_installer(bundle, scratch, env)
    print(f"Verified ZIP with {count} plugins, clean and relocated registration, offline legacy migration, "
          f"and bundled System Proxy setup using {version}.")


if __name__ == "__main__":
    main()
