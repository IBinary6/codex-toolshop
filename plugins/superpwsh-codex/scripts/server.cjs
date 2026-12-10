'use strict';

const readline = require('node:readline');
const fs = require('node:fs');
const catalog = require('./catalog.json');
const { version } = require('../.codex-plugin/plugin.json');
const { Service } = require('./service.cjs');

const instructions = [
  'Use run for a single Windows command and run_batch for related commands with an explicit absolute target cwd.',
  'Use session only for short cross-call interaction. One per chat. Keep and pass the complete returned session ID.',
  'Use the host shell for PowerShell syntax, privilege elevation, operations needing host sandboxing or shell approval.',
  'For indexed repository text use tgrep when available. Use SuperPwsh for live text, log and JSON processing or batch file reads.',
  'For calls or impact query CodeMap with the actual worktree. For definitions and references activate that project in Serena.',
  'Pass the repository path, candidate file, line and symbol between tools; a text match alone does not establish a code relationship.',
  'Without those plugins inspect source directly. Agent Dispatch owns delegation; batches execute commands in this chat.'
].join(' ');

const tools = catalog.map(tool => ({
  ...tool, description: tool.description + ' ' + ({
    run: 'Use the actual target cwd. Prefer available tgrep for indexed repository search; confirm semantic relationships with CodeMap or Serena.',
    run_batch: 'Set the absolute target cwd. Batch in this chat. Preserve file, line and symbol for semantic follow-up.',
    session: 'At most one interactive session per chat. After 60 seconds idle the session and its ID expire.'
  })[tool.name]
}));

async function serve(api, input = process.stdin, output = process.stdout) {
  const home = api.dataHome();
  fs.mkdirSync(home, { recursive: true });
  // Codex starts plugin stdio in its replaceable cache. Release the directory immediately.
  process.chdir(home);
  const service = new Service(home, api);
  const requests = new Map();
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let closing = false;
  function send(message) {
    if (!closing && !output.destroyed) output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function receive(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return send({ id: msg?.id ?? null, error: { code: -32600, message: 'Invalid MCP request' } });
    }
    const { id, method, params } = msg;
    if (id === undefined) {
      if (method === 'notifications/cancelled') requests.get(params?.requestId)?.abort();
      return;
    }
    if (requests.has(id)) return send({ id, error: { code: -32600, message: 'Duplicate request ID' } });
    if (method === 'initialize') {
      const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return send({ id, result: {
        protocolVersion: supported.includes(params?.protocolVersion) ? params.protocolVersion : supported[0],
        serverInfo: { name: 'SuperPwsh', version }, capabilities: { tools: {} }, instructions
      } });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools } });
    if (method !== 'tools/call') return send({ id, error: { code: -32601, message: 'Unsupported method' } });
    const controller = new AbortController();
    requests.set(id, controller);
    try {
      if (process.platform !== 'win32') throw new Error('Fastsh requires Windows x64 or ARM64.');
      const owner = api.ownerFromMeta(params?._meta);
      if (!owner) throw new Error('This operation requires Codex thread and turn metadata. Use the tool from an active chat.');
      const result = await service.call(owner, params.name, params.arguments, controller.signal);
      if (!controller.signal.aborted) send({ id, result });
    } catch (error) {
      if (!controller.signal.aborted) send({ id, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
    } finally { requests.delete(id); }
  }
  async function close() {
    if (closing) return;
    closing = true;
    for (const controller of requests.values()) controller.abort();
    lines.close();
    await service.close();
  }
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { send({ id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
    receive(message).catch(() => close());
  });
  for (const source of [input, output]) source.once('error', () => lines.close());
  const stop = () => { input.destroy(); lines.close(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try { await new Promise(resolve => lines.once('close', resolve)); }
  finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await close();
  }
}

if (require.main === module) {
  const api = { ...require('./ownership.cjs'), ...require('./runtime.cjs') };
  serve(api).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}
module.exports = { serve, instructions, tools };
