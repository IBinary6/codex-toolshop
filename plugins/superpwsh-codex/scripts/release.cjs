'use strict';

const { createHash } = require('node:crypto');
const https = require('node:https');

const REPO = 'https://github.com/QwinkleTee/fastsh';
const RELEASES = 'https://api.github.com/repos/QwinkleTee/fastsh/releases';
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
const ASSET_DIGEST = /^sha256:([a-f0-9]{64})$/;
const MAX_EXE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MANIFEST_NAME = 'SHA256SUMS.txt';

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function nativeArch(arch, env) {
  if (arch === 'arm64' || env.PROCESSOR_ARCHITEW6432 === 'ARM64' || env.PROCESSOR_ARCHITECTURE === 'ARM64') return 'arm64';
  return arch;
}

function machineMatches(bytes, arch) {
  const machine = { x64: 0x8664, arm64: 0xaa64 }[arch];
  if (!machine || bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const header = bytes.readUInt32LE(0x3c);
  return header >= 0x40 && header <= bytes.length - 6 &&
    bytes.readUInt32LE(header) === 0x00004550 && bytes.readUInt16LE(header + 4) === machine;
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

function stableRelease(release) {
  return typeof release?.tag_name === 'string' && VERSION.test(release.tag_name) &&
    release.draft === false && release.prerelease === false && Array.isArray(release.assets);
}

function releaseAsset(release, name) {
  const matches = release.assets.filter((entry) => entry?.name === name);
  if (matches.length === 1 && matches[0].state === 'uploaded' &&
      matches[0].browser_download_url === assetUrl(release.tag_name, name)) return matches[0];
  return null;
}

function exeAsset(release, name) {
  const asset = releaseAsset(release, name);
  if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_EXE_BYTES) return null;
  return asset;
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

async function releaseDigest(checksums, name, request, deadline, signal) {
  const manifest = await request(checksums.browser_download_url, MAX_MANIFEST_BYTES, deadline, signal);
  signal?.throwIfAborted();
  const sha256 = publishedDigest(manifest.toString('utf8'), name);
  if (checksums.digest && checksums.digest !== `sha256:${digest(manifest)}`) {
    throw new Error('Fastsh release checksum records disagree');
  }
  return { sha256, manifest };
}

async function latestAsset(asset, request, deadline, signal) {
  const release = JSON.parse(await request(`${RELEASES}/latest`, 1024 * 1024, deadline, signal));
  signal?.throwIfAborted();
  if (!stableRelease(release)) throw new Error('GitHub returned no stable Fastsh release');
  const executable = exeAsset(release, asset.name);
  if (!executable) throw new Error(`GitHub release has no usable official ${asset.name} asset`);
  const checksums = releaseAsset(release, MANIFEST_NAME);
  if (!checksums) throw new Error(`GitHub release is missing the official ${MANIFEST_NAME} asset`);
  const { sha256, manifest } = await releaseDigest(checksums, asset.name, request, deadline, signal);
  if ((executable.digest && executable.digest !== `sha256:${sha256}`) ||
      (release.tag_name === BASELINE && (asset.sha256 !== sha256 || asset.size !== executable.size))) {
    throw new Error('Fastsh release checksum records disagree');
  }
  return { version: release.tag_name, sha256, size: executable.size, url: executable.browser_download_url, manifest };
}

async function officialVersionsForHash(asset, sha256, request, deadline, signal) {
  signal?.throwIfAborted();
  if (!DIGEST.test(sha256)) return [];
  if (sha256 === asset.sha256) return [BASELINE];

  const matches = new Set();
  const pageSize = 30;
  for (let page = 1; ; page += 1) {
    if (Date.now() >= deadline) throw new Error('Fastsh release lookup time budget exhausted');
    const url = `${RELEASES}?per_page=${pageSize}&page=${page}`;
    const releases = JSON.parse(await request(url, 8 * 1024 * 1024, deadline, signal));
    signal?.throwIfAborted();
    if (!Array.isArray(releases)) throw new Error('GitHub returned an invalid Fastsh release list');
    for (const release of releases) {
      if (!stableRelease(release) || release.tag_name === BASELINE) continue;
      const executable = exeAsset(release, asset.name);
      if (!executable) continue;
      if (executable.digest) {
        if (ASSET_DIGEST.exec(executable.digest)?.[1] === sha256) matches.add(release.tag_name);
        continue;
      }
      const checksums = releaseAsset(release, MANIFEST_NAME);
      if (!checksums) continue;
      const published = await releaseDigest(checksums, asset.name, request, deadline, signal);
      if (published.sha256 === sha256) matches.add(release.tag_name);
    }
    if (releases.length < pageSize) break;
  }
  return [...matches].sort((a, b) => compareVersions(b, a));
}

module.exports = {
  BASELINE, ASSETS, VERSION, DIGEST, DAY_MS, MAX_EXE_BYTES, MAX_MANIFEST_BYTES,
  digest, nativeArch, machineMatches, compareVersions, assetUrl, fetchOfficial,
  publishedDigest, latestAsset, officialVersionsForHash,
};
