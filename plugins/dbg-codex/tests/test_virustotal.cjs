'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, setup } = require('../scripts/virustotal.cjs');

const launcher = path.resolve(__dirname, '../scripts/launch.cjs');
const key = 'vtai_' + 'fixture_only';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-vt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.toolshop', 'virustotal.json');
  const cli = (...args) => spawnSync(process.execPath, [launcher, ...args], {
    cwd: home, encoding: 'utf8', timeout: 8000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'alternate'),
      DBG_HOME: path.join(home, 'deployment'), CODEX_THREAD_ID: '', CODEX_SESSION_ID: '' },
  });
  const fill = () => fs.writeFileSync(setup(home), '\uFEFF' + JSON.stringify({ apiKey: key }));
  return { home, file, cli, fill };
}

test('first start is local, shared, idempotent and independent of doctor and host session', (t) => {
  const { home, file, cli, fill } = fixture(t);
  const init = cli('vt-init');
  assert.equal(init.status, 0, init.stderr);
  assert.equal(init.stdout, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { apiKey: '' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  for (const endpoint of ['virtual', 'virustotal', 'vt']) {
    const out = cli('tools', endpoint);
    assert.equal(out.status, 1);
    assert.match(JSON.parse(out.stdout).error, /apiKey/);
  }
  fill();
  const before = fs.readFileSync(file);
  assert.equal(cli('vt-init').status, 0);
  const status = cli('vt-config');
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { configured: true, file });
  assert.ok(!status.stdout.includes(key));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.ok(!fs.existsSync(path.join(home, 'deployment')));
});

test('invalid settings and missing consent never send data or leak credentials', async t => {
  const { home, file, fill } = fixture(t);
  let count = 0;
  const invoke = (tool, args) => run({ action: 'call', tool, args }, { home, fetchImpl: () => { count++; } });
  fill();
  const input = path.join(home, 'test.bin');
  fs.writeFileSync(input, 'sample');
  const alias = path.join(home, 'settings-link.json');
  fs.linkSync(file, alias);
  const blocked = await invoke('submit_local_file', { share: true, path: alias, expected_sha256: sha256(fs.readFileSync(file)) });
  assert.match(blocked.error, /credential file/);
  for (const args of [{ path: input }, { share: true, path: input, expected_sha256: '0'.repeat(64) },
    { share: true, path: file, expected_sha256: sha256(fs.readFileSync(file)) }]) {
    assert.ok((await invoke('submit_local_file', args)).isError);
  }
  fs.truncateSync(input, 32_000_001);
  assert.match((await invoke('submit_local_file', { share: true, path: input, expected_sha256: '0'.repeat(64) })).error, /32,000,000/);
  for (const tool of ['submit_url', 'submit_file', 'unknown', 'reanalyze_ip']) assert.ok((await invoke(tool, {})).isError);
  for (const bad of [key, JSON.stringify({ apiKey: 'a'.repeat(64) })]) {
    fs.writeFileSync(file, bad);
    const error = await invoke('get_domain_report', { domain: 'example.org' });
    assert.ok(error.isError && !JSON.stringify(error).includes(bad));
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  assert.equal(count, 0);
});

function remoteFixture(messages, result) {
  return async (url, options) => {
    assert.equal(url, 'https://ai.virustotal.com/mcp');
    assert.equal(options.headers['x-apikey'], key);
    assert.equal(options.redirect, 'error');
    const msg = JSON.parse(options.body);
    messages.push(msg);
    const reply = payload => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: payload });
    if (msg.method === 'initialize') {
      return new Response(reply({ protocolVersion: '2025-06-18' }), { headers: { 'mcp-session-id': 'abc' } });
    }
    assert.equal(options.headers['Mcp-Session-Id'], 'abc');
    assert.equal(options.headers['MCP-Protocol-Version'], '2025-06-18');
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return new Response(': ping\r\n\r\ndata: ' + reply(result) + '\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

test('distinct 64-bit file IDs that round to the same Number are not credential aliases', async t => {
  const { home, file, fill } = fixture(t);
  fill();
  const input = path.join(home, 'ordinary.bin');
  fs.writeFileSync(input, 'ordinary file');
  // Simulate adjacent NTFS IDs beyond the safe integer range on every test platform.
  const id = 1n << 60n;
  assert.equal(Number(id), Number(id + 1n));
  for (const [method, name, ino] of [['lstatSync', input, id], ['statSync', file, id + 1n]]) {
    const original = fs[method];
    t.mock.method(fs, method, (target, options) => {
      const stats = original(target, options);
      if (target === name) stats.ino = options?.bigint ? ino : Number(ino);
      return stats;
    });
  }
  const messages = [];
  const result = await run({ action: 'call', tool: 'get_local_file_report', args: { path: input } }, {
    home, fetchImpl: remoteFixture(messages, { content: [] }),
  });
  assert.equal(result.sha256, sha256('ordinary file'), result.error);
  assert.deepEqual(messages.at(-1).params, { name: 'get_file_report', arguments: { hash: result.sha256 } });
});

test('remote discovery, session negotiation, SSE and guarded writes', async t => {
  const { home, fill } = fixture(t);
  fill();
  const messages = [];
  const tools = ['get_file_report', 'submit_url', 'submit_file', 'unrecognized'].map(name => ({
    name, inputSchema: { type: 'object', properties: {}, required: [] },
  }));
  const result = await run({ action: 'tools' }, { home, fetchImpl: remoteFixture(messages, { tools }) });
  assert.deepEqual(result.tools.map(x => x.name), ['get_file_report', 'submit_url', 'get_local_file_report', 'submit_local_file']);
  assert.deepEqual(result.tools[1].inputSchema.required, ['share']);
  assert.deepEqual(messages.map(m => m.method), ['initialize', 'notifications/initialized', 'tools/list']);
});

test('local report sends only the digest, redacts echoed keys, and does not upload on a miss', async t => {
  const { home, fill } = fixture(t);
  fill();
  const input = path.join(home, '二进制 file.exe');
  fs.writeFileSync(input, 'private bytes');
  const messages = [];
  const out = await run({ action: 'call', tool: 'get_local_file_report', args: { path: input } }, {
    home, fetchImpl: remoteFixture(messages, { isError: true, content: [{ type: 'text', text: '404 ' + key }] }),
  });
  const hash = sha256('private bytes');
  assert.deepEqual(messages.at(-1).params, { name: 'get_file_report', arguments: { hash } });
  assert.equal(messages.length, 3);
  assert.equal(out.sha256, hash);
  assert.ok(out.isError && !JSON.stringify(out).includes(key));
  assert.ok(!JSON.stringify(messages).includes('private bytes'));
});

test('local upload sends verified bytes once and preserves recovery information', async t => {
  const { home, fill } = fixture(t);
  fill();
  const input = path.join(home, 'fixture.dll');
  const bytes = Buffer.from([0, 4, 255]);
  fs.writeFileSync(input, bytes);
  const hash = sha256(bytes);
  const request = { action: 'call', tool: 'submit_local_file', args: { path: input, share: true, expected_sha256: hash } };
  let calls = 0;
  const out = await run(request, { home, fetchImpl: async (url, opt) => {
    calls++;
    assert.equal(url, 'https://ai.virustotal.com/api/v3/submissions/' + hash);
    assert.deepEqual(opt.body, bytes);
    assert.equal(opt.headers['X-VTAI-Consent'], 'standard-v1');
    assert.equal(opt.headers['x-apikey'], key);
    assert.equal(opt.redirect, 'error');
    return new Response(JSON.stringify({ sha256: hash, status: 'submitted', analysis_id: 'abc' }), { status: 202 });
  } });
  assert.equal(out.receipt.analysis_id, 'abc');
  const timeout = await run(request, { home, fetchImpl: async () => { calls++; throw new Error(key); } });
  assert.equal(calls, 2);
  assert.ok(timeout.isError && timeout.error.includes(hash) && !timeout.error.includes(key));
  assert.match(timeout.error, /get_submission/);
  const receipt = { sha256: hash, status: 'submission_unknown', can_resubmit: false };
  for (const status of [202, 502]) {
    const uncertain = await run(request, { home, fetchImpl: async () => {
      calls++;
      const body = status === 202 ? receipt : { detail: { submission: receipt, message: 'untrusted text' } };
      return new Response(JSON.stringify(body), { status });
    } });
    assert.deepEqual(uncertain.receipt, receipt);
    assert.ok(uncertain.isError && !JSON.stringify(uncertain).includes('untrusted text'));
    assert.match(uncertain.error, /get_submission/);
  }
  assert.equal(calls, 4);
});

test('honor quota failures without automatic retries', async t => {
  const { home, fill } = fixture(t);
  fill();
  let calls = 0;
  const out = await run({ action: 'tools' }, { home, fetchImpl: async () => {
    calls++;
    return new Response(key, { status: 429, headers: { 'retry-after': '17' } });
  } });
  assert.equal(calls, 1);
  assert.ok(out.isError && !out.error.includes(key));
  assert.match(out.error, /429.*17/);
});
