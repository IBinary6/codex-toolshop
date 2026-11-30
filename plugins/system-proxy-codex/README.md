# System Proxy for Codex

Use an existing local system proxy with Codex to reduce repeated `Reconnecting... 1/5` through `5/5` messages in proxy environments.

## Installation

Extract the complete offline bundle to a local directory. From its root, run `python install-marketplace.py system-proxy-codex` to register the local marketplace and install the plugin. With the local marketplace already registered, the native install command is `codex plugin add system-proxy-codex@codex-toolshop`.

The first plugin load only enables `features.respect_system_proxy` in `$CODEX_HOME/config.toml`; it does not rewrite `.env` automatically. Fully quit and reopen Codex afterward.

## Configure `.env` and `config.toml`

The combined installer installs System Proxy from the local marketplace and applies the proxy settings. Run it from the extracted bundle's root with Python 3.11 or later. Existing installations can use Python 3.10 or later with `--skip-plugin-install` to configure Codex or with `--dry-run` to inspect the proposed settings.

```text
# macOS / Linux
python3 scripts/install_system_proxy_codex.py --dry-run
python3 scripts/install_system_proxy_codex.py
python3 scripts/install_system_proxy_codex.py --port 7890

# Windows
python scripts/install_system_proxy_codex.py --dry-run
python scripts/install_system_proxy_codex.py
python scripts/install_system_proxy_codex.py --port 7890
```

The plugin hooks find versioned Python names such as `python3.12`, Homebrew and python.org locations, and uv-managed interpreters. Set `SYSTEM_PROXY_PYTHON` to choose one explicitly.

After installing the plugin, you can also ask Codex:

```text
Use system-proxy-setup to configure the Codex proxy.
Use system-proxy-setup to set the Codex proxy port to 7890.
```

Without arguments, setup detects the Windows, macOS, or Linux static proxy, falling back to `http://127.0.0.1:7897` if none is found. It writes configuration only if the port is reachable. Windows `ProxyOverride` and macOS `ExceptionsList` are merged into `NO_PROXY`; Windows wildcard rules that cannot be safely represented are ignored.

The script manages only `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`, preserving other `.env` content and creating a backup before changes. Existing `wss_proxy` is retained, although current Codex does not read this nonstandard variable.

## Limitations

- Does not install or control proxy applications such as Clash or Clash Verge Rev.
- The initial implementation does not evaluate PAC/WPAD or automatically configure SOCKS-only proxies.
- Changes to `.env` or `config.toml` require a full Codex restart.
