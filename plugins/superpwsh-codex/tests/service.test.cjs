'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { Service } = require('../scripts/service.cjs');

function setup(t, idle = 5000) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superpwsh-service-'));
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  const state = { claims: 0, releases: 0, installs: 0, starts: 0, stale: false };
  const owner = { sessionId: 'chat', turnId: 'first', cwd: home };
  const api = {
    assertCurrentOwner(_home, value) {
      if (state.stale) throw new Error('stopped');
      return value;
    },
    async ensureRuntime() { state.installs++; await sleep(5); return process.execPath; },
    async checkForUpdate() {},
    async claimBackend() { state.claims++; return { async release() { state.releases++; } }; },
    ownedSpawn(exe, args, options) {
      assert.deepEqual(args.slice(0, 2), ['mcp', '--root']);
      assert.ok([home, other].includes(args[2]));
      assert.equal(options.cwd, home);
      state.starts++;
      return spawn(exe, [path.join(__dirname, 'backend-fixture.cjs')], { cwd: options.cwd, stdio: 'pipe', windowsHide: true });
    }
  };
  const service = new Service(home, api, idle);
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const call = (name, args, actor = owner) => service.call(actor, name, args, new AbortController().signal);
  return { call, owner, state, service, api, home, other };
}

test('concurrent first calls start once; busy work outlives idle; second chat stays usable', async t => {
  const { call, owner, state, service } = setup(t, 40);
  const results = await Promise.all(['slow', 'fast'].map(cmd => call('run', { cmd })));
  assert.deepEqual(results.map(r => r.content[0].text), ['slow', 'fast']);
  assert.equal(state.starts, 1);
  await call('run', { cmd: 'fast' }, { ...owner, sessionId: 'subagent' });
  const deadline = Date.now() + 3000;
  while (service.backends.size && Date.now() < deadline) await sleep(20);
  assert.equal(state.releases, 2);
  assert.equal(service.backends.size, 0);
});

test('sessions are isolated, root changes controlled, expired IDs cannot address a new s1', async t => {
  const { call, owner, state, other, service } = setup(t);
  const [a, b] = await Promise.allSettled([1, 2].map(() => call('session', { action: 'start', cmd: 'cat' })));
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  const id = a.value.content[0].text.split(' ')[1];
  assert.match(id, /^[a-f0-9-]+\.s1$/);
  const output = await call('session', { action: 'read', id });
  assert.equal(output.content[0].text, 'session s1 application output\n[0ms · session ' + id + ' · running]');
  await assert.rejects(call('run', { cmd: 'echo', cwd: other }), /busy/);
  await assert.rejects(call('session', { action: 'read', id }, { ...owner, sessionId: 'other' }), /ended/);
  await call('session', { action: 'kill', id });
  await service.backends.get('chat').close();
  assert.equal((await call('session', { action: 'list' })).content[0].text, 'No active sessions.');
  await call('session', { action: 'start', cmd: 'cat' });
  await assert.rejects(call('session', { action: 'write', id, input: 'no' }), /ended/);
  assert.equal(state.starts, 2);
});

test('stopped, missing roots and escaping batch jobs fail before launch', async t => {
  const { call, home, owner, state } = setup(t);
  await assert.rejects(call('run', { cmd: 'echo' }, { ...owner, cwd: undefined }), /absolute/);
  await assert.rejects(call('run_batch', { cwd: home, jobs: [{ cwd: '..', cmd: 'echo' }] }), /outside/);
  state.stale = true;
  await assert.rejects(call('run', { cmd: 'echo' }), /stopped/);
  assert.equal(state.starts, 0);
});

test('preparation which completes after transport closure cannot launch', async t => {
  const { call, api, service, state } = setup(t);
  let resume, preparing;
  const entered = new Promise(resolve => { preparing = resolve; });
  api.ensureRuntime = () => { preparing(); return new Promise(resolve => { resume = resolve; }); };
  const work = call('run', { cmd: 'echo' });
  await entered;
  const stopped = service.close();
  resume(process.execPath);
  await assert.rejects(work, /ended/);
  await stopped;
  assert.equal(state.starts, 0);
});

test('a late tool call without hooks cannot displace a newer interactive session', async t => {
  const { call, owner, state } = setup(t);
  const active = { ...owner, turnId: 'new', startedAt: 2 };
  const start = await call('session', { action: 'start', cmd: 'cat' }, active);
  const id = start.content[0].text.split(' ')[1];
  await assert.rejects(call('run', { cmd: 'echo' }, { ...owner, startedAt: 1 }), /Late or unverified/);
  await call('session', { action: 'kill', id }, active);
  assert.equal(state.starts, 1);
});
