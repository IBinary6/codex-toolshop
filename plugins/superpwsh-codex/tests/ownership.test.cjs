'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const ownership = require('../scripts/ownership.cjs');

const script = require.resolve('../scripts/ownership.cjs');
const hookScript = require.resolve('../scripts/hook.cjs');
const windows = { skip: process.platform !== 'win32', timeout: 30_000 };
const cleanups = new WeakMap();
const namespaces = new WeakMap();
const idle = 'setInterval(() => {}, 1_000)';
const spawnTree = `
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(idle)}],
    { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('spawn', () => console.log(JSON.stringify({ backend: process.pid, descendant: child.pid })));
  ${idle};`;

function cleanup(t, action) {
  const existing = cleanups.get(t);
  if (existing) existing.unshift(action);
  else {
    const actions = [action];
    cleanups.set(t, actions);
    t.after(async () => { for (const pending of actions) await pending(); });
  }
}

function temporary(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superpwsh-test-'));
  cleanup(t, async () => {
    const deadline = Date.now() + 3000;
    for (;;) {
      try { await fs.promises.rm(home, { recursive: true, force: true }); return; }
      catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code) || Date.now() >= deadline) throw error;
      }
      // Windows may briefly hold the image or directory after signaling process exit.
      await delay(50);
    }
  });
  return home;
}

function runHook(home, name, owner, extras = {}) {
  const result = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ hook_event_name: name, session_id: owner.sessionId, turn_id: owner.turnId, cwd: home, ...extras }),
    env: { ...process.env, SUPERPWSH_HOME: home }, encoding: 'utf8', windowsHide: true, timeout: 3_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

async function claim(t, home, owner) {
  const lease = await ownership.claimBackend(home, owner, undefined, claimOptions(t));
  cleanup(t, () => lease.release());
  return lease;
}

function claimOptions(t) {
  if (!namespaces.has(t)) namespaces.set(t, { testNamespace: randomUUID() });
  return namespaces.get(t);
}

function start(lease, code, args = [], options = {}) {
  return ownership.ownedSpawn(process.execPath, ['-e', code, '--', ...args], { lease, ...options });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

async function gone(...pids) {
  for (let tries = 0; tries < 100 && pids.some(alive); ++tries) await delay(30);
  assert.deepEqual(pids.filter(alive), [], 'The Windows Job must reclaim the full tree.');
}

async function readTree(child) {
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const lines = require('node:readline').createInterface({ input: child.stdout });
  try {
    const line = await new Promise((resolve, reject) => {
      lines.once('line', resolve);
      child.once('exit', (code) => reject(new Error(`Child exited ${code}: ${stderr}`)));
    });
    return JSON.parse(line);
  } finally { lines.close(); }
}

test('reads Codex identities only from the actual MCP metadata field', () => {
  const meta = { 'x-codex-turn-metadata': { session_id: 'parent', thread_id: 'chat', turn_id: 'turn' } };
  assert.deepEqual(ownership.ownerFromMeta(meta), { sessionId: 'chat', turnId: 'turn' });
  meta['x-codex-turn-metadata'] = JSON.stringify(meta['x-codex-turn-metadata']);
  assert.deepEqual(ownership.ownerFromMeta(meta), { sessionId: 'chat', turnId: 'turn' });
  assert.equal(ownership.ownerFromMeta({ threadId: 'different', turnId: 'turn' }), null);
  assert.equal(ownership.ownerFromMeta({ 'x-codex-turn-metadata': { thread_id: './chat', turn_id: 'turn' } }), null);
  assert.equal(ownership.ownerFromMeta({ 'x-codex-turn-metadata': '{' }), null);
});

test('allows trusted hookless calls until a real lifecycle event closes their turn', windows, (t) => {
  const home = temporary(t);
  const hookless = { sessionId: 'chat', turnId: 'old' };
  assert.equal(ownership.assertCurrentOwner(home, hookless), hookless);
  runHook(home, 'Interrupt', hookless);
  assert.throws(() => ownership.assertCurrentOwner(home, hookless), { code: 'SUPERPWSH_STALE_TURN' });
  const current = { sessionId: 'chat', turnId: 'current' };
  runHook(home, 'UserPromptSubmit', current);
  runHook(home, 'Stop', hookless);
  assert.deepEqual(ownership.assertCurrentOwner(home, current), { ...current, cwd: home, confirmedTurn: true });
  runHook(home, 'UserPromptSubmit', hookless);
  assert.throws(() => ownership.assertCurrentOwner(home, hookless), { code: 'SUPERPWSH_STALE_TURN' });
  const child = { sessionId: 'agent', turnId: 'agent-turn' };
  runHook(home, 'SubagentStart', current, { agent_id: child.sessionId, turn_id: child.turnId });
  runHook(home, 'SubagentStop', current, { agent_id: child.sessionId, turn_id: child.turnId });
  assert.throws(() => ownership.assertCurrentOwner(home, child), { code: 'SUPERPWSH_STALE_TURN' });
  assert.deepEqual(ownership.assertCurrentOwner(home, current), { ...current, cwd: home, confirmedTurn: true });
  runHook(home, 'SessionEnd', current, { turn_id: undefined });
  assert.throws(() => ownership.assertCurrentOwner(home, current), { code: 'SUPERPWSH_STALE_TURN' });
  runHook(home, 'SessionStart', current, { turn_id: undefined, source: 'resume' });
  const resumed = { ...current, turnId: 'resumed' };
  runHook(home, 'UserPromptSubmit', resumed);
  assert.deepEqual(ownership.assertCurrentOwner(home, resumed), { ...resumed, cwd: home, confirmedTurn: true });
  assert.throws(() => ownership.assertCurrentOwner(home, current), { code: 'SUPERPWSH_STALE_TURN' });
});

test('relays stdio and preserves CRT arguments, environment, working directory and exit status', windows, async (t) => {
  const home = temporary(t);
  const args = ['', 'two words', 'embedded"quote', 'last slash \\', '中文'];
  const lease = await claim(t, home);
  const child = start(lease, `
    console.log(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), env: process.env.TEST_OWNER_VALUE }));
    process.stdin.pipe(process.stdout, { end: false });
    process.stdin.on('end', () => { console.error('backend stderr'); process.exitCode = 17; });
  `, args, { env: { ...process.env, TEST_OWNER_VALUE: 'line 1\nline 2' } });
  let output = '', stderr = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end('input passed unchanged');
  assert.deepEqual(await once(child, 'close'), [17, null]);
  const [first, ...rest] = output.split('\n');
  assert.deepEqual(JSON.parse(first), { cwd: home, argv: args, env: 'line 1\nline 2' });
  assert.equal(rest.join('\n'), 'input passed unchanged');
  assert.equal(stderr.trim(), 'backend stderr');
});

test('runs a verified copy of the bundled owner from a stable directory', windows, async (t) => {
  const home = temporary(t);
  const pids = [];
  cleanup(t, () => gone(...pids));
  const bundled = path.resolve(__dirname, '..', 'libexec', 'JobOwner.exe');
  const image = fs.readFileSync(bundled);
  const sha256 = createHash('sha256').update(image).digest('hex');
  const directory = path.join(home, 'helper', sha256);
  const executable = path.join(directory, 'JobOwner.exe');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(executable, 'damaged copy');

  const child = start(await claim(t, home), idle);
  pids.push(child.pid);
  assert.equal(child.spawnfile, executable);
  assert.deepEqual(fs.readFileSync(executable), image);
  assert.deepEqual(fs.readdirSync(directory), ['JobOwner.exe']);
  // A second lease can reuse the staged executable while the first one holds it open.
  const second = start(await claim(t, home), idle);
  pids.push(second.pid);
  assert.equal(second.spawnfile, child.spawnfile);

  const invalid = spawnSync(executable, ['0', 'none'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Invalid SuperPwsh Windows owner arguments/);
});

test('four slots are shared across chats and homes and a chat cannot claim twice', windows, async (t) => {
  const home = temporary(t);
  const differentHome = temporary(t);
  const owners = Array.from({ length: 4 }, () => ({ sessionId: randomUUID(), turnId: randomUUID() }));
  const leases = [];
  const trees = [];
  cleanup(t, () => gone(...trees.flatMap(({ backend, descendant }) => [backend, descendant])));
  for (const owner of owners) {
    const lease = await claim(t, home, owner);
    leases.push(lease);
    trees.push(await readTree(start(lease, spawnTree)));
  }
  assert.ok(trees.every(({ backend, descendant }) => alive(backend) && alive(descendant)));
  await assert.rejects(ownership.claimBackend(differentHome, owners[0], undefined, claimOptions(t)), { code: 'SUPERPWSH_CHAT_BUSY' });
  await assert.rejects(ownership.claimBackend(differentHome, undefined, undefined, claimOptions(t)), { code: 'SUPERPWSH_CAPACITY' });
  await leases[0].release();
  await gone(trees[0].backend, trees[0].descendant);
  assert.ok(trees.slice(1).every(({ backend, descendant }) => alive(backend) && alive(descendant)));
  await claim(t, differentHome, owners[0]);
});

test('an interrupt kills a busy tree, rejects stale claims, and preserves the next turn', windows, async (t) => {
  const home = temporary(t);
  const owner = { sessionId: randomUUID(), turnId: randomUUID() };
  runHook(home, 'UserPromptSubmit', owner);
  const first = start(await claim(t, home, owner), spawnTree);
  const { backend, descendant } = await readTree(first);
  assert.ok(alive(backend) && alive(descendant));
  runHook(home, 'Interrupt', owner);
  const closing = once(first, 'close');
  await assert.rejects(ownership.claimBackend(home, owner, undefined, claimOptions(t)), { code: 'SUPERPWSH_STALE_TURN' });
  await closing;
  await gone(backend, descendant);
  const nextOwner = { ...owner, turnId: randomUUID() };
  runHook(home, 'UserPromptSubmit', nextOwner);
  const next = start(await claim(t, home, nextOwner), spawnTree);
  const pids = await readTree(next);
  runHook(home, 'Stop', owner);
  await delay(300);
  assert.ok(alive(pids.backend) && alive(pids.descendant));
  const closed = once(next, 'close');
  runHook(home, 'SessionEnd', nextOwner, { turn_id: undefined });
  await closed;
  await gone(pids.backend, pids.descendant);
});

test('an abruptly terminated frontend leaves no backend or detached descendant', windows, async (t) => {
  const home = temporary(t);
  const owner = { sessionId: randomUUID(), turnId: randomUUID() };
  const frontendScript = `
    const api = require(${JSON.stringify(script)});
    (async () => {
      const lease = await api.claimBackend(${JSON.stringify(home)}, ${JSON.stringify(owner)}, undefined, ${JSON.stringify(claimOptions(t))});
      const child = api.ownedSpawn(process.execPath, ['-e', ${JSON.stringify(spawnTree)}], { lease });
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
    })().catch((error) => { console.error(error); process.exitCode = 1; });`;
  const frontend = spawn(process.execPath, ['-e', frontendScript], { windowsHide: true, stdio: 'pipe' });
  t.after(() => frontend.kill());
  const { backend, descendant } = await readTree(frontend);
  assert.ok(alive(backend) && alive(descendant));
  const closed = once(frontend, 'close');
  frontend.kill('SIGKILL');
  await closed;
  await gone(backend, descendant);
  await claim(t, home, owner);
});

test('slot startup aborts and the chat can reclaim immediately', windows, async (t) => {
  const home = temporary(t);
  const owner = { sessionId: randomUUID(), turnId: randomUUID() };
  const controller = new AbortController();
  const waiting = ownership.claimBackend(home, owner, controller.signal, claimOptions(t));
  controller.abort(new Error('startup canceled'));
  await assert.rejects(waiting, { message: 'startup canceled' });
  await claim(t, home, owner);
});
