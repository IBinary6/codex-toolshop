'use strict';

const readline = require('node:readline');
const { version } = require('../.codex-plugin/plugin.json');

// One upstream stdio connection. Keep a cancelled request occupied until Fastsh
// confirms completion, or discard the entire owned tree if it stops responding.
class FastshPeer {
  constructor(child, onFailure) {
    this.child = child;
    this.next = 0;
    this.pending = new Map();
    this.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.closed = new Promise(resolve => child.once('close', resolve));
    this.lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        const request = this.pending.get(message.id);
        if (!request) return;
        if (message.error) request.reject(new Error(message.error.message));
        else if ('result' in message) request.resolve(message.result);
      } catch { this.fail(new Error('Invalid JSON from Fastsh')); }
    });
    this.fail = error => {
      if (this.error) return;
      this.error = error;
      for (const request of this.pending.values()) request.reject(error);
      onFailure(error);
    };
    child.stderr.resume();
    child.on('error', this.fail);
    child.stdin.on('error', this.fail);
    child.stdout.on('error', this.fail);
    child.once('close', () => this.fail(new Error('Fastsh connection closed')));
  }

  send(message) {
    if (this.error) throw this.error;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  async request(method, params, signal, timeout = 250_000) {
    signal?.throwIfAborted();
    if (this.error) throw this.error;
    const id = ++this.next;
    let timer, cancelTimer;
    const abort = () => {
      try { this.send({ method: 'notifications/cancelled', params: { requestId: id } }); } catch {}
      cancelTimer = setTimeout(() => this.fail(new Error('Fastsh did not acknowledge cancellation')), 1500);
    };
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => this.fail(new Error('Fastsh request timed out')), timeout);
        this.send({ id, method, params });
      });
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
      clearTimeout(cancelTimer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async initialize() {
    const reply = await this.request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'superpwsh-codex', version }
    }, undefined, 15_000);
    if (!reply?.capabilities?.tools) throw new Error('Fastsh did not negotiate MCP tools');
    this.send({ method: 'notifications/initialized' });
  }

  async close() {
    this.lines.close();
    this.child.stdin.end();
    if (this.child.exitCode == null && this.child.signalCode == null) this.child.kill();
    await this.closed;
  }
}

module.exports = { FastshPeer };
