'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const readline = require('node:readline');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { recordLifecycle } = require('../scripts/ownership.cjs');

const exec = promisify(execFile);
const BASELINE = '1.4.2';
const ARM64 = process.arch === 'arm64' ||
  [process.env.PROCESSOR_ARCHITECTURE, process.env.PROCESSOR_ARCHITEW6432].includes('ARM64');
const ARCH = ARM64 ? 'arm64' : 'x86_64';
const BASELINE_SHA256 = ARM64
  ? '8b626440884db46912d0c2c20a44cfbf59ecedab17053b35515379a0141b4d92'
  : 'a4435c43490ac7dd9c8f8644166f06325aeccb93dbf196e2f2a34d83a495b134';
const PLUGIN = path.resolve(__dirname, '..');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

function makeDirectory(parent, name) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory);
  const resolved = fs.realpathSync.native(directory);
  assert.equal(path.dirname(resolved), parent);
  return resolved;
}

function isolatedEnvironment(scratch) {
  const localAppData = makeDirectory(scratch, 'LocalAppData');
  const appData = makeDirectory(scratch, 'AppData');
  const userProfile = makeDirectory(scratch, 'UserProfile');
  const temporary = makeDirectory(scratch, 'Temp');
  const isolated = { LOCALAPPDATA: localAppData, APPDATA: appData, USERPROFILE: userProfile,
    HOME: userProfile, TEMP: temporary, TMP: temporary };
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !Object.hasOwn(isolated, key.toUpperCase()) && !/^(?:SUPERPWSH_|FASTSH_|NODE_OPTIONS$)/i.test(key)));
  return { ...inherited, ...isolated };
}

function ok(result) {
  const value = result.content.map(x => x.text).join('\n');
  assert.ok(!result.isError, value);
  return value;
}

function stdioClient(home, root, env, label) {
  const child = spawn(process.execPath, [path.join(PLUGIN, 'scripts', 'server.cjs')], {
    cwd: PLUGIN, env: { ...env, SUPERPWSH_HOME: home }, stdio: 'pipe', windowsHide: true
  });
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics = (diagnostics + data.toString()).slice(-2048); });
  const closed = new Promise(resolve => child.once('close', resolve));
  const requests = new Map();
  let failure;
  function fail(error) {
    failure ||= error;
    for (const req of requests.values()) req.reject(failure);
    requests.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.once('close', code => fail(new Error(`Frontend exited ${code}: ${diagnostics}`)));
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch (error) { fail(error); return; }
    const req = requests.get(msg.id);
    if (!req) return;
    requests.delete(msg.id);
    if (msg.error) req.reject(new Error(msg.error.message));
    else req.resolve(msg.result);
  });
  let id = 0;
  function rpc(method, params) {
    if (failure) return Promise.reject(failure);
    const key = ++id;
    return new Promise((resolve, reject) => {
      requests.set(key, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
    });
  }
  const owner = { thread_id: `smoke-${process.pid}-${label}`, turn_id: 'first' };
  const call = (name, args) => rpc('tools/call', { name, arguments: args, _meta: {
    'x-codex-turn-metadata': JSON.stringify(owner)
  } });
  const event = (name, turn = owner.turn_id) => recordLifecycle(home, {
    hook_event_name: name, session_id: owner.thread_id, turn_id: turn, cwd: root
  });
  return {
    pid: child.pid, owner, rpc, call, event,
    async initialize(initialEntries = []) {
      await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'smoke', version: '1' }, capabilities: {} });
      assert.deepEqual((await rpc('tools/list', {})).tools.map(x => x.name).sort(), ['run', 'run_batch', 'session']);
      assert.deepEqual(fs.readdirSync(home), initialEntries);
    },
    async close() {
      child.stdin.end();
      assert.equal(await closed, 0, diagnostics);
    },
    async stop() {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await closed;
    }
  };
}

async function runningFastsh(env, ...clients) {
  const filters = clients.map(({ pid }) => {
    assert.ok(Number.isSafeInteger(pid) && pid > 0, `Invalid frontend PID ${pid}`);
    return `ParentProcessId = ${pid}`;
  });
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $owners = Get-CimInstance Win32_Process -Filter "Name = 'JobOwner.exe' AND (${filters.join(' OR ')})"
    $paths = foreach ($owner in $owners) {
      Get-CimInstance Win32_Process -Filter "Name = 'fastsh.exe' AND ParentProcessId = $($owner.ProcessId)" |
        ForEach-Object { @{ FrontendPid = $owner.ParentProcessId; ExecutablePath = $_.ExecutablePath } }
    }
    ConvertTo-Json -InputObject @($paths) -Compress
  `], { env, windowsHide: true, timeout: 20_000 });
  const entries = JSON.parse(stdout);
  assert.equal(entries.length, clients.length, stdout);
  return clients.map(({ pid }) => {
    const children = entries.filter(entry => entry.FrontendPid === pid);
    assert.equal(children.length, 1, stdout);
    const { ExecutablePath } = children[0];
    assert.ok(ExecutablePath && path.isAbsolute(ExecutablePath), stdout);
    return fs.realpathSync.native(ExecutablePath);
  });
}

async function baselineArtifact(executable, scratch, env) {
  let baseline = executable;
  if (path.basename(path.dirname(executable)) !== BASELINE) {
    baseline = path.join(scratch, 'baseline.exe');
    const url = `https://github.com/QwinkleTee/fastsh/releases/download/v${BASELINE}/fastsh-windows-${ARCH}.exe`;
    const curl = path.join(process.env.SystemRoot, 'System32', 'curl.exe');
    await exec(curl, ['--disable', '--fail', '--location', '--max-time', '60', '--silent', '--show-error',
      '--proto', '=https', '--proto-redir', '=https', '--output', baseline, url], { env, windowsHide: true });
  }
  assert.equal(createHash('sha256').update(fs.readFileSync(baseline)).digest('hex'), BASELINE_SHA256);
  return baseline;
}

async function offlineEnvironment(t, env) {
  const proxy = http.createServer((_, response) => response.writeHead(502).end());
  proxy.on('connect', (_, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'));
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const address = `http://127.0.0.1:${proxy.address().port}`;
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:https?|all|no)_proxy$/i.test(key)));
  return { ...inherited, HTTP_PROXY: address, HTTPS_PROXY: address, ALL_PROXY: address, NO_PROXY: '' };
}

test('official Fastsh through independent Windows stdio clients', {
  skip: process.platform !== 'win32', timeout: 300_000
}, async t => {
  const temporary = fs.realpathSync.native(os.tmpdir());
  const prefix = 'superpwsh-smoke-';
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, prefix)));
  assert.equal(path.dirname(scratch), temporary);
  assert.ok(path.basename(scratch).startsWith(prefix));
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.stop()));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const root = makeDirectory(scratch, 'target with spaces');
  const cold = makeDirectory(scratch, 'cold');
  const env = isolatedEnvironment(cold);
  fs.writeFileSync(path.join(root, 'target.txt'), 'verified-fixture\n');
  fs.writeFileSync(path.join(root, 'env.cjs'), 'console.log(process.env.LOCALAPPDATA);\n');
  const launch = (home, environment, label) => {
    const client = stdioClient(home, root, environment, label);
    clients.push(client);
    return client;
  };
  let executable;
  await t.test('cold discovery, shared executable, commands, idle cleanup and turn fencing', async () => {
    const home = path.join(cold, 'superpwsh-a');
    const otherHome = path.join(cold, 'superpwsh-b');
    const first = launch(home, env, 'cold-a');
    const second = launch(otherHome, env, 'cold-b');
    await Promise.all([first.initialize(), second.initialize()]);
    const runtime = path.join(env.LOCALAPPDATA, 'fastsh', 'runtime', ARCH);
    assert.ok(!fs.existsSync(path.dirname(path.dirname(runtime))), 'Discovery created shared runtime storage');
    first.event('UserPromptSubmit');
    second.event('UserPromptSubmit');
    const [single, batch, other] = await Promise.all([
      first.call('run', { cmd: 'cat target.txt', cwd: root }),
      first.call('run_batch', { cmds: ['cat target.txt', 'echo second-marker'], cwd: root }),
      second.call('run', { cmd: `"${process.execPath.replaceAll('\\', '/')}" env.cjs`, cwd: root })
    ]);
    assert.match(ok(single), /verified-fixture/);
    assert.match(ok(batch), /second-marker/);
    const inherited = ok(other).split(/\r?\n/, 1)[0];
    assert.equal(inherited, env.LOCALAPPDATA, 'Fastsh command inherited a different LOCALAPPDATA');
    const [firstImage, secondImage] = await runningFastsh(env, first, second);
    const versionDirectory = path.dirname(firstImage);
    assert.equal(path.dirname(versionDirectory), fs.realpathSync.native(runtime));
    assert.match(path.basename(versionDirectory), /^\d+\.\d+\.\d+$/);
    assert.equal(path.basename(firstImage), 'fastsh.exe');
    assert.equal(firstImage, secondImage, 'The two SuperPwsh homes launched different Fastsh images');
    executable = firstImage;
    for (const lifecycleHome of [home, otherHome]) {
      assert.ok(fs.statSync(path.join(lifecycleHome, 'lifecycle')).isDirectory());
      assert.ok(!fs.existsSync(path.join(lifecycleHome, 'fastsh-runtime')));
    }
    await second.close();
    const start = ok(await first.call('session', { action: 'start', cmd: 'cmd.exe /d /q', cwd: root }));
    const match = /session ([a-f0-9-]+\.s\d+) started \(pid (\d+)\)/.exec(start);
    assert.ok(match, start);
    const [, handle, pid] = match;
    assert.ok(alive(Number(pid)));
    assert.ok((await first.call('session', { action: 'start', cmd: 'cmd.exe /d /q' })).isError);
    // Discovery traffic must not prolong the command's lifetime.
    const ping = setInterval(() => { first.rpc('ping', {}).catch(() => {}); }, 2000);
    try {
      const deadline = Date.now() + 68_000;
      while (alive(Number(pid)) && Date.now() < deadline) await sleep(250);
      assert.equal(alive(Number(pid)), false, 'idle child still alive');
    } finally { clearInterval(ping); }
    assert.ok((await first.call('session', { action: 'read', id: handle })).isError);
    first.owner.turn_id = 'second';
    first.event('UserPromptSubmit');
    first.event('Stop', 'first');
    assert.match(ok(await first.call('run', { cmd: 'echo still-running', cwd: root })), /still-running/);
    first.event('Stop');
    assert.ok((await first.call('run', { cmd: 'echo stale', cwd: root })).isError);
    await first.close();
  });
  if (!executable) return;

  const baseline = await baselineArtifact(executable, scratch, env);
  await t.test('reuse the official flat installation and migrate a verified private runtime offline', async subtest => {
    const flat = makeDirectory(scratch, 'flat');
    const flatEnv = await offlineEnvironment(subtest, isolatedEnvironment(flat));
    const flatImage = path.join(makeDirectory(flatEnv.LOCALAPPDATA, 'fastsh'), 'fastsh.exe');
    fs.copyFileSync(baseline, flatImage);
    const flatClient = launch(path.join(flat, 'superpwsh'), flatEnv, 'flat');
    await flatClient.initialize();
    flatClient.event('UserPromptSubmit');
    assert.match(ok(await flatClient.call('run', { cmd: 'cat target.txt', cwd: root })), /verified-fixture/);
    assert.deepEqual(await runningFastsh(flatEnv, flatClient), [fs.realpathSync.native(flatImage)]);
    await flatClient.close();

    const legacy = makeDirectory(scratch, 'private');
    const legacyEnv = await offlineEnvironment(subtest, isolatedEnvironment(legacy));
    const legacyHome = makeDirectory(legacy, 'superpwsh');
    const oldArch = ARM64 ? 'arm64' : 'x64';
    const oldRuntime = path.join(legacyHome, 'fastsh-runtime', oldArch);
    fs.mkdirSync(oldRuntime, { recursive: true });
    const version = `v${BASELINE}`;
    const oldImage = path.join(oldRuntime, `fastsh-${version}-${BASELINE_SHA256}.exe`);
    fs.copyFileSync(baseline, oldImage);
    const checkedAt = Date.now() - 6 * 60 * 60 * 1000;
    fs.writeFileSync(path.join(oldRuntime, 'state.json'), JSON.stringify({
      active: { version, sha256: BASELINE_SHA256, size: fs.statSync(oldImage).size }, checkedAt
    }));
    // A process launched by the old plugin can still be mapped during migration.
    const stillInUse = spawn(oldImage, ['mcp', '--root', root], { cwd: root, env: legacyEnv, stdio: 'pipe', windowsHide: true });
    const oldClosed = once(stillInUse, 'close');
    subtest.after(async () => { stillInUse.stdin.end(); await oldClosed; });
    const legacyClient = launch(legacyHome, legacyEnv, 'private');
    await legacyClient.initialize(['fastsh-runtime']);
    legacyClient.event('UserPromptSubmit');
    assert.match(ok(await legacyClient.call('run', { cmd: 'cat target.txt', cwd: root })), /verified-fixture/);
    const runtime = path.join(legacyEnv.LOCALAPPDATA, 'fastsh', 'runtime', ARCH);
    const migrated = path.join(runtime, BASELINE, 'fastsh.exe');
    assert.deepEqual(await runningFastsh(legacyEnv, legacyClient), [fs.realpathSync.native(migrated)]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'active.json'), 'utf8')).version, BASELINE);
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'check.json'), 'utf8')).at, checkedAt);
    assert.equal(stillInUse.exitCode, null);
    assert.ok(fs.existsSync(oldImage), 'A legacy executable in use must be preserved');
    await legacyClient.close();
  });
});
