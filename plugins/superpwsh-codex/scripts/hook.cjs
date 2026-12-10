'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataHome, recordLifecycle } = require('./ownership.cjs');

async function main() {
  if (process.platform !== 'win32') return;
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('Lifecycle event is too large.');
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  recordLifecycle(dataHome(), event);
}

main().catch(() => {
  // Keep a single bounded diagnostic without copying the hook input or interrupting the chat.
  try {
    const home = dataHome();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'lifecycle-error.json'), JSON.stringify({
      at: new Date().toISOString(), error: 'SuperPwsh could not record the Codex lifecycle event.',
    }));
  } catch {}
});
