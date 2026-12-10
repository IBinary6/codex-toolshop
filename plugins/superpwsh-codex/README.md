# SuperPwsh

On Windows x64 or ARM64, open **Plugins → Add marketplace** in Codex Desktop and enter the [Codex Toolshop repository URL](https://github.com/IBinary6/codex-toolshop). If Toolshop is already installed, click **Upgrade** on its marketplace entry. Install **SuperPwsh** and open a new chat. The CLI equivalent for a registered marketplace is `codex plugin add superpwsh-codex@codex-toolshop`.

The plugin uses Node.js 22 or newer and .NET Framework 4.8 on Windows. It ships a small process supervisor built from the included C# source. CI rebuilds and compares that executable. If Codex requests hook trust, review the plugin's seven lifecycle hooks in `/hooks`. Trust enables immediate cleanup at turn end. Idle retirement and host-disconnect cleanup also work in chats with untrusted hooks.

The first tool call looks for a verified Fastsh installation and downloads the official [Fastsh Windows release](https://github.com/QwinkleTee/fastsh/releases) when needed. Discovery works locally. On use, SuperPwsh checks for a stable upstream release when 24 hours have elapsed since the last check. SuperPwsh verifies the executable and exercises the published MCP contract before selecting it. Running commands finish on their selected version. To update the Toolshop integration itself, use the marketplace's **Upgrade** button.

## Commands and ownership

- `run` handles one Fastsh command. Give the tool the absolute target working directory, especially when a chat is open in another project.
- `run_batch` runs related commands in a common project. Per-job working directories must resolve inside the batch root.
- `session` starts a short-lived interactive process. Use the complete ID returned by `start` for `read`, `write` and `kill`. Each chat owns one backend and one interactive session at a time. Four backends may run concurrently per Windows user, including temporary runtime validation. Finish an active session before switching its working directory.
- The last completed command starts a 60-second idle timer. Discovery and health checks leave the timer alone. A matching stop or interrupt retires the backend. Windows Job Objects contain its descendants if the owner exits unexpectedly. After retirement, starting a session creates a new ID.
- Codex controls how long it keeps each stdio frontend after a chat is inactive. A connected frontend can serve tool discovery while its Fastsh backend is stopped.

## Using it with other plugins

Use tgrep for indexed repository searches when available. Use SuperPwsh to inspect known files, extract fields or batch short reads. Carry paths, lines and symbol names into CodeMap for call relationships or into Serena for precise definitions and references. CodeMap and Serena take the actual target project. Agent Dispatch controls agent selection. Each plugin works independently.

Use the native Codex shell for PowerShell semantics and operations that depend on host shell approvals or sandbox controls. Fastsh applies the working-directory root to its own file operations. External Windows programs run with the current user's permissions.

## Runtime data

SuperPwsh shares verified Fastsh executables and update status across its installations for the current Windows user. Managed executables live at `%LOCALAPPDATA%\fastsh\runtime\<arch>\<version>\fastsh.exe`, where `<arch>` is `x86_64` or `arm64` and `<version>` is a bare release version such as `1.4.2`. SuperPwsh can reuse a verified official executable at `%LOCALAPPDATA%\fastsh\fastsh.exe` and migrate a verified runtime from an older SuperPwsh installation into the shared directory. Runtime checks contact public Fastsh release endpoints over HTTPS. A healthy installed version remains usable offline.

SuperPwsh keeps lifecycle state and its Windows process supervisor under `%LOCALAPPDATA%\superpwsh-codex`. Set `SUPERPWSH_HOME` to an absolute directory to override that location. To isolate the shared Fastsh runtime during a test, launch the test with `LOCALAPPDATA` set to a temporary directory as well.
