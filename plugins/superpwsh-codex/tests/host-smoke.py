"""Test native Marketplace install, tool approval, Stop, and archive on Windows."""
import argparse
import ctypes
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time


PLUGIN_ID = "superpwsh-codex@codex-toolshop"
COMMAND = "cat fixture.txt"
MARKER = "superpwsh-host-smoke-ok"


class ProcessEntry(ctypes.Structure):
    _fields_ = [
        ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
        ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
        ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
        ("name", wintypes.WCHAR * 260),
    ]


def process_snapshot():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    first, advance = kernel.Process32FirstW, kernel.Process32NextW
    for function in (first, advance):
        function.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        function.restype = wintypes.BOOL
    handle = kernel.CreateToolhelp32Snapshot(2, 0)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        entries = {}
        found = first(handle, ctypes.byref(entry))
        while found:
            entries[entry.pid] = (entry.parent, entry.name.lower())
            found = advance(handle, ctypes.byref(entry))
        return entries
    finally:
        kernel.CloseHandle(handle)


class Frontends:
    def __init__(self, pid):
        self.pid = pid
        self.baseline = self.live()
        self.peak = 0
        self.seen = set()

    def live(self):
        return {pid for pid, (parent, name) in process_snapshot().items()
                if parent == self.pid and name == "node.exe"}

    def sample(self):
        live = self.live() - self.baseline
        self.seen.update(live)
        self.peak = max(self.peak, len(live))
        return live

    def wait_empty(self):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            if not self.sample():
                return
            time.sleep(0.05)
        raise AssertionError(f"Frontends retained after archive: {self.sample()}")


class FixtureModel(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tools = body.get("tools", [])
        call_id = f"call_fixture_{self.server.cycle}"
        completed = any(item.get("type") == "function_call_output" and item.get("call_id") == call_id
                        for item in body["input"])
        if completed:
            item = {
                "id": "msg_" + call_id, "type": "message", "role": "assistant",
                "status": "completed", "content": [{"type": "output_text", "text": "Done.", "annotations": []}],
            }
        else:
            namespace = next((tool for tool in tools if tool.get("name") == "mcp__superpwsh"), None)
            if not namespace or {tool["name"] for tool in namespace["tools"]} != {"run", "run_batch", "session"}:
                self.server.fixture_error = "Marketplace did not advertise all three SuperPwsh tools"
                self.send_error(400, self.server.fixture_error)
                return
            item = {
                "id": "fc_" + call_id, "type": "function_call", "call_id": call_id, "status": "completed",
                "namespace": namespace["name"], "name": "run",
                "arguments": json.dumps({"cmd": COMMAND, "cwd": str(self.server.cwd)}),
            }
        response = {
            "id": f"resp_{self.server.cycle}", "object": "response", "created_at": 0,
            "model": "gpt-5.4", "status": "completed", "output": [item],
        }
        events = [
            {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
            {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress"}},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": response},
        ]
        wire = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(wire)))
        self.end_headers()
        self.wfile.write(wire)


class Client:
    def __init__(self, app, cwd):
        self.app = app
        self.cwd = cwd
        self.events = queue.Queue()
        self.next_id = 0
        self.results = []
        self.stops = set()
        self.approvals = 0
        self.frontends = Frontends(app.pid)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.app.stdout:
            self.events.put(json.loads(line))
        self.events.put(None)

    def send(self, message):
        print(json.dumps(message), file=self.app.stdin, flush=True)

    def wait(self, predicate):
        deadline = time.monotonic() + 210
        while time.monotonic() < deadline:
            try:
                msg = self.events.get(timeout=0.1)
            except queue.Empty:
                self.frontends.sample()
                continue
            if msg is None:
                raise AssertionError("Codex app-server exited unexpectedly")
            method = msg.get("method")
            params = msg.get("params", {})
            if method and "id" in msg:
                meta = params.get("_meta", {})
                expected = {"cmd": COMMAND, "cwd": str(self.cwd)}
                assert method == "mcpServer/elicitation/request" and params["serverName"] == "superpwsh", msg
                assert meta["tool_name"] == "run" and meta["tool_params"] == expected, msg
                self.approvals += 1
                self.send({"id": msg["id"], "result": {"action": "accept", "content": {}}})
            if method == "item/completed" and params["item"].get("server") == "superpwsh":
                self.results.append(params["item"])
            if method == "hook/completed":
                hook = params["run"]
                if hook["eventName"] == "stop" and hook["status"] == "completed":
                    self.stops.add(params["turnId"])
            if predicate(msg):
                return msg
        raise TimeoutError("Timed out waiting for app-server")

    def request(self, method, params):
        self.next_id += 1
        key = self.next_id
        self.send({"id": key, "method": method, "params": params})
        response = self.wait(lambda msg: msg.get("id") == key and "method" not in msg)
        assert "error" not in response, (method, response)
        return response["result"]


def trust_fixture_hooks(client, home):
    params = {"cwds": [str(client.cwd)]}

    def installed_hooks():
        return [hook for entry in client.request("hooks/list", params)["data"]
                for hook in entry["hooks"] if hook.get("pluginId") == PLUGIN_ID]

    hooks = installed_hooks()
    assert {"userPromptSubmit", "stop"} <= {hook["eventName"] for hook in hooks}, hooks
    assert all(Path(hook["sourcePath"]).is_relative_to(home) for hook in hooks), hooks
    state = {hook["key"]: {"trusted_hash": hook["currentHash"]} for hook in hooks}
    client.request("config/value/write", {"keyPath": "hooks.state", "value": state, "mergeStrategy": "upsert"})
    assert all(hook["trustStatus"] == "trusted" for hook in installed_hooks())


def isolated_environment(root, home):
    excluded = ("CODEX_", "OPENAI_", "CHATGPT_", "SUPERPWSH_", "FASTSH_")
    replaced = {"LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME", "TEMP", "TMP", "NODE_OPTIONS"}
    env = {key: value for key, value in os.environ.items()
           if key.upper() not in replaced and not key.upper().startswith(excluded)}
    env["CODEX_HOME"] = str(home)
    for key in ("LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP"):
        folder = root / key.lower()
        folder.mkdir()
        folder = folder.resolve(strict=True)
        assert folder.parent == root, folder
        env[key] = str(folder)
    env["HOME"] = env["USERPROFILE"]
    env["TMP"] = env["TEMP"]
    return env


def install(exe, cwd, env, root):
    plugin = Path(__file__).resolve().parents[1]
    source = plugin.parents[1] / ".agents" / "plugins" / "marketplace.json"
    market = root / "marketplace"
    manifest = market / ".agents" / "plugins" / "marketplace.json"
    manifest.parent.mkdir(parents=True)
    entries = json.loads(source.read_text(encoding="utf-8"))
    entries["plugins"] = [entry for entry in entries["plugins"] if entry["name"] == plugin.name]
    assert len(entries["plugins"]) == 1
    manifest.write_text(json.dumps(entries), encoding="utf-8")
    shutil.copytree(plugin, market / "plugins" / plugin.name,
                    ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
    for args in (["marketplace", "add", str(market)], ["add", PLUGIN_ID]):
        subprocess.run([exe, "plugin", *args], cwd=cwd, env=env, timeout=30, check=True)


def check_threads(exe, count, root):
    cwd, home = root / "project", root / "codex"
    cwd.mkdir()
    home.mkdir()
    (cwd / "fixture.txt").write_text(MARKER + "\n", encoding="utf-8")
    env = isolated_environment(root, home)
    subprocess.run([exe, "--version"], cwd=cwd, env=env, check=True, timeout=10)
    config = home / "config.toml"
    with ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as model:
        model.cwd = cwd
        model.fixture_error = None
        threading.Thread(target=model.serve_forever, daemon=True).start()
        config.write_text(f'''model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "on-request"
sandbox_mode = "read-only"
[analytics]
enabled = false
[features]
incremental_tools = false
incremental_tools_legacy = false
incremental_tools_legacy_gcp = false
tool_suggest = false
[model_providers.fixture]
name = "Local test fixture"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects.{json.dumps(str(cwd))}]
trust_level = "trusted"
''', encoding="utf-8")
        install(exe, cwd, env, root)
        try:
            run_threads(exe, count, cwd, home, env, model)
        except Exception:
            if model.fixture_error:
                print(model.fixture_error, flush=True)
            raise
        finally:
            model.shutdown()


def run_threads(exe, count, cwd, home, env, model):
    with subprocess.Popen([exe, "app-server"], cwd=cwd, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True, encoding="utf-8") as app:
        try:
            client = Client(app, cwd)
            client.request("initialize", {"clientInfo": {"name": "superpwsh-host-smoke", "version": "1.0"},
                                          "capabilities": {"experimentalApi": True}})
            client.send({"method": "initialized"})
            trust_fixture_hooks(client, home)
            fastsh = Path(env["LOCALAPPDATA"]) / "fastsh"
            runtime = fastsh / "runtime"
            for cycle in range(1, count + 1):
                model.cycle = cycle
                thread = client.request("thread/start", {"cwd": str(cwd)})["thread"]["id"]
                if cycle == 1:
                    assert not fastsh.exists(), "Starting a chat installed Fastsh before using it"
                turn = client.request("turn/start", {"threadId": thread, "input": [
                    {"type": "text", "text": "Run the SuperPwsh test fixture once.", "text_elements": []}
                ]})["turn"]["id"]
                event = client.wait(lambda msg: msg.get("method") == "turn/completed"
                                    and msg["params"]["turn"]["id"] == turn)
                assert event["params"]["turn"]["status"] == "completed", event
                assert len(client.results) == cycle
                item = client.results[-1]
                assert item["status"] == "completed", item
                assert any(MARKER in content.get("text", "") for content in item["result"]["content"]), item
                assert not item["result"].get("isError"), item
                assert turn in client.stops, "Expected a completed native Stop hook"
                assert len(client.frontends.sample()) == 1, "Expected the current chat's frontend"
                client.request("thread/archive", {"threadId": thread})
                client.frontends.wait_empty()
                assert not client.request("thread/loaded/list", {})["data"]
                print(f"Chat {cycle}/{count}: tool completed and frontend released", flush=True)
            images = [image for image in runtime.glob("*/*/fastsh.exe") if image.is_file()
                      and image.parent.parent.name in {"x86_64", "arm64"}
                      and re.fullmatch(r"\d+\.\d+\.\d+", image.parent.name)]
            assert images, f"Expected an official versioned Fastsh executable under {runtime}"
            assert client.approvals == count
            assert len(client.frontends.seen) == count and app.poll() is None
            print(f"Baseline {len(client.frontends.baseline)}, peak {client.frontends.peak}, "
                  f"remaining {len(client.frontends.sample())} with app-server running")
        finally:
            app.stdin.close()
            try:
                app.wait(timeout=10)
            except subprocess.TimeoutExpired:
                app.terminate()
                app.wait(timeout=5)


def main():
    if os.name != "nt":
        raise SystemExit("This smoke test requires Windows.")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=20)
    args = parser.parse_args()
    if args.count < 1:
        parser.error("--count must be positive")
    exe = os.environ.get("CODEX_BIN") or shutil.which("codex")
    if not exe:
        parser.error("Set CODEX_BIN to the Codex CLI executable.")
    exe = str(Path(exe).resolve(strict=True))
    base = Path(tempfile.gettempdir()).resolve()
    prefix = "superpwsh-host-smoke-"
    scratch = Path(tempfile.mkdtemp(prefix=prefix, dir=base)).resolve()
    assert scratch.parent == base and scratch.name.startswith(prefix), scratch
    try:
        check_threads(exe, args.count, scratch)
    finally:
        # Codex's default marketplace snapshot can contain paths beyond MAX_PATH.
        path = str(scratch)
        if path.startswith("\\\\"):
            path = "UNC\\" + path[2:]
        shutil.rmtree("\\\\?\\" + path)


if __name__ == "__main__":
    main()
