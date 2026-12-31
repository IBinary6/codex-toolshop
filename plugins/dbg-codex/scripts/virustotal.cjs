'use strict';

// One user-owned credential for all three Dbg hosts. Neither the plugin cache
// nor the current project is a configuration source.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { version } = require('../package.json');

const ORIGIN = 'https://ai.virustotal.com';
const MAX_UPLOAD = 32_000_000;
const MAX_RESPONSE = 8 * 1024 * 1024;
const READS = new Set(['get_file_report', 'get_url_report', 'get_domain_report', 'get_ip_report',
  'get_submission', 'get_analysis']);
const WRITES = new Set(['submit_url', 'reanalyze_domain', 'reanalyze_ip']);
const consent = { type: 'boolean', const: true, description: 'Only with explicit authorization for standard public sharing.' };
const localPath = { type: 'string', description: 'Absolute path to a regular local file.' };
const localTools = [
  {
    name: 'get_local_file_report',
    description: 'Hash a file locally and query its existing report. Sends only SHA-256.',
    inputSchema: { type: 'object', properties: { path: localPath }, required: ['path'], additionalProperties: false },
  },
  {
    name: 'submit_local_file',
    description: 'Submit a verified file for standard sharing (32,000,000 bytes maximum). Never retry an uncertain upload.',
    inputSchema: { type: 'object', properties: {
      path: localPath, expected_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, share: consent,
    }, required: ['path', 'expected_sha256', 'share'], additionalProperties: false },
  },
];

class VtError extends Error {}

function setup(home = os.homedir()) {
  const dir = path.join(home, '.toolshop');
  const file = path.join(dir, 'virustotal.json');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error();
    try {
      fs.writeFileSync(file, '{\n  "apiKey": ""\n}\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) throw new Error();
    return file;
  } catch {
    throw new VtError('Cannot create or open the private VirusTotal configuration at ' + file);
  }
}

function readToken(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const key = cfg.apiKey.trim();
    if (key === '' || /^vtai_[A-Za-z0-9_-]{1,507}$/.test(key)) return key;
  } catch {}
  throw new VtError('Check JSON and apiKey in ' + file + '. Use a VTAI Agent Token.');
}

// Streamable HTTP can return JSON or an SSE stream that stays open past the reply.
async function readReply(response, id) {
  if (!response.body) throw new VtError('VirusTotal returned no response body.');
  const stream = response.headers.get('content-type')?.includes('text/event-stream');
  const decoder = new TextDecoder();
  let buffer = '', size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) throw new VtError('VirusTotal response exceeded 8 MiB.');
      buffer += decoder.decode(value, { stream: true });
      if (!stream) continue;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === id) return message;
      }
    }
    if (!stream) return JSON.parse(buffer + decoder.decode());
    throw new VtError('VirusTotal closed the stream before replying.');
  } finally { await reader.cancel().catch(() => {}); }
}

async function post(fetchImpl, route, headers, body, signal) {
  const response = await fetchImpl(ORIGIN + route, { method: 'POST', redirect: 'error', headers, body, signal });
  if (response.ok) return response;
  const retry = response.headers.get('retry-after');
  const hint = response.status === 429 && /^\d+$/.test(retry) ? ' Retry after ' + retry + ' seconds.' : '';
  const error = new VtError('VirusTotal HTTP ' + response.status + '.' + hint);
  if (route.startsWith('/api/v3/submissions/')) {
    // Some upload failures include a recoverable receipt. Never echo the raw error body.
    const detail = (await readReply(response).catch(() => null))?.detail;
    error.submission = detail?.submission;
  } else {
    await response.body?.cancel().catch(() => {});
  }
  throw error;
}

// The command owns one short-lived connection. No automatic replay of submissions.
async function remote(fetchImpl, key, method, params, signal) {
  const headers = { 'x-apikey': key, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const rpc = async (id, name, args) => {
    const response = await post(fetchImpl, '/mcp', { ...headers },
      JSON.stringify({ jsonrpc: '2.0', id, method: name, params: args }), signal);
    if (id === undefined) return response.body?.cancel();
    const msg = await readReply(response, id);
    if (msg.id !== id || msg.jsonrpc !== '2.0' || !msg.result || msg.error) {
      throw new VtError('VirusTotal MCP request failed: ' + name);
    }
    const session = response.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    return msg.result;
  };
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'toolshop-dbg', version },
  });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(init.protocolVersion)) throw new VtError('Invalid MCP handshake.');
  headers['MCP-Protocol-Version'] = init.protocolVersion;
  await rpc(undefined, 'notifications/initialized', {});
  return rpc(2, method, params);
}

function localFile(args, config) {
  const name = args.path;
  if (typeof name !== 'string' || !path.isAbsolute(name)) throw new VtError('Use an absolute local file path.');
  // Native file IDs can exceed Number.MAX_SAFE_INTEGER, notably on NTFS.
  const info = fs.lstatSync(name, { bigint: true });
  const secret = fs.statSync(config, { bigint: true });
  if (!info.isFile() || (info.dev === secret.dev && info.ino === secret.ino)) {
    throw new VtError('Choose a regular file other than the credential file.');
  }
  return info;
}

async function submitFile(args, config, fetchImpl, key, signal) {
  if (args.share !== true || typeof args.expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(args.expected_sha256)) {
    throw new VtError('Explicit sharing authorization and expected_sha256 are required.');
  }
  const { size } = localFile(args, config);
  if (size === 0n || size > BigInt(MAX_UPLOAD)) throw new VtError('Upload requires 1 to 32,000,000 bytes.');
  const bytes = fs.readFileSync(args.path);
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (BigInt(bytes.length) !== size || hash !== args.expected_sha256) throw new VtError('File changed or SHA-256 mismatch.');
  const recover = 'Do not resend. Recover with get_submission and sha256 ' + hash;
  try {
    const response = await post(fetchImpl, '/api/v3/submissions/' + hash, {
      'x-apikey': key, 'Content-Type': 'application/octet-stream', 'X-VTAI-Consent': 'standard-v1',
    }, bytes, signal);
    const receipt = await readReply(response);
    if (receipt.sha256 !== hash || !['exists', 'submitted', 'submission_unknown'].includes(receipt.status)) {
      throw new VtError('Invalid submission receipt.');
    }
    if (receipt.status === 'submission_unknown') return { sha256: hash, receipt, isError: true, error: recover };
    return { sha256: hash, receipt, isError: false };
  } catch (error) {
    const reason = error instanceof VtError ? error.message : 'Upload outcome uncertain.';
    const receipt = error.submission?.sha256 === hash ? error.submission : undefined;
    return { sha256: hash, receipt, isError: true, error: reason + ' ' + recover };
  }
}

async function execute(request, config, key, fetchImpl) {
  const signal = AbortSignal.timeout(150000);
  const mcp = (method, params) => remote(fetchImpl, key, method, params, signal);
  if (request.action === 'tools') {
    const { tools } = await mcp('tools/list', {});
    const catalog = tools.filter(t => READS.has(t.name) || WRITES.has(t.name));
    for (const t of catalog.filter(t => WRITES.has(t.name))) {
      t.inputSchema.properties = { ...t.inputSchema.properties, share: consent };
      t.inputSchema.required = [...(t.inputSchema.required || []), 'share'];
    }
    return { tools: [...catalog, ...localTools] };
  }
  const { tool, args } = request;
  if (tool === 'submit_local_file') return submitFile(args, config, fetchImpl, key, signal);
  if (tool === 'get_local_file_report') {
    localFile(args, config);
    const digest = createHash('sha256');
    for await (const chunk of fs.createReadStream(args.path)) digest.update(chunk);
    const hash = digest.digest('hex');
    const result = await mcp('tools/call', { name: 'get_file_report', arguments: { hash } });
    return { ...result, sha256: hash };
  }
  if (!READS.has(tool) && !WRITES.has(tool)) throw new VtError('Unknown VirusTotal tool.');
  const { share, ...input } = args;
  if (WRITES.has(tool) && share !== true) throw new VtError('Explicit standard-sharing authorization is required.');
  return mcp('tools/call', { name: tool, arguments: input });
}

async function run(request, { home, fetchImpl = globalThis.fetch } = {}) {
  let key = '';
  try {
    const file = setup(home);
    key = readToken(file);
    if (request.action === 'vt-config') return { file, configured: Boolean(key) };
    if (!key) throw new VtError('Set apiKey to a VTAI Agent Token in ' + file);
    const result = await execute(request, file, key, fetchImpl);
    return JSON.parse(JSON.stringify(result).replaceAll(key, '[redacted]'));
  } catch (error) {
    const text = error instanceof VtError ? error.message : 'VirusTotal request failed. Check the file, network and service.';
    return { isError: true, error: key ? text.replaceAll(key, '[redacted]') : text };
  }
}

module.exports = { setup, run };
