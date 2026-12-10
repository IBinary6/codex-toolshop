'use strict';

const { spawn } = require('node:child_process');
const files = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const catalog = require('./catalog.json');
const { FastshPeer } = require('./peer.cjs');
const { sharedRuntime } = require('./shared-runtime.cjs');

function schemaContract(value) {
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === 'string') ? [...value].sort() : value.map(schemaContract);
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => !(typeof item === 'string' && ['description', 'title', '$schema'].includes(key)))
    .map(([key, item]) => [key, schemaContract(item)]));
}

function schemaObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compatibleSchemaMap(expected, actual) {
  if (actual === undefined) return expected === undefined;
  return schemaObject(actual) && Object.entries(expected || {}).every(([name, schema]) =>
    Object.hasOwn(actual, name) && compatibleSchema(schema, actual[name]));
}

function compatibleSchema(expected, actual) {
  if (!schemaObject(actual)) return false;
  const { properties, $defs, items, required = [], ...constraints } = expected;
  const {
    properties: nextProperties, $defs: nextDefs, items: nextItems,
    required: nextRequired = [], ...nextConstraints
  } = actual;
  // An update may add optional fields and definitions, while each advertised
  // parameter keeps the same validation rules, including array item schemas.
  return Array.isArray(nextRequired) && new Set(nextRequired).size === nextRequired.length &&
    nextRequired.every((name) => required.includes(name)) &&
    isDeepStrictEqual(schemaContract(constraints), schemaContract(nextConstraints)) &&
    compatibleSchemaMap(properties, nextProperties) && compatibleSchemaMap($defs, nextDefs) &&
    (items === undefined ? nextItems === undefined : compatibleSchema(items, nextItems));
}

function checkCatalog(list) {
  if (!Array.isArray(list) || !catalog.every((expected) => {
    const matching = list.filter((tool) => tool?.name === expected.name);
    return matching.length === 1 && compatibleSchema(expected.inputSchema, matching[0].inputSchema);
  })) throw new Error('Fastsh returned an incompatible MCP tool catalog');
}

async function probeMcp(child, executable, cwd, expectedVersion, budgetMs, signal) {
  const peer = new FastshPeer(child, () => {});
  let bytesRead = 0;
  child.stdout.on('data', (chunk) => {
    bytesRead += chunk.length;
    if (bytesRead > 1024 * 1024) peer.fail(new Error('Fastsh MCP validation output exceeds its size limit'));
  });
  const timer = setTimeout(() => peer.fail(new Error('Fastsh MCP validation timed out')), budgetMs);
  const abort = () => peer.fail(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const check = async (name, args, ...markers) => {
    const result = await peer.request('tools/call', { name, arguments: { ...args, cwd } });
    const output = result.content?.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
    if (result.isError || !output || !markers.every((marker) => output.includes(marker))) {
      throw new Error(`Fastsh MCP ${name} fixture did not return the expected result`);
    }
    return output;
  };
  try {
    signal?.throwIfAborted();
    await peer.initialize();
    checkCatalog((await peer.request('tools/list', {})).tools);
    const versionText = await check('run', {
      cmd: `"${executable.replaceAll('\\', '/')}" --version`,
      timeout_ms: 4000,
    });
    if (versionText.split(/\r?\n/, 1)[0] !== `fastsh ${expectedVersion.slice(1)}`) {
      throw new Error(`Fastsh executable did not report release ${expectedVersion}`);
    }
    await check('run', { cmd: 'cat first.txt' }, 'superpwsh-fixture-first');
    await check('run_batch', { cmds: ['cat first.txt', 'cat second.txt'] }, 'superpwsh-fixture-first', 'superpwsh-fixture-second');
    const started = await check('session', {
      action: 'start',
      cmd: `"${process.execPath.replaceAll('\\', '/')}" session.cjs`,
      wait_for: 'superpwsh-session-ready',
      timeout_ms: 4000,
    }, 'superpwsh-session-ready');
    const id = /^session ([a-zA-Z0-9_-]+) started \(pid \d+\)/m.exec(started)?.[1];
    if (!id) throw new Error('Fastsh did not return a valid fixture session ID');
    await check('session', { action: 'kill', id }, `session ${id}`, 'killed');
    await check('session', { action: 'list' }, 'no active sessions');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function validateCandidate(executable, fixture, home, deadline, version, signal, ownership = require('./ownership.cjs')) {
  signal?.throwIfAborted();
  await Promise.all([
    files.writeFile(path.join(fixture, 'first.txt'), 'superpwsh-fixture-first\n'),
    files.writeFile(path.join(fixture, 'second.txt'), 'superpwsh-fixture-second\n'),
    files.writeFile(path.join(fixture, 'session.cjs'), "console.log('superpwsh-session-ready'); setTimeout(Math.random, 15000);\n"),
  ]);
  const isolated = {
    HOME: fixture, USERPROFILE: fixture, LOCALAPPDATA: fixture, APPDATA: fixture, TMP: fixture, TEMP: fixture,
    FASTSH_ROOT: fixture,
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !Object.hasOwn(isolated, key.toUpperCase()) && !/^FASTSH_|^NODE_OPTIONS$/i.test(key)));
  signal?.throwIfAborted();
  const lease = await ownership.claimBackend(home, undefined, signal);
  if (!lease) throw new Error('No Fastsh backend slot is available for validation');
  try {
    signal?.throwIfAborted();
    const timeout = Math.min(12000, deadline - Date.now());
    if (timeout <= 0) throw new Error('Fastsh validation time budget exhausted');
    const child = ownership.ownedSpawn(executable, ['mcp', '--root', fixture], { cwd: fixture, env: { ...env, ...isolated }, lease });
    await probeMcp(child, executable, fixture, version, timeout, signal);
  } finally {
    // The lease owns the Job Object, including any fixture session left after an MCP failure.
    await lease.release();
  }
}

function startUpdate(home, localAppData) {
  const child = spawn(process.execPath, [__filename, '--update', home], {
    cwd: home, env: { ...process.env, LOCALAPPDATA: localAppData }, detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
}

function createRuntimeManager(options = {}) {
  return sharedRuntime({ validate: validateCandidate, schedule: startUpdate, ...options });
}

const manager = createRuntimeManager();
module.exports = { ensureRuntime: manager.ensureRuntime, checkForUpdate: manager.checkForUpdate, createRuntimeManager, validateCandidate };

if (require.main === module && process.argv[2] === '--update' && process.argv[3]) {
  manager.refresh(process.argv[3], true).catch(() => { process.exitCode = 1; });
}
