#!/usr/bin/env python3
"""Run the System Proxy installer bundled with the local marketplace."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path


FILES = ("setup_proxy.py", "session_start.py", "install_system_proxy_codex.py")


def main() -> int:
    """Run the bundled installer with the current Python."""

    if sys.version_info < (3, 10):
        print("Error: Python 3.10 or later is required", file=sys.stderr)
        return 2
    bundle_root = Path(__file__).resolve().parent.parent
    local_scripts = bundle_root / "plugins" / "system-proxy-codex" / "scripts"
    if not all((local_scripts / name).is_file() for name in FILES):
        print(
            "Error: bundled System Proxy files are missing. Extract the complete offline bundle "
            "and run `python scripts/install_system_proxy_codex.py` from its root.",
            file=sys.stderr,
        )
        return 2
    try:
        return subprocess.run(
            [sys.executable, str(local_scripts / "install_system_proxy_codex.py"), *sys.argv[1:]]
        ).returncode
    except OSError as error:
        print(f"Error: cannot run the bundled System Proxy installer: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
