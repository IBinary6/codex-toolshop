#!/usr/bin/env python3
"""Build or verify the Windows Superpwsh Job Owner from its C# source."""

import argparse
import base64
import hashlib
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.request import build_opener, HTTPRedirectHandler
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins" / "superpwsh-codex"
SOURCE = PLUGIN / "scripts" / "JobOwner.cs"
OUTPUT = PLUGIN / "libexec" / "JobOwner.exe"

# Exact package bytes and SHA-512 values from the official NuGet package catalog.
# https://api.nuget.org/v3/catalog0/data/2024.12.04.06.24.26/microsoft.net.compilers.toolset.4.12.0.json
ROSLYN = (
    "microsoft.net.compilers.toolset", "4.12.0", 21775071,
    "1BZRdR4ED6zF4oP56DBOpWTBMTRMu7mMJNt2pUXWAHenbun+KH9YBTZ85wpzAvQqG57Sx1cin7mGPT82rAAEZQ==",
)
# https://api.nuget.org/v3/catalog0/data/2022.08.19.22.04.09/microsoft.netframework.referenceassemblies.net48.1.0.3.json
NET48 = (
    "microsoft.netframework.referenceassemblies.net48", "1.0.3", 20997929,
    "XWKgyeNadNcTQaIVvQB8BrdCNrEar6fo/de1OdQRZ9HFy0jcBSaM8IV5q64ZampsSnC8AlTsACaGZUuoFw41RA==",
)
REFERENCES = ("mscorlib.dll", "System.dll", "System.Core.dll", "System.Web.Extensions.dll")


class OfficialNugetOnly(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def package(*, name, version, size, sha512):
    url = f"https://api.nuget.org/v3-flatcontainer/{name}/{version}/{name}.{version}.nupkg"
    payload = bytearray()
    deadline = time.monotonic() + 90
    with build_opener(OfficialNugetOnly()).open(url, timeout=15) as response:
        while len(payload) <= size:
            chunk = response.read1(min(1024 * 1024, size + 1 - len(payload)))
            if not chunk:
                break
            payload.extend(chunk)
            if time.monotonic() > deadline:
                raise TimeoutError(f"Timed out downloading {name}")
    if len(payload) != size or hashlib.sha512(payload).digest() != base64.b64decode(sha512):
        raise ValueError(f"NuGet package {name} {version} failed pinned size or SHA-512 verification")
    return ZipFile(io.BytesIO(payload))


def unpack(spec, workspace, *, prefix=None, names=None):
    name, version, size, sha512 = spec
    with package(name=name, version=version, size=size, sha512=sha512) as archive:
        members = names if names is not None else [
            entry for entry in archive.namelist() if entry.startswith(prefix) and not entry.endswith("/")
        ]
        archive.extractall(workspace, members)


def build(source):
    with tempfile.TemporaryDirectory(prefix="superpwsh-owner-") as temporary:
        workspace = Path(temporary)
        compiler = "tasks/net472/"
        reference_dir = "build/.NETFramework/v4.8/"
        unpack(ROSLYN, workspace, prefix=compiler)
        unpack(NET48, workspace, names=[reference_dir + name for name in REFERENCES])

        # Normalize Git's LF/CRLF checkout variants and compile from a fixed relative path.
        (workspace / "JobOwner.cs").write_bytes(source.read_text(encoding="utf-8-sig").encode("utf-8"))
        (workspace / "TargetFramework.cs").write_bytes(
            b'[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8", '
            b'FrameworkDisplayName = ".NET Framework 4.8")]\n'
        )
        subprocess.run([
            str(workspace / compiler / "csc.exe"),
            "/nologo", "/noconfig", "/nostdlib+", "/target:exe", "/platform:anycpu",
            "/main:SuperPwshJobOwner", "/optimize+", "/debug-", "/deterministic+",
            "/langversion:7.3", "/utf8output", "/codepage:65001", f"/pathmap:{workspace}=/_/",
            "/out:JobOwner.exe", *[f"/reference:{reference_dir}{name}" for name in REFERENCES],
            "JobOwner.cs", "TargetFramework.cs",
        ], cwd=workspace, check=True, timeout=60)
        return (workspace / "JobOwner.exe").read_bytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="recompile and compare the shipped EXE without changing it")
    args = parser.parse_args()
    if sys.platform != "win32":
        parser.error("Building JobOwner.exe requires Windows with .NET Framework 4.8.")
    generated = build(SOURCE)
    checksum = hashlib.sha256(generated).hexdigest()
    if args.check:
        current = OUTPUT.read_bytes() if OUTPUT.is_file() else b""
        if generated != current:
            actual = hashlib.sha256(current).hexdigest() if current else "missing"
            parser.exit(
                1, f"JobOwner.exe differs from source build (expected {checksum}, found {actual}). Rebuild without --check.\n",
            )
        print(f"Verified {OUTPUT.name} SHA-256 {checksum}")
    else:
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".owner-build-", dir=OUTPUT.parent) as directory:
            staging = Path(directory) / OUTPUT.name
            staging.write_bytes(generated)
            staging.replace(OUTPUT)
        print(f"Built {OUTPUT.name} SHA-256 {checksum}")


if __name__ == "__main__":
    main()
