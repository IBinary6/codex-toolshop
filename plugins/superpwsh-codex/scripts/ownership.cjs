'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const META_KEY = 'x-codex-turn-metadata';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HELPER_START_MS = 20_000;
const HELPER_EXIT_DRAIN_MS = 100;
const HELPER_STAGE = /^SUPERPWSH_OWNER_STAGE (helper-entry|job-assigned|ready-sent)$/;
const BUNDLED_HELPER = path.join(__dirname, '..', 'libexec', 'JobOwner.exe');
const LIFECYCLE_POLL_MS = 200;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const validId = (value) => typeof value === 'string' && ID.test(value);
const absolute = (value) => typeof value === 'string' && path.isAbsolute(value);
const activeLeases = new WeakMap();

function dataHome() {
  const configured = process.env.SUPERPWSH_HOME;
  if (configured) {
    if (!absolute(configured)) throw new Error('SUPERPWSH_HOME must be an absolute path.');
    return configured;
  }
  return path.join(process.env.LOCALAPPDATA || os.homedir(), 'superpwsh-codex');
}

function ownerFromMeta(meta) {
  let info = meta?.[META_KEY];
  if (typeof info === 'string') {
    try { info = JSON.parse(info); } catch { return null; }
  }
  if (!validId(info?.thread_id) || !validId(info?.turn_id)) return null;
  const owner = { sessionId: info.thread_id, turnId: info.turn_id };
  if (Number.isSafeInteger(info.turn_started_at_unix_ms) && info.turn_started_at_unix_ms > 0) {
    owner.startedAt = info.turn_started_at_unix_ms;
  }
  return owner;
}

function eventDirectory(home, sessionId) {
  return path.join(home, 'lifecycle', hash(sessionId));
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function replaceJson(file, value) {
  const temporary = path.join(path.dirname(file), randomUUID() + '.tmp');
  fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' });
  try { fs.renameSync(temporary, file); } finally { fs.rmSync(temporary, { force: true }); }
}

function stoppedFile(directory, turnId) {
  return path.join(directory, `stopped-${hash(turnId)}`);
}

function markStopped(directory, turnId) {
  try { fs.writeFileSync(stoppedFile(directory, turnId), '', { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

function recordLifecycle(home, event) {
  const name = event?.hook_event_name;
  const starts = name === 'UserPromptSubmit' || name === 'SubagentStart';
  const startSession = name === 'SessionStart';
  const endSession = name === 'SessionEnd';
  if (!starts && !startSession && !endSession && !['Stop', 'Interrupt', 'SubagentStop'].includes(name)) return;
  const sessionId = event.agent_id ?? event.session_id;
  const turnId = event.turn_id;
  if (!validId(sessionId) || (!startSession && !endSession && !validId(turnId))) return;
  if ((name === 'SubagentStart' || name === 'SubagentStop') && !validId(event.agent_id)) return;
  const directory = eventDirectory(home, sessionId);
  fs.mkdirSync(directory, { recursive: true });
  const latestFile = path.join(directory, 'latest.json');
  if (starts) {
    const existing = readJson(latestFile);
    if (existing?.turnId === turnId || fs.existsSync(stoppedFile(directory, turnId))) return;
    // A new turn also fences the previous open turn if its stop hook did not run.
    if (existing) markStopped(directory, existing.turnId);
    replaceJson(latestFile, { turnId, at: Date.now(), cwd: absolute(event.cwd) ? event.cwd : undefined });
  } else if (startSession) {
    if (absolute(event.cwd)) replaceJson(path.join(directory, 'opened.json'), { at: Date.now(), cwd: event.cwd });
  } else if (endSession) {
    replaceJson(path.join(directory, 'ended.json'), { at: Date.now() });
  } else {
    markStopped(directory, turnId);
  }
}

function ownershipError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function staleTurn() {
  return ownershipError('SUPERPWSH_STALE_TURN', 'The SuperPwsh owner turn has ended.');
}

function assertCurrentOwner(home, owner) {
  if (!validId(owner?.sessionId) || !validId(owner?.turnId)) {
    throw ownershipError('SUPERPWSH_MISSING_OWNER', 'The Codex host did not provide the SuperPwsh chat and turn identities.');
  }
  const directory = eventDirectory(home, owner.sessionId);
  const latest = readJson(path.join(directory, 'latest.json'));
  const ended = readJson(path.join(directory, 'ended.json'));
  const matches = latest?.turnId === owner.turnId;
  if (fs.existsSync(stoppedFile(directory, owner.turnId))) throw staleTurn();
  const at = matches ? latest.at : owner.startedAt;
  if (ended && (!at || at <= ended.at)) throw staleTurn();
  if (latest && !matches && (!at || at <= latest.at) && !fs.existsSync(stoppedFile(directory, latest.turnId))) {
    throw staleTurn();
  }
  if (matches) return { ...owner, cwd: latest.cwd, confirmedTurn: true };
  const opened = at && readJson(path.join(directory, 'opened.json'));
  return opened && at >= opened.at ? { ...owner, cwd: opened.cwd } : owner;
}

function imageMatches(file, image) {
  try { return fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(image); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

function prepareHelper(home) {
  let image;
  try { image = fs.readFileSync(BUNDLED_HELPER); }
  catch (error) {
    throw ownershipError('SUPERPWSH_MISSING_HELPER', `Could not read the bundled SuperPwsh Windows owner (${error.code}).`);
  }
  const sha256 = hash(image);
  const directory = path.join(home, 'helper', sha256);
  const executable = path.join(directory, 'JobOwner.exe');
  if (!imageMatches(executable, image)) {
    fs.mkdirSync(directory, { recursive: true });
    const staging = path.join(directory, randomUUID() + '.tmp');
    try {
      fs.writeFileSync(staging, image, { flag: 'wx' });
      try { fs.renameSync(staging, executable); }
      catch (error) {
        // Another frontend may publish and open the same image first.
        if (!imageMatches(executable, image)) throw error;
      }
      if (!imageMatches(executable, image)) throw new Error('The staged SuperPwsh Windows owner does not match the bundled image.');
    } finally { fs.rmSync(staging, { force: true }); }
  }
  return { executable, sha256 };
}

function readClaim(child, signal, sha256) {
  return new Promise((resolve, reject) => {
    let line = '';
    let stage = 'spawn-pending';
    let stderr = '';
    let diagnostic = '';
    let ready = false;
    let settled = false;
    let exitTimer;
    const problem = (message) => new Error(
      `${message} (stage=${stage}, exitCode=${child.exitCode}, signalCode=${child.signalCode}, helperSha256=${sha256}).` +
      (diagnostic.trim() ? ` ${diagnostic.trim()}` : '')
    );
    const timer = setTimeout(() => finish(problem('The SuperPwsh Windows owner did not start in time')), HELPER_START_MS);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      child.stdout.off('readable', read);
      child.stderr.off('data', log);
      child.off('spawn', spawned);
      child.off('exit', exited);
      child.off('close', closed);
      child.off('error', failed);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    };
    const log = (chunk) => {
      const lines = (stderr + chunk.toString()).split('\n');
      stderr = lines.pop().slice(-1024);
      for (const value of lines) {
        const marker = HELPER_STAGE.exec(value.trim());
        if (marker) stage = marker[1];
        else if (diagnostic.length < 1024) diagnostic += (value + '\n').slice(0, 1024 - diagnostic.length);
      }
      if (ready && stage === 'ready-sent') finish(null, 'READY');
    };
    const spawned = () => { if (stage === 'spawn-pending') stage = 'process-started'; };
    const exited = () => {
      read();
      // The process can exit before the final status has been delivered by the pipe.
      if (!settled) exitTimer = setTimeout(closed, HELPER_EXIT_DRAIN_MS);
    };
    const closed = () => {
      read();
      finish(problem('Could not claim a SuperPwsh Windows owner'));
    };
    const failed = () => finish(problem('Could not start the SuperPwsh Windows owner'));
    const abort = () => finish(signal.reason);
    const read = () => {
      let byte;
      while ((byte = child.stdout.read(1)) !== null) {
        if (byte[0] === 10) {
          const result = line.trim();
          if (result !== 'READY' || stage === 'ready-sent') finish(null, result);
          else ready = true;
          return;
        }
        line += String.fromCharCode(byte[0]);
        if (line.length > 64) { failed(); return; }
      }
    };
    child.stdout.on('readable', read);
    child.stderr.on('data', log);
    child.once('spawn', spawned);
    child.once('exit', exited);
    child.once('close', closed);
    child.once('error', failed);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function claimBackend(home, owner, signal, options = {}) {
  signal?.throwIfAborted();
  if (process.platform !== 'win32') throw new Error('SuperPwsh process ownership requires Windows.');
  if (!absolute(home)) throw new Error('The SuperPwsh data directory must be an absolute path.');
  if (owner !== undefined) owner = assertCurrentOwner(home, owner);
  // Fixtures exercise the real kernel limit without occupying a live user's slots.
  const { testNamespace } = options;
  if (testNamespace !== undefined && (typeof testNamespace !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(testNamespace))) {
    throw new Error('Invalid SuperPwsh test namespace.');
  }
  const { executable, sha256 } = prepareHelper(home);
  const args = [String(process.pid), owner ? hash(owner.sessionId) : 'none'];
  if (testNamespace) args.push(testNamespace);
  const child = spawn(executable, args, { cwd: home, windowsHide: true, stdio: 'pipe' });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const closed = new Promise((resolve) => child.once('close', resolve));
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', () => { if (!child.pid) resolve(); });
  });
  let releasing;
  let poll;
  const lease = {
    release() {
      if (!releasing) {
        clearInterval(poll);
        child.kill();
        releasing = exited.then(() => {
          // Stop waiting for inherited pipe handles once the actual owner is gone.
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          return closed;
        });
      }
      return releasing;
    },
  };
  child.once('exit', () => clearInterval(poll));
  try {
    const result = await readClaim(child, signal, sha256);
    signal?.throwIfAborted();
    if (result === 'CHAT_BUSY') throw ownershipError('SUPERPWSH_CHAT_BUSY', 'This chat already owns a SuperPwsh backend.');
    if (result === 'CAPACITY') throw ownershipError('SUPERPWSH_CAPACITY', 'All four SuperPwsh backend slots for this Windows user are in use.');
    if (result !== 'READY') throw new Error('The SuperPwsh Windows owner did not acknowledge the lease.');
    if (owner) {
      assertCurrentOwner(home, owner);
      poll = setInterval(() => {
        try { assertCurrentOwner(home, owner); } catch { void lease.release(); }
      }, LIFECYCLE_POLL_MS);
      poll.unref();
    }
    activeLeases.set(lease, {
      child, home, start() {
        if (releasing || child.exitCode !== null || child.signalCode !== null) throw staleTurn();
        if (owner) assertCurrentOwner(home, owner);
      },
    });
    return lease;
  } catch (error) {
    await lease.release();
    throw error;
  }
}

function ownedSpawn(exe, args, options = {}) {
  const instance = activeLeases.get(options.lease);
  if (!instance) throw new Error('A live, unused SuperPwsh backend lease is required.');
  const { child, home, start } = instance;
  const cwd = options.cwd ?? home;
  const safeString = (value) => typeof value === 'string' && !value.includes('\0');
  if (!absolute(exe) || !absolute(cwd) || !safeString(exe) || !safeString(cwd) ||
      !Array.isArray(args) || args.some((arg) => !safeString(arg))) {
    throw new Error('SuperPwsh requires an absolute executable and working directory and a string argument list.');
  }
  start();
  const body = Buffer.from(JSON.stringify({ Exe: exe, Args: args, Cwd: cwd, Env: options.env ?? process.env }));
  if (body.length > 1024 * 1024) throw new Error('The SuperPwsh backend launch request is too large.');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  activeLeases.delete(options.lease);
  child.stdin.write(Buffer.concat([size, body]));
  return child;
}

module.exports = { dataHome, ownerFromMeta, assertCurrentOwner, recordLifecycle, claimBackend, ownedSpawn, prepareHelper };
