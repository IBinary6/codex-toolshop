'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { recordLifecycle } = require('../scripts/ownership.cjs');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

test('cold stdio discovery, official install, commands, idle cleanup and turn fencing', {
  skip: process.platform !== 'win32', timeout: 300_000
}, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'superpwsh-smoke-'));
  const home = path.join(scratch, 'runtime');
  const root = path.join(scratch, 'target with spaces');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'target.txt'), 'verified-fixture\n');
  const plugin = path.resolve(__dirname, '..');
  const child = spawn(process.execPath, [path.join(plugin, 'scripts', 'server.cjs')], {
    cwd: plugin, env: { ...process.env, SUPERPWSH_HOME: home }, stdio: 'pipe', windowsHide: true
  });
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics = (diagnostics + data.toString()).slice(-2048); });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const requests = new Map();
  const lines = readline.createInterface({ input: child.stdout });
  let id = 0;
  lines.on('line', line => {
    const msg = JSON.parse(line);
    const req = requests.get(msg.id);
    if (!req) return;
    requests.delete(msg.id);
    if (msg.error) req.reject(new Error(msg.error.message));
    else req.resolve(msg.result);
  });
  child.once('close', code => {
    for (const req of requests.values()) req.reject(new Error('Frontend exited ' + code + ': ' + diagnostics));
  });
  function rpc(method, params) {
    const key = ++id;
    return new Promise((resolve, reject) => {
      requests.set(key, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
    });
  }
  const owner = { thread_id: 'smoke-' + process.pid, turn_id: 'first' };
  const call = (name, args) => rpc('tools/call', { name, arguments: args, _meta: {
    'x-codex-turn-metadata': JSON.stringify(owner)
  } });
  function ok(result) {
    const value = result.content.map(x => x.text).join('\n');
    assert.ok(!result.isError, value);
    return value;
  }
  const event = (name, turn) => recordLifecycle(home, { hook_event_name: name, session_id: owner.thread_id, turn_id: turn, cwd: root });
  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'smoke', version: '1' }, capabilities: {} });
  assert.deepEqual((await rpc('tools/list', {})).tools.map(x => x.name).sort(), ['run', 'run_batch', 'session']);
  assert.deepEqual(fs.readdirSync(home), []);
  event('UserPromptSubmit', owner.turn_id);
  const [single, batch] = await Promise.all([
    call('run', { cmd: 'cat target.txt', cwd: root }),
    call('run_batch', { cmds: ['cat target.txt', 'echo second-marker'], cwd: root })
  ]);
  assert.match(ok(single), /verified-fixture/);
  assert.match(ok(batch), /second-marker/);
  const start = ok(await call('session', { action: 'start', cmd: 'cmd.exe /d /q', cwd: root }));
  const match = /session ([a-f0-9-]+\.s\d+) started \(pid (\d+)\)/.exec(start);
  assert.ok(match, start);
  const [, handle, pid] = match;
  assert.ok(alive(Number(pid)));
  assert.ok((await call('session', { action: 'start', cmd: 'cmd.exe /d /q' })).isError);
  // Discovery traffic must not prolong the command's lifetime.
  const ping = setInterval(() => { rpc('ping', {}).catch(() => {}); }, 2000);
  try {
    const deadline = Date.now() + 68_000;
    while (alive(Number(pid)) && Date.now() < deadline) await sleep(250);
    assert.equal(alive(Number(pid)), false, 'idle child still alive');
  } finally { clearInterval(ping); }
  assert.ok((await call('session', { action: 'read', id: handle })).isError);
  owner.turn_id = 'second';
  event('UserPromptSubmit', owner.turn_id);
  event('Stop', 'first');
  assert.match(ok(await call('run', { cmd: 'echo still-running', cwd: root })), /still-running/);
  event('Stop', owner.turn_id);
  assert.ok((await call('run', { cmd: 'echo stale', cwd: root })).isError);
  child.stdin.end();
  assert.equal(await closed, 0, diagnostics);
});
