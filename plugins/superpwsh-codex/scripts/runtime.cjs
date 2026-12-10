'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const files = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const catalog = require('./catalog.json');
const { FastshPeer } = require('./peer.cjs');

const REPO = 'https://github.com/QwinkleTee/fastsh';
const LATEST = 'https://api.github.com/repos/QwinkleTee/fastsh/releases/latest';
const BASELINE = 'v1.4.2';
const ASSETS = {
  x64: { name: 'fastsh-windows-x86_64.exe', sha256: 'a4435c43490ac7dd9c8f8644166f06325aeccb93dbf196e2f2a34d83a495b134', size: 15497216 },
  arm64: { name: 'fastsh-windows-arm64.exe', sha256: '8b626440884db46912d0c2c20a44cfbf59ecedab17053b35515379a0141b4d92', size: 13597696 },
};
const GITHUB_HOSTS = new Set([
  'api.github.com', 'github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
]);
const VERSION = /^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_EXE_BYTES = 64 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTALL_RETRY_MS = 60000;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function nativeArch(arch, env) {
  if (arch === 'arm64' || env.PROCESSOR_ARCHITEW6432 === 'ARM64' || env.PROCESSOR_ARCHITECTURE === 'ARM64') return 'arm64';
  return arch;
}

function compareVersions(a, b) {
  const parts = (version) => version.slice(1).split('.').map(Number);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function assetUrl(version, name) {
  return `${REPO}/releases/download/${version}/${name}`;
}

function releaseAsset(release, name) {
  const matches = release.assets.filter((entry) => entry?.name === name);
  if (matches.length !== 1 || matches[0].state !== 'uploaded' ||
      matches[0].browser_download_url !== assetUrl(release.tag_name, name)) {
    throw new Error(`GitHub release is missing the official ${name} asset`);
  }
  return matches[0];
}

function publishedDigest(text, name) {
  const matching = text.split(/\r?\n/)
    .map((line) => /^([a-f0-9]{64})[ \t]+\*?(.+?)\s*$/i.exec(line))
    .filter((entry) => entry && entry[2] === name);
  if (matching.length !== 1) throw new Error(`Missing or ambiguous SHA-256 for ${name}`);
  return matching[0][1].toLowerCase();
}

async function fetchOfficial(url, maxBytes, deadline, signal, hops = 0) {
  signal?.throwIfAborted();
  const target = new URL(url);
  if (hops > 5 || target.protocol !== 'https:' || target.username || target.password ||
      target.port || !GITHUB_HOSTS.has(target.hostname)) {
    throw new Error('Rejected a redirect outside the official GitHub release hosts');
  }
  const timeout = Math.min(25000, deadline - Date.now());
  if (timeout <= 0) throw new Error('Fastsh download time budget exhausted');
  return new Promise((resolve, reject) => {
    const agent = new https.Agent({ proxyEnv: process.env });
    const request = https.get(target, {
      agent, signal,
      headers: { 'User-Agent': 'superpwsh-codex', Accept: 'application/vnd.github+json' },
    }, (response) => {
      response.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.destroy();
        resolve(fetchOfficial(new URL(response.headers.location, target), maxBytes, deadline, signal, hops + 1));
        return;
      }
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxBytes) {
        response.destroy();
        reject(new Error(`GitHub download refused (HTTP ${response.statusCode} or size limit exceeded)`));
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', (chunk) => {
        length += chunk.length;
        if (length > maxBytes) {
          request.destroy(new Error('GitHub response exceeds its size limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    const timer = setTimeout(() => request.destroy(new Error('GitHub download timed out')), timeout);
    request.on('error', reject);
    request.once('close', () => {
      clearTimeout(timer);
      agent.destroy();
    });
  });
}

async function latestAsset(asset, request, deadline, signal) {
  const release = JSON.parse(await request(LATEST, 1024 * 1024, deadline, signal));
  signal?.throwIfAborted();
  if (!VERSION.test(release?.tag_name) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new Error('GitHub returned no stable Fastsh release');
  }
  const executable = releaseAsset(release, asset.name);
  if (!Number.isSafeInteger(executable.size) || executable.size <= 0 || executable.size > MAX_EXE_BYTES) {
    throw new Error('GitHub reported an invalid Fastsh executable size');
  }
  const checksums = releaseAsset(release, 'SHA256SUMS.txt');
  const bytes = await request(checksums.browser_download_url, 64 * 1024, deadline, signal);
  signal?.throwIfAborted();
  const sha256 = publishedDigest(bytes.toString('utf8'), asset.name);
  if ((checksums.digest && checksums.digest !== `sha256:${digest(bytes)}`) ||
      (executable.digest && executable.digest !== `sha256:${sha256}`) ||
      (release.tag_name === BASELINE && (asset.sha256 !== sha256 || asset.size !== executable.size))) {
    throw new Error('Fastsh release checksum records disagree');
  }
  return { version: release.tag_name, sha256, size: executable.size, url: executable.browser_download_url };
}

function artifactPath(directory, record) {
  if (!record || !VERSION.test(record.version) || !DIGEST.test(record.sha256) ||
      !Number.isSafeInteger(record.size) || record.size <= 0 || record.size > MAX_EXE_BYTES) return null;
  return path.join(directory, `fastsh-${record.version}-${record.sha256}.exe`);
}

async function readState(directory) {
  try {
    const value = JSON.parse(await files.readFile(path.join(directory, 'state.json'), 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

async function writeState(directory, value) {
  const temporary = path.join(directory, 'state.next.json');
  await files.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await files.rename(temporary, path.join(directory, 'state.json'));
}

function lockName(directory) {
  const identity = digest(process.platform === 'win32' ? directory.toLowerCase() : directory);
  // Windows releases the named pipe, including on forced termination of the owner.
  if (process.platform === 'win32') return `\\\\.\\pipe\\superpwsh-runtime-${identity}`;
  return `\0superpwsh-runtime-${identity}`;
}

function tryLock(directory) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((connection) => connection.destroy());
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(error);
    });
    server.listen(lockName(directory), () => resolve(() => new Promise((done) => server.close(done))));
  });
}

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

function startUpdate(home) {
  const child = spawn(process.execPath, [__filename, '--update', home], {
    cwd: home, detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
}

async function removeStaleStaging(directory) {
  const entries = await files.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.candidate-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    try {
      const resolved = await files.realpath(path.join(directory, entry.name));
      if (path.dirname(resolved) === directory) {
        await files.rm(resolved, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
      }
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
    }
  }
}

async function removeRetiredExecutables(directory, state) {
  const retained = new Set([state.active, state.previous].map((record) => artifactPath(directory, record)));
  const entries = await files.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (retained.has(candidate)) continue;
    const match = /^fastsh-(v[0-9.]+)-([a-f0-9]{64})\.exe$/.exec(entry.name);
    if (!entry.isFile() || !match || !VERSION.test(match[1])) continue;
    try {
      const stat = await files.lstat(candidate);
      if (stat.isFile() && Date.now() - stat.mtimeMs > DAY_MS) await files.unlink(candidate);
    } catch (error) {
      // Windows can hold an executable open while a previous chat is still using it.
      if (!['ENOENT', 'EACCES', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
    }
  }
}

function createRuntimeManager({
  platform = process.platform, arch = nativeArch(process.arch, process.env), request = fetchOfficial,
  validate = validateCandidate, schedule = startUpdate, now = Date.now, lock = tryLock,
} = {}) {
  const asset = Object.hasOwn(ASSETS, arch) ? ASSETS[arch] : null;
  const checks = new Map();

  function runtimeDirectory(home) {
    if (platform !== 'win32' || !asset) throw new Error('Superpwsh Fastsh requires Windows x64 or ARM64');
    return path.resolve(home, 'fastsh-runtime', arch);
  }

  async function usable(directory, record) {
    const executable = artifactPath(directory, record);
    if (!executable) return null;
    try {
      const stat = await files.lstat(executable);
      if (!stat.isFile() || stat.size !== record.size) return null;
      const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (checks.get(executable) === identity) return executable;
      if (digest(await files.readFile(executable)) === record.sha256) {
        checks.set(executable, identity);
        return executable;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return null;
  }

  async function selected(directory, state) {
    const active = await usable(directory, state.active);
    if (active) return { executable: await files.realpath(active), record: state.active };
    const previous = await usable(directory, state.previous);
    return previous ? { executable: await files.realpath(previous), record: state.previous } : null;
  }

  async function install(directory, home, candidate, deadline, signal) {
    const { version, sha256, size, url } = candidate;
    const record = { version, sha256, size };
    signal?.throwIfAborted();
    const bytes = await request(url, size, deadline, signal);
    signal?.throwIfAborted();
    if (bytes.length !== size || digest(bytes) !== sha256) {
      throw new Error(`Fastsh ${version} did not match its published SHA-256 and size`);
    }
    const staging = await files.mkdtemp(path.join(directory, '.candidate-'));
    try {
      const executable = path.join(staging, 'fastsh.exe');
      const fixture = path.join(staging, 'fixture');
      await files.writeFile(executable, bytes, { flag: 'wx' });
      await files.mkdir(fixture);
      signal?.throwIfAborted();
      await validate(executable, fixture, home, deadline, version, signal);
      const installed = artifactPath(directory, record);
      const existing = await usable(directory, record);
      signal?.throwIfAborted();
      if (!existing) await files.rename(executable, installed);
      return { executable: installed, record };
    } finally {
      // mkdtemp created a direct child of the resolved runtime directory.
      await files.rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }

  async function refreshLocked(directory, home, state, current, signal) {
    const started = now();
    const latestDeadline = started + (current ? 55000 : 52000);
    await removeStaleStaging(directory).catch(() => {});
    signal?.throwIfAborted();
    let latest;
    let latestError;
    let installed;
    try {
      latest = await latestAsset(asset, request, latestDeadline, signal);
      const minimum = current?.record.version || BASELINE;
      const newer = compareVersions(latest.version, minimum);
      if (newer > 0 || (!current && newer === 0)) {
        installed = await install(directory, home, latest, latestDeadline, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      latestError = error;
    }
    if (!current && !installed) {
      try {
        if (latest?.version === BASELINE && latestError) throw latestError;
        installed = await install(directory, home, {
          ...asset, version: BASELINE, url: assetUrl(BASELINE, asset.name),
        }, started + 78000, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const releaseError = latestError && latestError !== error ? ` Latest release: ${latestError.message}.` : '';
        throw new Error(`Fastsh first-use installation failed: ${error.message}.${releaseError}`, { cause: error });
      }
    }
    const selectedRuntime = installed || current;
    const nextState = {
      active: selectedRuntime.record,
      previous: installed ? current?.record : (state.active?.sha256 === selectedRuntime.record.sha256 ? state.previous : undefined),
      checkedAt: started,
      ...(latestError ? { lastError: latestError.message } : {}),
    };
    signal?.throwIfAborted();
    await writeState(directory, nextState);
    await removeRetiredExecutables(directory, nextState).catch(() => {});
    return selectedRuntime.executable;
  }

  async function refresh(home, background = false, signal) {
    signal?.throwIfAborted();
    const directory = runtimeDirectory(home);
    await files.mkdir(directory, { recursive: true });
    const canonical = await files.realpath(directory);
    const deadline = now() + 85000;
    do {
      signal?.throwIfAborted();
      const release = await lock(canonical);
      if (release) {
        try {
          const state = await readState(canonical);
          const current = await selected(canonical, state);
          signal?.throwIfAborted();
          if (background && (!current || now() - Number(state.checkedAt || 0) < DAY_MS)) return current?.executable;
          if (!background && current) return current.executable;
          if (!current && typeof state.lastError === 'string' && now() < Number(state.retryAfter)) {
            throw new Error(state.lastError);
          }
          try {
            return await refreshLocked(canonical, path.resolve(home), state, current, signal);
          } catch (error) {
            signal?.throwIfAborted();
            if (!current) {
              await writeState(canonical, {
                ...state, lastError: error.message, retryAfter: now() + INSTALL_RETRY_MS,
              }).catch(() => {});
            }
            throw error;
          }
        } finally {
          await release();
        }
      }
      if (background) return;
      const current = await selected(directory, await readState(directory));
      signal?.throwIfAborted();
      if (current) return current.executable;
      await delay(150, undefined, { signal });
    } while (now() < deadline);
    throw new Error('Timed out waiting for the Fastsh runtime installer');
  }

  async function scheduleUpdate(directory, home, time, signal) {
    const canonical = await files.realpath(directory);
    const release = await lock(`${canonical}:schedule`);
    if (!release) return;
    try {
      signal?.throwIfAborted();
      const marker = path.join(canonical, 'update-requested');
      const requested = await files.stat(marker).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (requested && time - requested.mtimeMs < INSTALL_RETRY_MS) return;
      const latestState = await readState(canonical);
      if (time - Number(latestState.checkedAt || 0) < DAY_MS) return;
      await files.writeFile(marker, '');
      await files.utimes(marker, time / 1000, time / 1000);
      signal?.throwIfAborted();
      schedule(path.resolve(home));
    } finally {
      await release();
    }
  }

  async function ensureRuntime(home, signal) {
    signal?.throwIfAborted();
    const directory = runtimeDirectory(home);
    const state = await readState(directory);
    const current = await selected(directory, state);
    signal?.throwIfAborted();
    if (!current) return refresh(home, false, signal);
    const time = now();
    if (time - Number(state.checkedAt || 0) >= DAY_MS) await scheduleUpdate(directory, home, time, signal).catch(() => {});
    signal?.throwIfAborted();
    return current.executable;
  }

  return { ensureRuntime, refresh };
}

const manager = createRuntimeManager();
module.exports = { ensureRuntime: manager.ensureRuntime, createRuntimeManager, validateCandidate };

if (require.main === module && process.argv[2] === '--update' && process.argv[3]) {
  manager.refresh(process.argv[3], true).catch(() => { process.exitCode = 1; });
}
