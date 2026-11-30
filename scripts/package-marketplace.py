#!/usr/bin/env python3
"""Build a local Codex marketplace ZIP from a committed Git tree."""

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile


MARKETPLACE = "codex-toolshop"
CATALOG = ".agents/plugins/marketplace.json"
ROOT_FILES = (CATALOG, "README.md", "install-marketplace.py", "scripts/install_system_proxy_codex.py")


def git(repo, *args, stdout=subprocess.PIPE):
    result = subprocess.run(["git", "-C", repo, *args], stdout=stdout, stderr=subprocess.PIPE)
    if result.returncode:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise ValueError(detail or f"git {args[0]} exited with status {result.returncode}")
    return result.stdout


def plugin_directories(repo, commit):
    catalog = json.loads(git(repo, "show", f"{commit}:{CATALOG}"))
    if catalog.get("name") != MARKETPLACE or not catalog.get("plugins"):
        raise ValueError(f"{CATALOG} must define the {MARKETPLACE} marketplace and its plugins")

    directories = []
    for plugin in catalog["plugins"]:
        name = plugin.get("name", "")
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name):
            raise ValueError(f"invalid plugin name in {CATALOG}: {name!r}")
        directory = f"plugins/{name}"
        source = plugin.get("source", {})
        if source.get("source") != "local" or source.get("path") != f"./{directory}":
            raise ValueError(f"{name} must use a local source at ./{directory}")
        directories.append(directory)
    if len(set(directories)) != len(directories):
        raise ValueError(f"duplicate plugins in {CATALOG}")
    return directories


def archive_members(repo, commit, directories):
    listing = git(repo, "ls-tree", "-rz", "--full-tree", commit, "--", *ROOT_FILES, *directories)
    files = set()
    for entry in listing.decode("utf-8").rstrip("\0").split("\0"):
        metadata, path = entry.split("\t", 1)
        if metadata.split()[0] not in {"100644", "100755"}:
            raise ValueError(f"ZIP payload must contain regular Git files: {path}")
        files.add(path)

    required = set(ROOT_FILES) | {f"{directory}/.codex-plugin/plugin.json" for directory in directories}
    missing = sorted(required - files)
    if missing:
        raise ValueError(f"missing committed payload: {', '.join(missing)}")
    return {f"{MARKETPLACE}/{path}" for path in files}


def package(repo, ref, output):
    if output.suffix.lower() != ".zip":
        raise ValueError("output filename must end in .zip")
    if output.exists() or output.is_symlink():
        raise FileExistsError(f"output already exists: {output}")

    commit = git(repo, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").decode().strip()
    directories = plugin_directories(repo, commit)
    members = archive_members(repo, commit, directories)
    with tempfile.TemporaryFile() as archive:
        git(repo, "archive", "--format=zip", f"--prefix={MARKETPLACE}/", commit, "--", *ROOT_FILES,
            *directories, stdout=archive)
        with zipfile.ZipFile(archive) as package_zip:
            archived = {entry.filename for entry in package_zip.infolist() if not entry.is_dir()}
        if archived != members:
            raise ValueError("ZIP members differ from the selected Git files; check Git export attributes")

        archive.seek(0)
        output.parent.mkdir(parents=True, exist_ok=True)
        destination = output.open("xb")
        try:
            with destination:
                shutil.copyfileobj(archive, destination)
        except OSError:
            output.unlink()
            raise
    return commit, len(directories)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1],
                        help="Git repository to package (default: this script's repository)")
    parser.add_argument("--ref", default="HEAD", help="committed Git revision (default: HEAD)")
    parser.add_argument("--output", type=Path, default=Path("dist/codex-toolshop.zip"),
                        help="new ZIP file to create (default: dist/codex-toolshop.zip)")
    args = parser.parse_args()
    try:
        commit, count = package(args.repo.resolve(), args.ref, args.output)
    except (KeyError, OSError, TypeError, ValueError, zipfile.BadZipFile) as exc:
        parser.exit(1, f"package-marketplace: {exc}\n")
    print(f"{args.output.resolve()} ({count} plugins from {commit})")


if __name__ == "__main__":
    main()
