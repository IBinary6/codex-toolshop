'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { version: wrapperVersion } = require('../.codex-plugin/plugin.json');
const {
  ASSETS, BASELINE, DAY_MS, VERSION, MAX_EXE_BYTES, digest, nativeArch, compareVersions,
  assetUrl, fetchOfficial, latestAsset, machineMatches, officialVersionsForHash, publishedDigest,
} = require('./release.cjs');

const RETRY_MS = 60000;
const run = promisify(execFile);

// Remove just the exact legacy image recorded by this plugin. Check mapped
// processes first; classic Windows File.Delete also refuses a live image if
// an older host starts it between inspection and deletion.
async function retireLegacy(ctx, file, sha) {
  if (process.platform !== 'win32') return;
  const expected = path.join(await fs.realpath(ctx.home), path.relative(ctx.home, file));
  if ((await fs.realpath(file)).toLowerCase() !== expected.toLowerCase() || (await fs.lstat(file)).nlink !== 1) return;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$file = $env:SUPERPWSH_RETIRED_IMAGE',
    '$name = [IO.Path]::GetFileName($file)',
    "$live = Get-CimInstance Win32_Process -Filter (\"Name = '{0}'\" -f $name)",
    'foreach ($p in $live) { if (!$p.ExecutablePath -or $p.ExecutablePath -eq $file) { exit 0 } }',
    'if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -eq $env:SUPERPWSH_RETIRED_SHA) { [IO.File]::Delete($file) }',
  ].join('\n');
  await run(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 5000, env: { ...process.env, SUPERPWSH_RETIRED_IMAGE: file, SUPERPWSH_RETIRED_SHA: sha } });
}

async function optional(read, missing = null) {
  try { return await read(); }
  catch (error) { if (error.code === 'ENOENT') return missing; throw error; }
}

async function json(file) {
  const data = await optional(() => fs.readFile(file, 'utf8'));
  try { return JSON.parse(data) || {}; }
  catch (error) { if (error instanceof SyntaxError) return {}; throw error; }
}

async function atomic(file, bytes) {
  const temporary = path.join(path.dirname(file), '.superpwsh-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

const writeJson = (file, value) => atomic(file, JSON.stringify(value) + '\n');
const tag = (bare) => typeof bare === 'string' && VERSION.test('v' + bare) ? 'v' + bare : null;

function lockName(directory) {
  const normalized = path.resolve(directory).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  const name = 'fastsh-runtime-' + digest(Buffer.from(normalized, 'utf8')).slice(0, 40);
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
}

function tryLock(directory) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(connection => connection.destroy());
    server.once('error', error => ['EADDRINUSE', 'EBUSY'].includes(error.code) ? resolve(null) : reject(error));
    server.listen(lockName(directory), () => resolve(() => new Promise(done => server.close(done))));
  });
}

function sharedRuntime({
  platform = process.platform, arch = nativeArch(process.arch, process.env),
  localAppData = process.env.LOCALAPPDATA, baselineAsset = ASSETS[arch],
  pluginVersion = wrapperVersion, validate, schedule, request = fetchOfficial,
  now = Date.now, lock = tryLock,
}) {
  const asset = baselineAsset;
  const accepted = new Map();
  const rejected = new Map();
  const archName = { x64: 'x86_64', arm64: 'arm64' }[arch];

  async function layout(home) {
    if (platform !== 'win32' || !archName || !asset) throw new Error('Superpwsh Fastsh requires Windows x64 or ARM64');
    if (!localAppData || !path.isAbsolute(localAppData)) throw new Error('LOCALAPPDATA must be an absolute directory');
    const root = path.resolve(localAppData, 'fastsh');
    const directory = path.join(root, 'runtime', archName);
    await fs.mkdir(directory, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const dir = await fs.realpath(directory);
    return {
      dir, home: path.resolve(home), flat: path.join(root, 'fastsh.exe'),
      active: path.join(dir, 'active.json'), check: path.join(dir, 'check.json'),
      memo: path.join(home, 'fastsh-validated-' + archName + '-' + pluginVersion + '.json'),
      legacy: path.resolve(home, 'fastsh-runtime', arch),
    };
  }

  // Windows can give same-size rewrites identical timestamps. Hash the current
  // bytes before each selection, never use path or stat identity as proof.
  async function image(file) {
    const stat = await optional(() => fs.lstat(file));
    if (!stat?.isFile() || stat.size <= 0 || stat.size > MAX_EXE_BYTES) return null;
    const bytes = await fs.readFile(file);
    if (bytes.length !== stat.size || !machineMatches(bytes, arch)) return null;
    return { sha: digest(bytes), size: bytes.length };
  }

  async function versionDirectory(ctx, version, create = false) {
    if (!VERSION.test(version)) throw new Error('Invalid Fastsh release version');
    const dir = path.join(ctx.dir, version.slice(1));
    if (create) await fs.mkdir(dir, { recursive: true });
    const stat = await optional(() => fs.lstat(dir));
    if (stat && !stat.isDirectory()) throw new Error('Invalid Fastsh version directory');
    return dir;
  }

  // Cache only checksums obtained over the official HTTPS route. Other clients
  // may supply their own active.json and SHA256SUMS.txt; neither establishes provenance.
  async function cacheDigest(ctx, version, sha) {
    const directory = path.join(ctx.dir, '.superpwsh-official');
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, version.slice(1) + '.sha256');
    const prior = await optional(() => fs.readFile(file, 'utf8'));
    if (prior === sha) return;
    if (prior !== null) throw new Error('Official checksum changed for an existing Fastsh release ' + version);
    await atomic(file, sha);
  }

  async function checksum(ctx, version, fetch, deadline, signal) {
    if (version === BASELINE) return asset.sha256;
    const cached = await optional(() => fs.readFile(path.join(ctx.dir, '.superpwsh-official', version.slice(1) + '.sha256'), 'utf8'));
    if (/^[a-f0-9]{64}$/.test(cached)) return cached;
    if (!fetch) return null;
    const manifest = await request(assetUrl(version, 'SHA256SUMS.txt'), 65536, deadline, signal);
    const sha = publishedDigest(manifest.toString('utf8'), asset.name);
    signal?.throwIfAborted();
    await cacheDigest(ctx, version, sha);
    return sha;
  }

  async function verified(ctx, file, version, fetch, deadline, signal) {
    const info = await image(file);
    if (!info || info.sha !== await checksum(ctx, version, fetch, deadline, signal)) return null;
    return { file: await fs.realpath(file), version, sha: info.sha };
  }

  async function compatible(ctx, candidate, known, deadline, signal) {
    if (!candidate) return null;
    const key = ctx.memo + ':' + candidate.version + ':' + candidate.sha;
    if (known !== candidate.version && !accepted.has(key)) {
      const previous = rejected.get(key);
      if (previous && now() < previous.retryAt) throw previous.error;
      const fixture = await fs.mkdtemp(path.join(ctx.home, '.fastsh-probe-'));
      try {
        await validate(candidate.file, fixture, ctx.home, deadline, candidate.version, signal);
        signal?.throwIfAborted();
      } catch (error) {
        signal?.throwIfAborted();
        const temporary = /slot|timed out|timeout/i.test(error.message);
        rejected.set(key, { error, retryAt: now() + (temporary ? RETRY_MS : DAY_MS) });
        throw error;
      } finally { await fs.rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    }
    accepted.set(key, true);
    return candidate;
  }

  async function state(ctx) {
    const [active, memo, check] = await Promise.all([json(ctx.active), json(ctx.memo), json(ctx.check)]);
    return { active: tag(active.version), known: tag(memo.version), check };
  }

  async function candidates(ctx, s, discover, deadline, signal) {
    const flat = await image(ctx.flat);
    const entries = await fs.readdir(ctx.dir, { withFileTypes: true });
    const versions = new Set([BASELINE, s.active, s.known, tag(s.check.version)].filter(Boolean));
    for (const entry of entries) if (entry.isDirectory() && tag(entry.name)) versions.add(tag(entry.name));
    let flatVersion;
    if (flat) {
      for (const version of versions) {
        if (flat.sha === await checksum(ctx, version, false, deadline, signal)) { flatVersion = version; break; }
      }
      if (!flatVersion && !discover) return null;
      if (!flatVersion && discover) {
        try {
          const matches = await officialVersionsForHash(asset, flat.sha, request, deadline, signal);
          for (const version of matches) {
            if (flat.sha === await checksum(ctx, version, true, deadline, signal)) { flatVersion = version; break; }
          }
        } catch (error) { signal?.throwIfAborted(); } // A failed lookup must leave managed versions usable offline.
      }
    }
    if (flatVersion) versions.add(flatVersion);
    const result = [];
    for (const version of [...versions].sort((a, b) => compareVersions(b, a))) {
      if (flatVersion === version) result.push({ file: ctx.flat, version, flat: true });
      result.push({ file: path.join(ctx.dir, version.slice(1), 'fastsh.exe'), version });
    }
    return result;
  }

  async function select(ctx, s, locked, deadline, signal) {
    const list = await candidates(ctx, s, locked, deadline, signal);
    if (!list) return null;
    for (const item of list) {
      try {
        if (!item.flat) await versionDirectory(ctx, item.version);
        if (!locked && item.version !== s.known && await optional(() => fs.lstat(item.file))) return null;
        const candidate = await verified(ctx, item.file, item.version, locked, deadline, signal);
        if (!candidate) continue;
        if (!locked && s.known !== item.version) return null;
        await compatible(ctx, candidate, s.known, deadline, signal);
        return { ...candidate, flat: item.flat };
      } catch (error) { signal?.throwIfAborted(); }
    }
    return null;
  }

  async function remember(ctx, selected, s) {
    const version = selected.version.slice(1);
    if (!selected.flat && (!s.active || compareVersions(selected.version, s.active) > 0)) {
      await writeJson(ctx.active, { version });
      s.active = selected.version;
    }
    if (s.known !== selected.version) {
      await writeJson(ctx.memo, { version });
      s.known = selected.version;
    }
  }

  async function storeImage(ctx, version, bytes, sha, signal) {
    if (digest(bytes) !== sha || !machineMatches(bytes, arch)) throw new Error('Fastsh image failed SHA-256 or PE architecture verification');
    const dir = await versionDirectory(ctx, version, true);
    const file = path.join(dir, 'fastsh.exe');
    signal?.throwIfAborted();
    if ((await image(file))?.sha !== sha) await atomic(file, bytes);
    return { file: await fs.realpath(file), version, sha };
  }

  async function migrate(ctx, s, current, deadline, signal) {
    const old = await json(path.join(ctx.legacy, 'state.json'));
    for (const record of [old.active, old.previous]) {
      if (!record || !VERSION.test(record.version) || !/^[a-f0-9]{64}$/.test(record.sha256)) continue;
      if (current && compareVersions(record.version, current.version) <= 0) continue;
      const file = path.join(ctx.legacy, 'fastsh-' + record.version + '-' + record.sha256 + '.exe');
      let shared;
      try {
        const local = await verified(ctx, file, record.version, true, deadline, signal);
        if (!local || local.sha !== record.sha256) continue;
        shared = await storeImage(ctx, local.version, await fs.readFile(file), local.sha, signal);
        await compatible(ctx, shared, s.known, deadline, signal);
      } catch (error) { signal?.throwIfAborted(); continue; }
      await remember(ctx, shared, s);
      if (!s.check.at && Number.isSafeInteger(old.checkedAt) && old.checkedAt > 0 && old.checkedAt <= now()) {
        s.check = { at: old.checkedAt };
        await writeJson(ctx.check, s.check);
      }
      await retireLegacy(ctx, file, shared.sha).catch(() => {}); // Keep busy or inaccessible files.
      return shared;
    }
    return current;
  }

  async function install(ctx, release, s, deadline, signal) {
    const { version, sha256, size, url, manifest } = release;
    const dir = await versionDirectory(ctx, version, true);
    if (manifest) {
      await cacheDigest(ctx, version, sha256);
      await atomic(path.join(dir, 'SHA256SUMS.txt'), manifest);
    }
    const file = path.join(dir, 'fastsh.exe');
    let candidate = await verified(ctx, file, version, false, deadline, signal);
    if (!candidate || candidate.sha !== sha256) {
      const bytes = await request(url, size, deadline, signal);
      if (bytes.length !== size || digest(bytes) !== sha256) throw new Error('Fastsh ' + version + ' did not match its published SHA-256 and size');
      candidate = await storeImage(ctx, version, bytes, sha256, signal);
    }
    return compatible(ctx, candidate, s.known, deadline, signal);
  }

  async function update(ctx, s, current, signal) {
    const at = now();
    const deadline = Date.now() + 52000;
    let selected = current;
    let error;
    let latest;
    const due = !s.check.at || at - s.check.at >= DAY_MS;
    if (due) {
      try {
        latest = await latestAsset(asset, request, deadline, signal);
        if (compareVersions(latest.version, current?.version || BASELINE) >= (current ? 1 : 0)) {
          selected = await install(ctx, latest, s, deadline, signal);
        }
      } catch (cause) { signal?.throwIfAborted(); error = cause; }
    }
    if (!selected) {
      try {
        if (latest?.version === BASELINE && error) throw error;
        selected = await install(ctx, { ...asset, version: BASELINE, url: assetUrl(BASELINE, asset.name) }, s, Date.now() + 26000, signal);
      } catch (cause) {
        signal?.throwIfAborted();
        const message = 'Fastsh first-use installation failed: ' + cause.message + (error && error !== cause ? '. Latest release: ' + error.message : '');
        await writeJson(ctx.check, { ...s.check, at: due ? at : s.check.at, lastError: message, retryAfter: at + RETRY_MS });
        throw new Error(message, { cause });
      }
    }
    signal?.throwIfAborted();
    await remember(ctx, selected, s);
    if (due) await writeJson(ctx.check, { at, ...(latest && { version: latest.version.slice(1) }), ...(error && { lastError: error.message }) });
    return selected.file;
  }

  async function reserveUpdate(ctx, s, verifyCandidate = false) {
    if (!verifyCandidate && s.check.at && now() - s.check.at < DAY_MS) return false;
    // A foreign active image can require a check for this plugin even when the
    // shared daily release check is current. Deduplicate this work across chats.
    const suffix = verifyCandidate ? '-' + digest(ctx.memo.toLowerCase()).slice(0, 20) : '';
    const marker = path.join(ctx.dir, '.superpwsh-update-requested' + suffix);
    const last = await optional(() => fs.stat(marker));
    if (last && now() - last.mtimeMs < RETRY_MS) return false;
    await fs.writeFile(marker, '');
    await fs.utimes(marker, now() / 1000, now() / 1000);
    return true;
  }

  async function knownFile(ctx, s, deadline, signal) {
    if (!s.known) return null;
    const flat = await verified(ctx, ctx.flat, s.known, false, deadline, signal);
    if (flat) return flat;
    const dir = await versionDirectory(ctx, s.known);
    return verified(ctx, path.join(dir, 'fastsh.exe'), s.known, false, deadline, signal);
  }

  async function scheduleIfDue(ctx, s, verifyCandidate = false) {
    if (!verifyCandidate && s.check.at && now() - s.check.at < DAY_MS) return;
    const release = await lock(ctx.dir);
    if (!release) return;
    let reserved;
    try { reserved = await reserveUpdate(ctx, await state(ctx), verifyCandidate); }
    finally { await release(); }
    if (reserved) schedule(ctx.home, localAppData);
  }

  async function refresh(home, background = false, signal) {
    signal?.throwIfAborted();
    const ctx = await layout(home);
    const deadline = Date.now() + 85000;
    do {
      signal?.throwIfAborted();
      const release = await lock(ctx.dir);
      if (release) {
        let scheduled = false;
        try {
          const s = await state(ctx);
          const selected = await select(ctx, s, true, deadline, signal);
          const current = await migrate(ctx, s, selected, deadline, signal);
          if (current) {
            await remember(ctx, current, s);
            if (!background) { scheduled = await reserveUpdate(ctx, s); return current.file; }
            if (s.check.at && now() - s.check.at < DAY_MS) return current.file;
          }
          if (!current && background) return;
          if (!current && Number(s.check.retryAfter) > now()) throw new Error(s.check.lastError || 'Fastsh setup temporarily unavailable');
          return await update(ctx, s, current, signal);
        } finally {
          await release();
          if (scheduled) schedule(ctx.home, localAppData);
        }
      }
      if (background) return;
      const s = await state(ctx);
      const current = await knownFile(ctx, s, deadline, signal);
      if (current) return current.file;
      await delay(100, undefined, { signal }).catch(error => { signal?.throwIfAborted(); throw error; });
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for the Fastsh runtime installer');
  }

  async function ensureRuntime(home, signal) {
    signal?.throwIfAborted();
    const ctx = await layout(home);
    const s = await state(ctx);
    if (s.known) {
      const current = await select(ctx, s, false, Date.now() + 12000, signal);
      const verifiedCurrent = current?.version === s.known ? current : await knownFile(ctx, s, Date.now() + 12000, signal);
      if (verifiedCurrent) {
        await scheduleIfDue(ctx, s, !current).catch(() => {});
        signal?.throwIfAborted();
        return verifiedCurrent.file;
      }
    }
    return refresh(home, false, signal);
  }

  async function checkForUpdate(home) {
    const ctx = await layout(home);
    await scheduleIfDue(ctx, await state(ctx));
  }

  return { ensureRuntime, refresh, checkForUpdate };
}

module.exports = { sharedRuntime };
