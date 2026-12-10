'use strict';
const readline = require('node:readline');
const lines = readline.createInterface({ input: process.stdin });
let sequence = 0;
lines.on('line', line => {
  const { id, params, method } = JSON.parse(line);
  const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  if (method === 'initialize') return send({ capabilities: { tools: {} } });
  if (method !== 'tools/call') return;
  const args = params.arguments;
  let text = args.cmd || args.id || '';
  if (args.action === 'start') text = 'session s' + (++sequence) + ' started (pid 123)';
  if (args.action === 'kill') text = 'session ' + args.id + ' (pid 123) killed';
  if (args.action === 'read') text = 'session s1 application output\n[0ms · session s1 · running]';
  setTimeout(() => send({ content: [{ type: 'text', text }] }), args.cmd === 'slow' ? 150 : 1);
});
