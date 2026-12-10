'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createRuntimeManager, validateCandidate } = require('../scripts/runtime.cjs');
const catalog = require('../scripts/catalog.json');
const { root, latestUrl, x64, arm64, day, sha256, workspace, upstream } = require('./release-fixture.cjs');

const archDirectory = (localAppData, arch = 'x86_64') => path.join(localAppData, 'fastsh', 'runtime', arch);
const runtimePath = (directory, version) => path.join(directory, version, 'fastsh.exe');
const state = async (directory, file) => JSON.parse(await files.readFile(path.join(directory, file), 'utf8'));

test('rejects a platform without a supported Windows executable', async () => {
  const manager = createRuntimeManager({ platform: 'linux', arch: 'x64' });
  await assert.rejects(manager.ensureRuntime(os.tmpdir()), /requires Windows x64 or ARM64/);
});

for (const [arch, folder, name] of [['x64', 'x86_64', x64], ['arm64', 'arm64', arm64]]) {
  test(`first use checks the ${arch} official asset before publishing it`, async (t) => {
    const home = await workspace(t);
    const localAppData = path.join(home, 'local');
    const directory = archDirectory(localAppData, folder);
    const release = upstream('v1.10.0', name);
    const calls = [];
    const validations = [];
    const now = Date.now();
    const manager = createRuntimeManager({
      platform: 'win32', arch, localAppData, now: () => now,
      request: async (url) => {
        calls.push(url);
        return release.responses.get(url)();
      },
      validate: async (candidate, fixture, userHome, _deadline, version) => {
        assert.deepEqual(await files.readFile(candidate), release.bytes);
        assert.equal(userHome, home);
        assert.equal((await files.readdir(fixture)).length, 0);
        validations.push(version);
      },
    });
    const chosen = await manager.ensureRuntime(home);
    assert.equal(chosen, await files.realpath(runtimePath(directory, '1.10.0')));
    assert.equal(await manager.ensureRuntime(home), chosen);
    const aliasRoot = await workspace(t);
    const alias = path.join(aliasRoot, 'runtime-home');
    await files.symlink(home, alias, 'junction');
    assert.equal(await manager.ensureRuntime(alias), chosen);
    assert.deepEqual(validations, ['v1.10.0']);
    assert.deepEqual(calls, [latestUrl, release.url('SHA256SUMS.txt'), release.url(name)]);
    assert.equal((await state(directory, 'active.json')).version, '1.10.0');
    assert.equal((await state(directory, 'check.json')).at, now);
  });
}

test('rejects inexact GitHub URLs and consults only the pinned release on fallback', async (t) => {
  const home = await workspace(t);
  const release = upstream('v2.0.0');
  release.metadata.assets[0].browser_download_url = 'https://github.com/another/repo/releases/download/v2.0.0/fake.exe';
  const calls = [];
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData: path.join(home, 'local'),
    request: async (url) => {
      calls.push(url);
      return release.responses.has(url) ? release.responses.get(url)() : Buffer.from('invalid pinned payload');
    },
    validate: () => assert.fail('unverified bytes must never be spawned'),
  });
  await assert.rejects(manager.ensureRuntime(home), /did not match its published SHA-256 and size.*official/);
  assert.deepEqual(calls, [latestUrl, `${root}/v1.4.2/${x64}`]);
});

test('rejects an executable with a mismatched PE machine despite an official digest', async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const wrongMachine = upstream('v1.5.0', x64, 0xaa64);
  const pinned = upstream('v1.4.2');
  const validated = [];
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData, baselineAsset: pinned.pin,
    request: async (url) => (wrongMachine.responses.get(url) || pinned.responses.get(url))(),
    validate: async (exe, _fixture, _home, _deadline, version) => validated.push([version, await files.readFile(exe)]),
  });
  const directory = archDirectory(localAppData);
  assert.equal(await manager.ensureRuntime(home), await files.realpath(runtimePath(directory, '1.4.2')));
  assert.deepEqual(validated, [['v1.4.2', pinned.bytes]]);
  assert.equal((await state(directory, 'active.json')).version, '1.4.2');
});

test('a foreign release manifest cannot authenticate a modified shared executable', async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const directory = archDirectory(localAppData);
  const official = upstream('v1.6.0');
  const pinned = upstream('v1.4.2');
  const altered = Buffer.from(official.bytes);
  altered[0x150] = 1;
  const foreignPath = runtimePath(directory, '1.6.0');
  const pinnedPath = runtimePath(directory, '1.4.2');
  await files.mkdir(path.dirname(foreignPath), { recursive: true });
  await files.mkdir(path.dirname(pinnedPath), { recursive: true });
  await files.writeFile(foreignPath, altered);
  await files.writeFile(path.join(path.dirname(foreignPath), 'SHA256SUMS.txt'), `${sha256(altered)}  ${x64}\n`);
  await files.writeFile(pinnedPath, pinned.bytes);
  await files.writeFile(path.join(directory, 'active.json'), JSON.stringify({ version: '1.6.0' }));
  await files.writeFile(path.join(directory, 'check.json'), JSON.stringify({ at: Date.now() }));
  const requests = [];
  const validated = [];
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData, baselineAsset: pinned.pin,
    request: async (url) => {
      requests.push(url);
      return official.responses.get(url)();
    },
    validate: async (exe) => validated.push(await files.readFile(exe)),
  });
  assert.equal(await manager.ensureRuntime(home), await files.realpath(pinnedPath));
  assert.deepEqual(requests, [official.url('SHA256SUMS.txt')]);
  assert.deepEqual(validated, [pinned.bytes]);
});

test('an existing client keeps using its known version while a newer shared executable is verified', { timeout: 12000 }, async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const directory = archDirectory(localAppData);
  const release = upstream('v1.6.0');
  const pinned = upstream('v1.4.2');
  const known = runtimePath(directory, '1.4.2');
  const newer = runtimePath(directory, '1.6.0');
  await files.mkdir(path.dirname(known), { recursive: true });
  await files.writeFile(known, pinned.bytes);
  await files.writeFile(path.join(directory, 'check.json'), JSON.stringify({ at: Date.now() }));
  const requests = [];
  const validated = [];
  const manifestUrl = release.url('SHA256SUMS.txt');
  let notifyRequested;
  let allowResponse;
  let pending;
  const requested = new Promise((resolve) => { notifyRequested = resolve; });
  const heldResponse = new Promise((resolve) => { allowResponse = resolve; });
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData, baselineAsset: pinned.pin,
    request: async (url) => {
      requests.push(url);
      assert.equal(url, manifestUrl);
      notifyRequested();
      await heldResponse;
      return release.responses.get(url)();
    },
    validate: async (_exe, _fixture, _home, _deadline, version) => validated.push(version),
    schedule: (clientHome) => {
      pending = manager.refresh(clientHome, true);
      pending.catch(() => {});
    },
  });
  const knownPath = await files.realpath(known);
  assert.equal(await manager.ensureRuntime(home), knownPath);
  assert.deepEqual(requests, []);
  await files.mkdir(path.dirname(newer));
  await files.writeFile(newer, release.bytes);
  await files.writeFile(path.join(directory, 'active.json'), JSON.stringify({ version: '1.6.0' }));
  const timer = new AbortController();
  const warm = manager.ensureRuntime(home);
  try {
    const [executable] = await Promise.race([
      Promise.all([warm, requested]),
      delay(4000, undefined, { signal: timer.signal }).then(() => assert.fail('Warm use waited for the held release manifest')),
    ]);
    assert.equal(executable, knownPath);
    assert.deepEqual(validated, ['v1.4.2']);
  } finally {
    timer.abort();
    allowResponse();
    await warm;
    await pending;
  }
  assert.equal(await manager.ensureRuntime(home), await files.realpath(newer));
  assert.deepEqual(requests, [manifestUrl]);
  assert.deepEqual(validated, ['v1.4.2', 'v1.6.0']);
});

test('offline legacy migration selects the pinned previous version when active cannot be verified', async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const directory = archDirectory(localAppData);
  const legacy = path.join(home, 'fastsh-runtime', 'x64');
  const active = upstream('v1.5.0');
  const previous = upstream('v1.4.2');
  const now = Date.now();
  const record = ({ metadata, pin }) => ({ version: metadata.tag_name, sha256: pin.sha256, size: pin.size });
  await files.mkdir(legacy, { recursive: true });
  for (const release of [active, previous]) {
    const { version, sha256 } = record(release);
    await files.writeFile(path.join(legacy, `fastsh-${version}-${sha256}.exe`), release.bytes);
  }
  await files.writeFile(path.join(legacy, 'state.json'), JSON.stringify({
    active: record(active), previous: record(previous), checkedAt: now,
  }));
  const requests = [];
  const validated = [];
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData, baselineAsset: previous.pin, now: () => now,
    request: async (url) => {
      requests.push(url);
      throw new Error('mock release unavailable');
    },
    validate: async (exe, _fixture, _home, _deadline, version) => validated.push([version, await files.readFile(exe)]),
    schedule: () => assert.fail('migration with a fresh check must not schedule another request'),
  });
  const selected = await manager.ensureRuntime(home);
  assert.equal(selected, await files.realpath(runtimePath(directory, '1.4.2')));
  assert.deepEqual(await files.readFile(selected), previous.bytes);
  assert.deepEqual(requests, [active.url('SHA256SUMS.txt')]);
  assert.deepEqual(validated, [['v1.4.2', previous.bytes]]);
  assert.equal((await state(directory, 'active.json')).version, '1.4.2');
  assert.equal((await state(directory, 'check.json')).at, now);
});

test('keeps a usable executable available during checks and after a failed update', async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const directory = archDirectory(localAppData);
  const one = upstream('v1.5.0');
  const two = upstream('v1.6.0');
  let release = one;
  let now = Date.now();
  let scheduleCount = 0;
  let validationCount = 0;
  let backgroundStarted;
  let unblock;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData,
    now: () => now,
    request: async (url) => {
      if (url === latestUrl && backgroundStarted) {
        backgroundStarted();
        await new Promise((resolve) => { unblock = resolve; });
      }
      return release.responses.get(url)();
    },
    validate: async () => {
      validationCount += 1;
      if (validationCount === 2) throw new Error('session smoke test failed');
    },
    schedule: () => { scheduleCount += 1; },
  });
  const otherHome = path.join(home, 'other-plugin');
  const other = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData, pluginVersion: '99.0.0', now: () => now,
    request: () => assert.fail('only the lock holder checks the release'),
    validate: async () => {},
    schedule: () => {},
  });
  const first = await manager.ensureRuntime(home);
  assert.equal(await other.ensureRuntime(otherHome), first);
  now += day - 1;
  assert.equal(await manager.ensureRuntime(home), first);
  assert.equal(scheduleCount, 0);
  now += 1;
  release = two;
  const started = new Promise((resolve) => { backgroundStarted = resolve; });
  const background = manager.refresh(home, true);
  await started;
  try {
    assert.equal(await manager.ensureRuntime(home), first);
    assert.equal(await other.ensureRuntime(otherHome), first);
  } finally { unblock(); }
  assert.equal(await background, first);
  backgroundStarted = null;
  assert.equal((await state(directory, 'active.json')).version, '1.5.0');
  const check = await state(directory, 'check.json');
  assert.equal(check.at, now);
  assert.match(check.lastError, /session smoke test failed/);
  assert.equal(await manager.refresh(home, true), first);
  assert.equal(validationCount, 2);
  now += day;
  const second = await manager.refresh(home, true);
  assert.equal(second, await files.realpath(runtimePath(directory, '1.6.0')));
  assert.equal((await state(directory, 'active.json')).version, '1.6.0');
  const corrupted = Buffer.from(two.bytes);
  corrupted[0x150] = 1;
  await files.writeFile(second, corrupted);
  assert.equal(await manager.ensureRuntime(home), first);
  assert.deepEqual(await files.readFile(first), one.bytes);
});

test('refuses a checksum manifest with conflicting records', async (t) => {
  const home = await workspace(t);
  const release = upstream('v1.5.1');
  release.responses.set(release.url('SHA256SUMS.txt'), () => Buffer.concat([release.manifest, release.manifest]));
  let requests = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData: path.join(home, 'local'),
    request: async (url) => {
      requests += 1;
      if (!release.responses.has(url)) throw new Error('pinned asset unavailable');
      return release.responses.get(url)();
    },
    validate: () => assert.fail('ambiguous checksum records were accepted'),
  });
  await assert.rejects(manager.ensureRuntime(home), /Missing or ambiguous SHA-256/);
  await assert.rejects(manager.ensureRuntime(home), /Missing or ambiguous SHA-256/);
  assert.equal(requests, 3);
});

test('serializes callers against an independent install lock holder and recovers after its death', {
  skip: process.platform !== 'win32', timeout: 12000,
}, async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const alias = path.join(home, 'local-alias');
  const waiterHome = path.join(home, 'waiter');
  await files.mkdir(archDirectory(localAppData), { recursive: true });
  await files.symlink(localAppData, alias, 'junction');
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $directory = [IO.Path]::GetFullPath($env:SUPERPWSH_LOCK_FIXTURE_PATH).TrimEnd('\').ToLowerInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($directory)))
    $name = 'fastsh-runtime-' + $digest.Replace('-', '').ToLowerInvariant().Substring(0, 40)
    $pipe = [IO.Pipes.NamedPipeServerStream]::new($name, 'InOut', 1)
    try { [Console]::WriteLine('locked'); Start-Sleep -Seconds 300 }
    finally { $pipe.Dispose(); $sha.Dispose() }
  `;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, SUPERPWSH_LOCK_FIXTURE_PATH: await files.realpath(archDirectory(localAppData)) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [ping] = await Promise.race([
    once(child.stdout, 'data'),
    exited.then(([code]) => assert.fail(`Independent named pipe holder exited before acquiring the lock (${code}): ${stderr}`)),
  ]);
  assert.match(ping.toString(), /locked/);
  const release = upstream('v1.9.0');
  let validations = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData: alias,
    request: async (url) => release.responses.get(url)(),
    validate: async () => { validations += 1; },
  });
  const cancelled = new AbortController();
  const waiting = assert.rejects(manager.ensureRuntime(waiterHome, cancelled.signal), /cancelled while waiting/);
  await delay(50);
  cancelled.abort(new Error('cancelled while waiting'));
  await waiting;
  const installs = Promise.all([manager.ensureRuntime(home), manager.ensureRuntime(waiterHome)]);
  await delay(200);
  assert.equal(validations, 0);
  child.kill();
  await exited;
  const [one, two] = await installs;
  assert.equal(one, two);
  assert.equal(one, await files.realpath(runtimePath(archDirectory(localAppData), '1.9.0')));
  assert.equal(validations, 2);
});

test('cancelled first-use fetch releases the installer without poisoning the next attempt', async (t) => {
  const home = await workspace(t);
  const release = upstream('v1.5.0');
  const stop = new AbortController();
  let started;
  const fetching = new Promise((resolve) => { started = resolve; });
  let validations = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData: path.join(home, 'local'),
    request: async (url, _limit, _deadline, signal) => {
      if (!signal) return release.responses.get(url)();
      started();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    validate: async () => { validations += 1; },
  });
  const first = assert.rejects(manager.ensureRuntime(home, stop.signal), /chat stopped during download/);
  await fetching;
  stop.abort(new Error('chat stopped during download'));
  await first;
  assert.equal(validations, 0);
  const installed = await manager.ensureRuntime(home);
  assert.equal(validations, 1);
  assert.deepEqual(await files.readFile(installed), release.bytes);
});

function fixtureBackend({ editCatalog, hang, version = '1.4.2' } = {}) {
  const requests = [];
  const child = new EventEmitter();
  for (const stream of ['stdin', 'stdout', 'stderr']) child[stream] = new PassThrough();
  child.stdin.on('data', (chunk) => {
    const message = JSON.parse(chunk);
    if (message.id === undefined) return;
    requests.push(message);
    if (hang) return;
    let result;
    if (message.method === 'initialize') {
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } };
    } else if (message.method === 'tools/list') {
      const tools = structuredClone(catalog);
      editCatalog?.(tools);
      result = { tools };
    } else {
      const { name, arguments: args } = message.params;
      const output = name === 'run' ? (args.cmd.endsWith(' --version') ? `fastsh ${version}\n[2ms · external]` : 'superpwsh-fixture-first') :
        name === 'run_batch' ? 'superpwsh-fixture-first\nsuperpwsh-fixture-second' : ({
          start: 'session s1 started (pid 1234)\nsuperpwsh-session-ready',
          kill: 'session s1 (pid 1234) killed',
          list: 'no active sessions',
        })[args.action];
      result = { content: [{ type: 'text', text: output }] };
    }
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
  });
  let releases = 0;
  const lease = {
    async release() {
      releases += 1;
      for (const stream of ['stdin', 'stdout', 'stderr']) child[stream].destroy();
    },
  };
  return {
    requests,
    started: new Promise((resolve) => child.stdin.once('data', resolve)),
    releaseCount: () => releases,
    ownership: {
      claimBackend: async () => lease,
      ownedSpawn(_exe, args, options) {
        assert.deepEqual(args, ['mcp', '--root', options.cwd]);
        assert.equal(options.lease, lease);
        for (const key of ['USERPROFILE', 'HOME', 'LOCALAPPDATA', 'TEMP', 'FASTSH_ROOT']) {
          assert.equal(options.env[key], options.cwd);
        }
        return child;
      },
    },
  };
}

test('candidate smoke test exercises both file tools and kills its live session', async (t) => {
  const home = await workspace(t);
  const fixture = fixtureBackend();
  await validateCandidate('fixture.exe', home, home, Date.now() + 3000, 'v1.4.2', undefined, fixture.ownership);
  assert.equal(fixture.releaseCount(), 1);
  const args = fixture.requests.filter(({ method }) => method === 'tools/call').map(({ params }) => params.arguments);
  assert.deepEqual(args.map((call) => call.action || call.cmd || call.cmds), [
    '"fixture.exe" --version', 'cat first.txt', ['cat first.txt', 'cat second.txt'], 'start', 'kill', 'list',
  ]);
  assert.equal(args[4].id, 's1');
});

test('candidate accepts additional tools and optional parameters at both schema depths', async (t) => {
  const home = await workspace(t);
  const fixture = fixtureBackend({
    editCatalog(tools) {
      const [run, batch] = tools;
      run.inputSchema.properties.optional_top_level = { type: 'boolean' };
      batch.inputSchema.$defs.BatchJobArg.properties.optional_nested = { type: ['string', 'null'] };
      tools.unshift({ name: 'new_tool', inputSchema: { type: 'object' } });
    },
  });
  await validateCandidate('fixture.exe', home, home, Date.now() + 3000, 'v1.4.2', undefined, fixture.ownership);
  assert.equal(fixture.releaseCount(), 1);
  const used = fixture.requests.filter(({ method }) => method === 'tools/call').map(({ params }) => params.name);
  assert.deepEqual([...new Set(used)], ['run', 'run_batch', 'session']);
});

test('candidate rejects additional required parameters and new schema constraints', async (t) => {
  const home = await workspace(t);
  const requireField = (schema) => {
    schema.properties.new_required = { type: 'string' };
    schema.required.push('new_required');
  };
  for (const editCatalog of [
    ([run]) => requireField(run.inputSchema),
    ([, batch]) => requireField(batch.inputSchema.$defs.BatchJobArg),
    ([, batch]) => { batch.inputSchema.properties.jobs.items.oneOf = [{ type: 'string' }]; },
  ]) {
    const fixture = fixtureBackend({ editCatalog });
    await assert.rejects(
      validateCandidate('fixture.exe', home, home, Date.now() + 3000, 'v1.4.2', undefined, fixture.ownership),
      /incompatible MCP tool catalog/,
    );
    assert.equal(fixture.releaseCount(), 1);
    assert.equal(fixture.requests.some(({ method }) => method === 'tools/call'), false);
  }
});

test('incompatible and timed out validations release the owning Job Object', async (t) => {
  const home = await workspace(t);
  const incompatible = fixtureBackend({
    editCatalog([run]) { run.inputSchema.properties.cmd.type = 'integer'; },
  });
  await assert.rejects(validateCandidate('fixture.exe', home, home, Date.now() + 3000, 'v1.4.2', undefined, incompatible.ownership), /incompatible MCP tool catalog/);
  assert.equal(incompatible.releaseCount(), 1);
  const unexpectedVersion = fixtureBackend({ version: '1.4.3' });
  await assert.rejects(validateCandidate('fixture.exe', home, home, Date.now() + 3000, 'v1.4.2', undefined, unexpectedVersion.ownership), /did not report release v1.4.2/);
  assert.equal(unexpectedVersion.releaseCount(), 1);
  const hanging = fixtureBackend({ hang: true });
  await assert.rejects(validateCandidate('fixture.exe', home, home, Date.now() + 120, 'v1.4.2', undefined, hanging.ownership), /validation timed out/);
  assert.equal(hanging.releaseCount(), 1);
});

test('cancelling a candidate probe releases its Job Object, removes staging and skips promotion', async (t) => {
  const home = await workspace(t);
  const localAppData = path.join(home, 'local');
  const release = upstream('v1.5.0');
  const fixture = fixtureBackend({ hang: true });
  const stop = new AbortController();
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64', localAppData,
    request: async (url) => release.responses.get(url)(),
    validate: (...args) => validateCandidate(...args, fixture.ownership),
  });
  const first = assert.rejects(manager.ensureRuntime(home, stop.signal), /chat stopped during validation/);
  await fixture.started;
  stop.abort(new Error('chat stopped during validation'));
  await first;
  assert.equal(fixture.releaseCount(), 1);
  const directory = archDirectory(localAppData);
  await assert.rejects(files.stat(path.join(directory, 'active.json')), { code: 'ENOENT' });
  assert.equal((await files.readdir(home)).some((name) => name.startsWith('.fastsh-probe-')), false);
  const entries = await files.readdir(directory, { recursive: true });
  assert.equal(entries.some((name) => /^\.superpwsh-.*\.tmp$/.test(path.basename(name))), false);
});
