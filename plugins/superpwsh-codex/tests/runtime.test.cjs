'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createRuntimeManager, validateCandidate } = require('../scripts/runtime.cjs');
const catalog = require('../scripts/catalog.json');

const root = 'https://github.com/QwinkleTee/fastsh/releases/download';
const latestUrl = 'https://api.github.com/repos/QwinkleTee/fastsh/releases/latest';
const x64 = 'fastsh-windows-x86_64.exe';
const arm64 = 'fastsh-windows-arm64.exe';
const day = 24 * 60 * 60 * 1000;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function workspace(t) {
  const home = await files.mkdtemp(path.join(os.tmpdir(), 'superpwsh-runtime-test-'));
  t.after(() => files.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return home;
}

function upstream(version, name = x64) {
  const bytes = Buffer.from(`fixture executable for ${name} ${version}`);
  const manifest = Buffer.from(`${sha256(bytes)}  ${name}\r\n`);
  const url = (asset) => `${root}/${version}/${asset}`;
  const record = (asset, data) => ({
    name: asset, state: 'uploaded', size: data.length,
    digest: `sha256:${sha256(data)}`, browser_download_url: url(asset),
  });
  const metadata = {
    tag_name: version, draft: false, prerelease: false,
    assets: [record(name, bytes), record('SHA256SUMS.txt', manifest)],
  };
  return {
    bytes, manifest, metadata, url,
    responses: new Map([[latestUrl, () => Buffer.from(JSON.stringify(metadata))], [url(name), () => bytes], [url('SHA256SUMS.txt'), () => manifest]]),
  };
}

test('rejects a platform without a supported Windows executable', async () => {
  const manager = createRuntimeManager({ platform: 'linux', arch: 'x64' });
  await assert.rejects(manager.ensureRuntime(os.tmpdir()), /requires Windows x64 or ARM64/);
});

for (const [arch, name] of [['x64', x64], ['arm64', arm64]]) {
  test(`first use checks the ${arch} official asset before publishing it`, async (t) => {
    const home = await workspace(t);
    const release = upstream('v1.10.0', name);
    const calls = [];
    let validated = false;
    const manager = createRuntimeManager({
      platform: 'win32', arch,
      request: async (url) => {
        calls.push(url);
        return release.responses.get(url)();
      },
      validate: async (candidate, fixture, userHome) => {
        assert.deepEqual(await files.readFile(candidate), release.bytes);
        assert.equal(path.dirname(fixture), path.dirname(candidate));
        assert.equal(userHome, home);
        assert.equal((await files.readdir(fixture)).length, 0);
        validated = true;
      },
    });
    const chosen = await manager.ensureRuntime(home);
    assert.equal(validated, true);
    assert.equal(path.isAbsolute(chosen), true);
    assert.equal(path.dirname(chosen), await files.realpath(path.join(home, 'fastsh-runtime', arch)));
    assert.equal(await manager.ensureRuntime(home), chosen);
    const aliasRoot = await workspace(t);
    const alias = path.join(aliasRoot, 'runtime-home');
    await files.symlink(home, alias, 'junction');
    assert.equal(await manager.ensureRuntime(alias), chosen);
    assert.deepEqual(calls, [latestUrl, release.url('SHA256SUMS.txt'), release.url(name)]);
    assert.deepEqual(await files.readdir(path.dirname(chosen)), [path.basename(chosen), 'state.json']);
  });
}

test('rejects inexact GitHub URLs and consults only the pinned release on fallback', async (t) => {
  const home = await workspace(t);
  const release = upstream('v2.0.0');
  release.metadata.assets[0].browser_download_url = 'https://github.com/another/repo/releases/download/v2.0.0/fake.exe';
  const calls = [];
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
    request: async (url) => {
      calls.push(url);
      return release.responses.has(url) ? release.responses.get(url)() : Buffer.from('invalid pinned payload');
    },
    validate: () => assert.fail('unverified bytes must never be spawned'),
  });
  await assert.rejects(manager.ensureRuntime(home), /did not match its published SHA-256 and size.*official/);
  assert.deepEqual(calls, [latestUrl, `${root}/v1.4.2/${x64}`]);
});

test('keeps a usable executable available during checks and after a failed update', async (t) => {
  const home = await workspace(t);
  const one = upstream('v1.5.0');
  const two = upstream('v1.6.0');
  let release = one;
  let now = Date.now();
  let scheduleCount = 0;
  let validationCount = 0;
  let backgroundStarted;
  let unblock;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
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
  const first = await manager.ensureRuntime(home);
  const directory = path.dirname(first);
  const interrupted = await files.mkdtemp(path.join(directory, '.candidate-'));
  const retired = path.join(directory, `fastsh-v1.3.0-${'f'.repeat(64)}.exe`);
  const unrelated = path.join(directory, 'keep-me.txt');
  await files.writeFile(retired, 'old version artifact');
  await files.writeFile(unrelated, 'unrelated file');
  const old = new Date(Date.now() - 2 * day);
  await files.utimes(retired, old, old);
  now += day - 1;
  assert.equal(await manager.ensureRuntime(home), first);
  assert.equal(scheduleCount, 0);
  now += 1;
  release = two;
  const started = new Promise((resolve) => { backgroundStarted = resolve; });
  const background = manager.refresh(home, true);
  await started;
  assert.equal(await manager.ensureRuntime(home), first);
  assert.equal(await manager.ensureRuntime(home), first);
  assert.equal(scheduleCount, 1);
  unblock();
  assert.equal(await background, first);
  await assert.rejects(files.stat(interrupted), { code: 'ENOENT' });
  await assert.rejects(files.stat(retired), { code: 'ENOENT' });
  assert.equal(await files.readFile(unrelated, 'utf8'), 'unrelated file');
  backgroundStarted = null;
  const stateFile = path.join(path.dirname(first), 'state.json');
  let state = JSON.parse(await files.readFile(stateFile, 'utf8'));
  assert.equal(state.active.version, 'v1.5.0');
  assert.equal(state.lastError, 'session smoke test failed');
  assert.equal(await manager.refresh(home, true), first);
  assert.equal(validationCount, 2);
  now += day;
  const second = await manager.refresh(home, true);
  assert.notEqual(first, second);
  state = JSON.parse(await files.readFile(stateFile, 'utf8'));
  assert.equal(state.active.version, 'v1.6.0');
  assert.equal(state.previous.version, 'v1.5.0');
  await files.writeFile(second, Buffer.alloc(two.bytes.length));
  assert.equal(await manager.ensureRuntime(home), first);
  assert.deepEqual(await files.readFile(first), one.bytes);
});

test('refuses a checksum manifest with conflicting records', async (t) => {
  const home = await workspace(t);
  const release = upstream('v1.5.1');
  release.responses.set(release.url('SHA256SUMS.txt'), () => Buffer.concat([release.manifest, release.manifest]));
  let requests = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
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

test('serializes concurrent first users and recovers the install lock after process death', { timeout: 12000 }, async (t) => {
  const home = await workspace(t);
  const script = `
    const { createRuntimeManager } = require(process.argv[1]);
    const manager = createRuntimeManager({
      platform: 'win32', arch: 'x64',
      request: () => { console.log('locked'); return new Promise(() => {}); }
    });
    manager.ensureRuntime(process.argv[2]).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  const child = spawn(process.execPath, ['-e', script, require.resolve('../scripts/runtime.cjs'), home], {
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const [ping] = await once(child.stdout, 'data');
  assert.match(ping.toString(), /locked/);
  const release = upstream('v1.9.0');
  let validations = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
    request: async (url) => release.responses.get(url)(),
    validate: async () => { validations += 1; },
  });
  const cancelled = new AbortController();
  const waiting = assert.rejects(manager.ensureRuntime(home, cancelled.signal), /cancelled while waiting/);
  cancelled.abort(new Error('cancelled while waiting'));
  await waiting;
  const installs = Promise.all([manager.ensureRuntime(home), manager.ensureRuntime(home)]);
  await delay(200);
  assert.equal(validations, 0);
  child.kill();
  await exited;
  const [one, two] = await installs;
  assert.equal(one, two);
  assert.equal(validations, 1);
});

test('cancelled first-use fetch releases the installer without poisoning the next attempt', async (t) => {
  const home = await workspace(t);
  const release = upstream('v1.5.0');
  const stop = new AbortController();
  let started;
  const fetching = new Promise((resolve) => { started = resolve; });
  let validations = 0;
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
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
  const release = upstream('v1.5.0');
  const fixture = fixtureBackend({ hang: true });
  const stop = new AbortController();
  const manager = createRuntimeManager({
    platform: 'win32', arch: 'x64',
    request: async (url) => release.responses.get(url)(),
    validate: (...args) => validateCandidate(...args, fixture.ownership),
  });
  const first = assert.rejects(manager.ensureRuntime(home, stop.signal), /chat stopped during validation/);
  await fixture.started;
  stop.abort(new Error('chat stopped during validation'));
  await first;
  assert.equal(fixture.releaseCount(), 1);
  assert.deepEqual(await files.readdir(path.join(home, 'fastsh-runtime', 'x64')), []);
});
