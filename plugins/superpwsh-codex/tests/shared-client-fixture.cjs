'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { upstream, latestUrl } = require('./release-fixture.cjs');
const catalog = require('../scripts/catalog.json');

function backend(executable, incompatible) {
  const version = /Fastsh fixture (v[\d.]+)/.exec(fs.readFileSync(executable).toString())[1];
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} } };
    } else if (method === 'tools/list') {
      const tools = structuredClone(catalog);
      if (version === incompatible) tools[0].inputSchema.properties.cmd.type = 'integer';
      result = { tools };
    } else {
      const { name, arguments: args } = params;
      const read = (command) => fs.readFileSync(path.join(args.cwd, command.slice(4)), 'utf8').trim();
      let message;
      if (name === 'run' && args.cmd === 'identify-fixture') {
        message = JSON.stringify({ executable, version, pid: process.pid });
      } else if (name === 'run') {
        message = args.cmd.endsWith(' --version') ? `fastsh ${version.slice(1)}` : read(args.cmd);
      } else if (name === 'run_batch') {
        message = args.cmds.map(read).join('\n');
      } else {
        message = {
          start: 'session s1 started (pid 1234)\nsuperpwsh-session-ready',
          kill: 'session s1 (pid 1234) killed',
          list: 'no active sessions',
        }[args.action];
      }
      assert.equal(typeof message, 'string');
      result = { content: [{ type: 'text', text: message }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  });
}

async function frontend(controlFile, incompatible) {
  const { serve } = require('../scripts/server.cjs');
  const { createRuntimeManager, validateCandidate } = require('../scripts/runtime.cjs');
  const home = process.env.SUPERPWSH_HOME;
  const logFile = path.join(path.dirname(controlFile), 'events.jsonl');
  const control = () => JSON.parse(fs.readFileSync(controlFile, 'utf8'));
  const log = (data) => fs.appendFileSync(logFile, JSON.stringify({ ...data, pid: process.pid, home }) + '\n');
  const pinned = upstream('v1.4.2');
  const ownership = {
    ownerFromMeta: ({ turnId, cwd }) => ({ sessionId: 'fixture-chat', turnId, cwd, confirmedTurn: true }),
    assertCurrentOwner: (_home, owner) => owner,
    async claimBackend(_home, owner) {
      const lease = {
        validating: !owner,
        async release() {
          if (!lease.child) return;
          if (lease.child.exitCode === null && lease.child.signalCode === null) lease.child.kill();
          await lease.closed;
        },
      };
      return lease;
    },
    ownedSpawn(executable, args, options) {
      assert.deepEqual(args.slice(0, 2), ['mcp', '--root']);
      log({ type: options.lease.validating ? 'validate' : 'spawn', executable });
      const child = spawn(process.execPath, [__filename, 'backend', executable, incompatible], {
        cwd: options.cwd, env: options.env, stdio: 'pipe', windowsHide: true,
      });
      options.lease.child = child;
      options.lease.closed = new Promise((resolve) => child.once('close', resolve));
      return child;
    },
  };
  const manager = createRuntimeManager({
    arch: 'x64', localAppData: process.env.LOCALAPPDATA, baselineAsset: pinned.pin,
    now: () => control().now,
    request: async (url, _limit, _deadline, signal) => {
      log({ type: 'request', url });
      const { gate, latest, offline } = control();
      while (gate && url === latestUrl && !fs.existsSync(gate)) await delay(10, undefined, { signal });
      if (offline) throw new Error('mock release unavailable');
      return (upstream(latest).responses.get(url) || pinned.responses.get(url))();
    },
    validate: (...args) => validateCandidate(...args, ownership),
    schedule: (clientHome) => {
      manager.refresh(clientHome, true).catch((error) => log({ type: 'error', message: error.message }));
    },
  });
  await serve({
    ...ownership,
    dataHome: () => home,
    checkForUpdate: manager.checkForUpdate,
    ensureRuntime(clientHome, signal) {
      log({ type: 'ensure' });
      return manager.ensureRuntime(clientHome, signal);
    },
  });
}

const [, , mode, location, incompatible = ''] = process.argv;
if (mode === 'backend') backend(location, incompatible);
else frontend(location, incompatible).catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
