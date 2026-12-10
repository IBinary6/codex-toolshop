'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { createRuntimeManager } = require('../scripts/runtime.cjs');
const { day, latestUrl, sha256, upstream, workspace, x64 } = require('./release-fixture.cjs');

test('a rewritten release tag cannot replace the image another client validated', async (t) => {
  const home = await workspace(t);
  const homeA = path.join(home, 'client A');
  const homeB = path.join(home, 'client B');
  const localAppData = path.join(home, 'local');
  const shared = path.join(localAppData, 'fastsh', 'runtime', 'x86_64');
  const original = upstream('v1.6.0');
  const pinned = upstream('v1.4.2');
  let now = Date.now();
  const common = {
    platform: 'win32', arch: 'x64', localAppData, baselineAsset: pinned.pin,
    now: () => now, schedule: () => {},
  };
  const validated = [];
  const a = createRuntimeManager({
    ...common, request: async (url) => original.responses.get(url)(),
    validate: async (file) => validated.push(await fs.readFile(file)),
  });
  const installed = await a.ensureRuntime(homeA);
  assert.equal(installed, await fs.realpath(path.join(shared, '1.6.0', 'fastsh.exe')));
  assert.deepEqual(validated, [original.bytes]);

  const pinnedFile = path.join(shared, '1.4.2', 'fastsh.exe');
  await fs.mkdir(path.dirname(pinnedFile));
  await fs.writeFile(pinnedFile, pinned.bytes);
  const fallback = await fs.realpath(pinnedFile);

  const rewrittenBytes = Buffer.from(original.bytes);
  rewrittenBytes[0x150] = 1;
  const rewrittenManifest = Buffer.from(`${sha256(rewrittenBytes)}  ${x64}\r\n`);
  const rewrittenMetadata = structuredClone(original.metadata);
  rewrittenMetadata.assets[0].digest = `sha256:${sha256(rewrittenBytes)}`;
  rewrittenMetadata.assets[1].digest = `sha256:${sha256(rewrittenManifest)}`;
  rewrittenMetadata.assets[1].size = rewrittenManifest.length;
  const requests = [];
  const rewriteResponses = new Map([
    [latestUrl, Buffer.from(JSON.stringify(rewrittenMetadata))],
    [original.url('SHA256SUMS.txt'), rewrittenManifest],
    [original.url(x64), rewrittenBytes],
  ]);
  const b = createRuntimeManager({
    ...common,
    request: async (url) => {
      requests.push(url);
      assert.ok(rewriteResponses.has(url), `Unexpected request for ${url}`);
      return rewriteResponses.get(url);
    },
    validate: async (_file, _fixture, _home, _deadline, version) => {
      if (version === 'v1.6.0') throw new Error('Client B requires the pinned runtime');
    },
  });
  assert.equal(await b.ensureRuntime(homeB), fallback);
  assert.deepEqual(requests, []);
  now += day;
  assert.equal(await b.refresh(homeB, true), fallback);
  assert.deepEqual(requests, [latestUrl, original.url('SHA256SUMS.txt')]);
  const check = JSON.parse(await fs.readFile(path.join(shared, 'check.json'), 'utf8'));
  assert.equal(check.at, now);
  assert.match(check.lastError, /checksum changed.*v1\.6\.0/i);
  const active = JSON.parse(await fs.readFile(path.join(shared, 'active.json'), 'utf8'));
  assert.equal(active.version, '1.6.0');
  assert.deepEqual(await fs.readFile(installed), original.bytes);
  assert.deepEqual(await fs.readFile(path.join(path.dirname(installed), 'SHA256SUMS.txt')), original.manifest);

  const restartedA = createRuntimeManager({
    ...common,
    request: async () => assert.fail('the original runtime must remain available offline'),
    validate: async () => assert.fail('client A already validated the original image'),
  });
  assert.equal(await restartedA.ensureRuntime(homeA), installed);
});
