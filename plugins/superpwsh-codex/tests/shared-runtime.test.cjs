'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { latestUrl, day, x64, upstream } = require('./release-fixture.cjs');

const options = { skip: process.platform !== 'win32', timeout: 20000 };

function sandbox(t, latest) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'superpwsh-shared-test-'));
  const localAppData = path.join(scratch, 'local app data');
  const target = path.join(scratch, 'target project');
  const controlFile = path.join(scratch, 'release.json');
  const logFile = path.join(scratch, 'events.jsonl');
  const shared = path.join(localAppData, 'fastsh', 'runtime', 'x86_64');
  const clients = [];
  fs.mkdirSync(target);
  fs.writeFileSync(logFile, '');
  t.after(async () => {
    try { await Promise.all(clients.map(({ stop }) => stop())); }
    finally { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
  const control = { latest, now: Date.now() };
  function configure(changes) {
    Object.assign(control, changes);
    const staging = `${controlFile}.next`;
    fs.writeFileSync(staging, JSON.stringify(control));
    fs.renameSync(staging, controlFile);
  }
  configure({});
  const events = (type) => fs.readFileSync(logFile, 'utf8').trim().split('\n')
    .filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.type === type);
  const state = (file) => JSON.parse(fs.readFileSync(path.join(shared, file), 'utf8'));
  return {
    scratch, target, localAppData, control, configure, events, state,
    pathTo: (version) => fs.realpathSync.native(path.join(shared, version, 'fastsh.exe')),
    home: (name) => path.join(scratch, `${name} home`),
    async client(name, incompatible = '') {
      const client = openClient(path.join(scratch, `${name} home`), target, localAppData, controlFile, incompatible);
      clients.push(client);
      assert.equal((await client.rpc('initialize', { protocolVersion: '2025-11-25' })).serverInfo.name, 'SuperPwsh');
      assert.deepEqual((await client.rpc('tools/list', {})).tools.map(({ name }) => name), ['run', 'run_batch', 'session']);
      return client;
    },
  };
}

function openClient(home, target, localAppData, controlFile, incompatible) {
  const isolated = { LOCALAPPDATA: localAppData, SUPERPWSH_HOME: home };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !Object.hasOwn(isolated, key.toUpperCase())));
  const child = spawn(process.execPath, [require.resolve('./shared-client-fixture.cjs'), 'frontend', controlFile, incompatible], {
    env: { ...env, ...isolated }, stdio: 'pipe', windowsHide: true,
  });
  const pending = new Map();
  const lines = readline.createInterface({ input: child.stdout });
  let sequence = 0;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  function fail(error) {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code) => fail(new Error(`Fixture client exited ${code}: ${stderr}`)));
  lines.on('line', (line) => {
    const { id, result, error } = JSON.parse(line);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (error) entry.reject(new Error(error.message));
    else entry.resolve(result);
  });
  function rpc(method, params) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  return {
    pid: child.pid, rpc,
    async run(turnId = 'first') {
      const result = await rpc('tools/call', {
        name: 'run', arguments: { cmd: 'identify-fixture', cwd: target }, _meta: { turnId, cwd: target },
      });
      assert.equal(result.isError, undefined, result.content.map(({ text }) => text).join('\n'));
      return JSON.parse(result.content[0].text);
    },
    async stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      try { assert.equal(await closed, 0, stderr); }
      finally { clearTimeout(timer); }
    },
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for the shared fixture');
}

test('independent stdio clients use one shared installation and one 24-hour check', options, async (t) => {
  const fixture = sandbox(t, 'v1.5.0');
  const release = upstream(fixture.control.latest);
  const gate = path.join(fixture.scratch, 'allow-download');
  fixture.configure({ gate });
  const [a, b] = await Promise.all([fixture.client('client A'), fixture.client('client B')]);
  assert.notEqual(a.pid, b.pid);
  assert.deepEqual(fixture.events('request'), []);
  const [, one, two] = await Promise.all([
    until(() => fixture.events('ensure').length === 2 && fixture.events('request').length > 0)
      .then(() => fs.writeFileSync(gate, '')),
    a.run(), b.run(),
  ]);
  const executable = fixture.pathTo('1.5.0');
  assert.equal(one.executable, executable);
  assert.equal(two.executable, executable);
  assert.notEqual(one.pid, two.pid);
  assert.deepEqual(fixture.events('spawn').map((entry) => entry.executable), [executable, executable]);
  const firstRequests = [latestUrl, release.url('SHA256SUMS.txt'), release.url(x64)];
  const requests = () => fixture.events('request').map(({ url }) => url);
  assert.deepEqual(requests(), firstRequests);
  const firstCheck = fixture.state('check.json').at;
  assert.equal(firstCheck, fixture.control.now);
  fixture.configure({ now: firstCheck + day - 1 });
  for (const result of await Promise.all([a.run('second'), b.run('second')])) assert.equal(result.executable, executable);
  assert.deepEqual(requests(), firstRequests);

  fixture.configure({ offline: true, now: firstCheck + day });
  for (const result of await Promise.all([a.run('third'), b.run('third')])) assert.equal(result.executable, executable);
  await until(() => fixture.state('check.json').at === fixture.control.now);
  assert.deepEqual(requests(), [...firstRequests, latestUrl]);
  assert.match(fixture.state('check.json').lastError, /mock release unavailable/);
  assert.equal(fixture.state('active.json').version, '1.5.0');
  assert.equal((await b.run('fourth')).executable, executable);
  assert.deepEqual(requests(), [...firstRequests, latestUrl]);
});

test('both clients use the official pinned executable already on disk', options, async (t) => {
  const fixture = sandbox(t, 'v1.4.2');
  fixture.configure({ offline: true });
  const official = path.join(fixture.localAppData, 'fastsh', 'fastsh.exe');
  fs.mkdirSync(path.dirname(official), { recursive: true });
  fs.writeFileSync(official, upstream('v1.4.2').bytes);
  const [a, b] = await Promise.all([fixture.client('client A'), fixture.client('client B')]);
  for (const result of await Promise.all([a.run(), b.run()])) assert.equal(result.executable, fs.realpathSync.native(official));
  assert.equal(fixture.events('request').some(({ url }) => url.endsWith('.exe')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(official)).filter((name) => name.endsWith('.exe')), ['fastsh.exe']);
});

test('a second client reuses a legacy state.json migration', options, async (t) => {
  const fixture = sandbox(t, 'v1.4.2');
  fixture.configure({ offline: true });
  const pinned = upstream('v1.4.2');
  const lookalike = upstream('v1.4.1');
  const legacy = path.join(fixture.home('client A'), 'fastsh-runtime', 'x64');
  const retiredFile = path.join(legacy, `fastsh-v1.4.2-${pinned.pin.sha256}.exe`);
  const lookalikeFile = path.join(legacy, `fastsh-v1.4.1-${lookalike.pin.sha256}.exe`);
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(retiredFile, pinned.bytes);
  fs.writeFileSync(lookalikeFile, lookalike.bytes);
  fs.writeFileSync(path.join(legacy, 'state.json'), JSON.stringify({
    active: { version: 'v1.4.2', sha256: pinned.pin.sha256, size: pinned.pin.size }, checkedAt: fixture.control.now,
  }));
  const a = await fixture.client('client A');
  const migrated = await a.run();
  const b = await fixture.client('client B');
  assert.equal(migrated.executable, fixture.pathTo('1.4.2'));
  assert.equal((await b.run()).executable, migrated.executable);
  assert.deepEqual(fs.readFileSync(migrated.executable), pinned.bytes);
  assert.equal(fs.existsSync(retiredFile), false);
  assert.deepEqual(fs.readFileSync(lookalikeFile), lookalike.bytes);
  assert.equal(fixture.state('active.json').version, '1.4.2');
  assert.equal(fixture.events('request').some(({ url }) => url.endsWith('.exe')), false);
});

test('an incompatible plugin rolls back locally and keeps the newer shared active version', options, async (t) => {
  const fixture = sandbox(t, 'v1.4.2');
  const a = await fixture.client('client A');
  const first = await a.run();
  assert.equal(first.executable, fixture.pathTo('1.4.2'));

  fixture.configure({ latest: 'v1.5.0', now: fixture.control.now + day });
  await a.run('second');
  await until(() => fixture.state('active.json').version === '1.5.0');
  await until(() => fixture.state('check.json').at === fixture.control.now);
  const second = await a.run('third');
  assert.equal(second.executable, fixture.pathTo('1.5.0'));
  const requestCount = fixture.events('request').length;

  const b = await fixture.client('client B', 'v1.5.0');
  assert.equal((await b.run()).executable, first.executable);
  assert.ok(fixture.events('validate').some(({ pid, executable }) => pid === b.pid && executable === second.executable));
  assert.equal(fixture.state('active.json').version, '1.5.0');
  assert.equal((await a.run('fourth')).executable, second.executable);
  assert.equal(fixture.events('request').length, requestCount);
});
