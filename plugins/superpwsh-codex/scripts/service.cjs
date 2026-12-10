'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { FastshPeer } = require('./peer.cjs');

function absoluteDirectory(value, base) {
  if (value != null && typeof value !== 'string') throw new Error('cwd must be a directory path');
  let candidate = value || base;
  if (process.platform === 'win32' && /^\/[a-z]\//i.test(candidate)) {
    candidate = candidate[1] + ':' + candidate.slice(2);
  }
  if (!candidate || (!base && !path.isAbsolute(candidate))) {
    throw new Error('Specify the absolute target directory in cwd.');
  }
  const resolved = fs.realpathSync(path.resolve(base || candidate, candidate));
  if (!fs.statSync(resolved).isDirectory()) throw new Error('cwd must name an existing directory');
  return resolved;
}

function within(root, directory) {
  const relative = path.relative(root, directory);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function sessionText(block, action, id, handle) {
  if (block.type !== 'text') return block;
  const lines = block.text.split('\n');
  // A list consists entirely of server-generated rows. Start and kill have
  // a header. Read/write can begin with arbitrary stdout, including fake headers.
  if (action === 'list') {
    return { ...block, text: lines.map(line => line.startsWith(id + ' · pid ') ? handle + line.slice(id.length) : line).join('\n') };
  }
  if (['start', 'kill'].includes(action) && lines[0].startsWith('session ' + id + ' ')) {
    lines[0] = lines[0].replace(id, handle);
  }
  const last = lines.length - 1;
  if (/^\[\d+ms · session s\d+\b/.test(lines[last])) {
    lines[last] = lines[last].replace(new RegExp('\\b' + id + '\\b', 'g'), handle);
  }
  return { ...block, text: lines.join('\n') };
}

class ChatBackend {
  constructor(service, owner, root) {
    Object.assign(this, { service, owner, root });
    this.busy = 0;
    this.waiting = new Set();
    this.startController = new AbortController();
    this.generation = randomUUID();
  }

  async start() {
    const { api, home } = this.service;
    // The backend lease monitors its owner after startup. Also observe a stop
    // during a first-use download, before any Windows Job has been claimed.
    const monitor = setInterval(() => {
      try { api.assertCurrentOwner(home, this.owner); }
      catch (error) { this.startController.abort(error); }
    }, 200);
    monitor.unref();
    let executable;
    try { executable = await api.ensureRuntime(home, this.startController.signal); }
    finally { clearInterval(monitor); }
    this.startController.signal.throwIfAborted();
    if (this.retired) throw new Error('Turn ended during Fastsh setup');
    await api.assertCurrentOwner(home, this.owner);
    this.lease = await api.claimBackend(home, this.owner, this.startController.signal);
    if (this.retired) throw new Error('Turn ended during startup');
    await api.assertCurrentOwner(home, this.owner);
    if (this.retired) throw new Error('Turn ended during startup');
    const child = api.ownedSpawn(executable, ['mcp', '--root', this.root], {
      cwd: home, lease: this.lease, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    this.peer = new FastshPeer(child, () => this.close().catch(this.service.log));
    await this.peer.initialize();
    return this.peer;
  }

  close() {
    if (!this.closing) {
      this.retired = true;
      this.startController.abort(new Error('Turn ended during Fastsh setup'));
      clearTimeout(this.timer);
      this.closing = (async () => {
        // Break an in-flight handshake before waiting for start() to settle.
        if (this.peer) await this.peer.close();
        await this.starting?.catch(() => {});
        if (this.peer && !this.peer.error) await this.peer.close();
        await this.lease?.release();
        if (this.service.backends.get(this.owner.sessionId) === this) {
          this.service.backends.delete(this.owner.sessionId);
        }
      })();
    }
    return this.closing;
  }

  async call(name, args, signal) {
    const session = name === 'session';
    const startSession = session && args.action === 'start';
    if (startSession && (this.handle || this.claimingSession)) {
      throw new Error('This chat already has an interactive session. Finish it with session kill.');
    }
    if (startSession) this.claimingSession = true;
    this.busy++;
    this.waiting.add(signal);
    const abort = () => {
      if ([...this.waiting].every(pending => pending.aborted)) this.close().catch(this.service.log);
    };
    signal.addEventListener('abort', abort, { once: true });
    clearTimeout(this.timer);
    try {
      this.starting ||= this.start();
      let peer;
      try { peer = await this.starting; }
      catch (error) { await this.close(); throw error; }
      signal.throwIfAborted();
      await this.service.api.assertCurrentOwner(this.service.home, this.owner);
      if (this.retired) throw new Error('Fastsh backend has ended');
      if (session && ['read', 'write', 'kill'].includes(args.action)) {
        if (!this.handle || this.handle !== args.id) throw new Error('Interactive session ended or belongs to another chat.');
        args = { ...args, id: this.upstreamId };
      }
      const result = await peer.request('tools/call', { name, arguments: args }, signal);
      if (session && startSession && !result.isError) {
        const header = result.content?.find(x => x.type === 'text')?.text || '';
        const id = /^session (s\d+) started\b/.exec(header)?.[1];
        // An incompatible response may already own a process. Retire the Job.
        if (!id) { await this.close(); throw new Error('Unrecognized Fastsh session response'); }
        this.upstreamId = id;
        this.handle = this.generation + '.' + id;
      }
      if (session && this.handle) {
        if (!result.isError) result.content = result.content.map(block => sessionText(block, args.action, this.upstreamId, this.handle));
        if (args.action === 'kill' && !result.isError) this.handle = this.upstreamId = undefined;
      }
      return result;
    } finally {
      signal.removeEventListener('abort', abort);
      this.waiting.delete(signal);
      if (startSession) this.claimingSession = false;
      if (!session || args.action !== 'list') this.idleDeadline = Date.now() + this.service.idleMs;
      if (--this.busy === 0 && !this.retired) {
        this.timer = setTimeout(() => this.close().catch(this.service.log), Math.max(0, this.idleDeadline - Date.now()));
        this.timer.unref();
      }
    }
  }
}

class Service {
  constructor(home, api, idleMs = 60_000) {
    Object.assign(this, { home, api, idleMs });
    this.backends = new Map();
    this.log = err => process.stderr.write('SuperPwsh cleanup: ' + err.message + '\n');
  }

  async call(owner, name, input, signal) {
    if (this.closed) throw new Error('MCP connection closed');
    owner = await this.api.assertCurrentOwner(this.home, owner);
    signal.throwIfAborted();
    if (!['run', 'run_batch', 'session'].includes(name)) throw new Error('Unknown Fastsh tool');
    const args = { ...input };
    const interactive = name === 'session';
    if (interactive && !['start', 'read', 'write', 'kill', 'list'].includes(args.action)) throw new Error('Unknown session action');
    let backend = this.backends.get(owner.sessionId);
    const existingOnly = interactive && args.action !== 'start';
    const root = existingOnly ? backend?.root : absoluteDirectory(args.cwd, owner.cwd);
    if (!existingOnly) args.cwd = root;
    if (name === 'run_batch' && Array.isArray(args.jobs)) {
      args.jobs = args.jobs.map(job => {
        const directory = absoluteDirectory(job.cwd, root);
        if (!within(root, directory)) throw new Error('Batch job cwd is outside the batch root');
        return { ...job, cwd: directory };
      });
    }
    if (backend && (backend.retired || backend.root !== root || backend.owner.turnId !== owner.turnId)) {
      if (!backend.retired && backend.owner.turnId !== owner.turnId) {
        const later = Number.isSafeInteger(owner.startedAt) && Number.isSafeInteger(backend.owner.startedAt) &&
          owner.startedAt > backend.owner.startedAt;
        if (!later && !owner.confirmedTurn) throw new Error('Late or unverified turn cannot replace the active chat backend.');
      }
      if ((backend.busy || backend.handle) && !backend.retired && backend.owner.turnId === owner.turnId) {
        throw new Error('Chat backend busy in another target directory.');
      }
      await backend.close();
      return this.call(owner, name, input, signal);
    }
    if (existingOnly && !backend) {
      if (args.action === 'list') return { content: [{ type: 'text', text: 'No active sessions.' }] };
      throw new Error('Interactive session ended. Start a new session.');
    }
    if (this.closed) throw new Error('MCP connection closed');
    if (!backend) {
      backend = new ChatBackend(this, owner, root);
      this.backends.set(owner.sessionId, backend);
    }
    // A long-lived busy chat can cross the next release-check boundary.
    if (backend.peer && !(interactive && args.action === 'list')) void this.api.checkForUpdate(this.home).catch(this.log);
    return backend.call(name, args, signal);
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.backends.values()].map(backend => backend.close()));
  }
}

module.exports = { Service, absoluteDirectory };
