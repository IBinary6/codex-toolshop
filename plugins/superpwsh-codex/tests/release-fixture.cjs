'use strict';

const { createHash } = require('node:crypto');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = 'https://github.com/QwinkleTee/fastsh/releases/download';
const latestUrl = 'https://api.github.com/repos/QwinkleTee/fastsh/releases/latest';
const x64 = 'fastsh-windows-x86_64.exe';
const arm64 = 'fastsh-windows-arm64.exe';
const day = 24 * 60 * 60 * 1000;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function workspace(t) {
  const directory = await files.mkdtemp(path.join(os.tmpdir(), 'superpwsh-runtime-test-'));
  t.after(() => files.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

function upstream(version, name = x64, machine = name === x64 ? 0x8664 : 0xaa64) {
  const bytes = Buffer.alloc(512);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80);
  bytes.writeUInt16LE(machine, 0x84);
  bytes.write(`Fastsh fixture ${version}`, 0x100);
  const manifest = Buffer.from(`${sha256(bytes)}  ${name}\r\n`);
  const url = (asset) => `${root}/${version}/${asset}`;
  const record = (asset, data) => ({
    name: asset, state: 'uploaded', size: data.length,
    digest: `sha256:${sha256(data)}`, browser_download_url: url(asset),
  });
  const metadata = {
    tag_name: version, draft: false, prerelease: false,
    assets: [record(name, bytes), record('SHA256SUMS.txt', manifest)],
  };
  return {
    bytes, manifest, metadata, url,
    pin: { name, sha256: sha256(bytes), size: bytes.length },
    responses: new Map([[latestUrl, () => Buffer.from(JSON.stringify(metadata))], [url(name), () => bytes], [url('SHA256SUMS.txt'), () => manifest]]),
  };
}

module.exports = { root, latestUrl, x64, arm64, day, sha256, workspace, upstream };
