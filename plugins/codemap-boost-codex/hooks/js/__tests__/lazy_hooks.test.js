'use strict';

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { prepareCrgForRead } = require('../lib/codemap');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-lazy-hooks-'));
const sourceRoot = path.resolve(__dirname, '../../..');
const oldDisable = process.env.CODEMAP_BOOST_DISABLE_GRAPH;
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(result.status, 0, result.stderr);
}

try {
  delete process.env.CODEMAP_BOOST_DISABLE_GRAPH;
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '--quiet']);
  fs.writeFileSync(path.join(repo, 'tracked.js'), 'function first() {}\n');
  git(repo, ['add', 'tracked.js']);
  git(repo, ['-c', 'user.name=CodeMap Test', '-c', 'user.email=test@example.com',
    '-c', 'core.hooksPath=none', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);

  const home = path.join(tmp, 'home');
  const pluginRoot = path.join(home, 'plugins', 'cache', 'codex-toolshop', 'codemap-boost-codex', '1.0.0');
  fs.cpSync(path.join(sourceRoot, 'hooks', 'js'), path.join(pluginRoot, 'hooks', 'js'), { recursive: true });
  const preload = path.join(tmp, 'preload.cjs');
  fs.writeFileSync(preload, `
const fs = require('fs');
const root = process.env.CODEMAP_TEST_PLUGIN;
const codemap = require(root + '/hooks/js/lib/codemap');
for (const name of ['isCodeMapEnabled', 'canUseCrg', 'startCrgBuild', 'refreshCrgSync', 'prepareCrgForRead']) {
  codemap[name] = () => { fs.appendFileSync(process.env.CODEMAP_TEST_EVENTS, name + '\\n'); return true; };
}
for (const name of ['cleanLegacyCrgHooks', 'cleanLegacyCrgGitHook', 'ensureAgentsBlock', 'ensureGitInfoExclude']) {
  codemap[name] = () => true;
}
codemap.removeLegacyCrgMcp = () => ({ ok: true, changed: false });
const child = require('child_process');
child.spawn = () => { fs.appendFileSync(process.env.CODEMAP_TEST_EVENTS, 'spawn\\n'); throw Error('unexpected spawn'); };
`);
  const events = path.join(tmp, 'events');
  function runHook(name, input = {}) {
    const result = spawnSync(process.execPath,
      ['--require', preload, path.join(pluginRoot, 'hooks/js', `${name}.js`)], {
        cwd: repo, encoding: 'utf8', input: JSON.stringify({ cwd: repo, ...input }),
        env: { ...process.env, CODEMAP_TEST_PLUGIN: pluginRoot, CODEMAP_TEST_EVENTS: events,
          CODEX_HOME: home, PLUGIN_DATA: path.join(tmp, 'data'),
          CODEX_TOOLSHOP_DISABLE_PLUGIN_UPDATES: '0' }, windowsHide: true,
      });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stderr, '');
    return JSON.parse(result.stdout).hookSpecificOutput;
  }
  assert.match(runHook('session_start').additionalContext, /code-review-graph/);
  assert.ok(!fs.existsSync(events), 'session start must not probe, install, build, or spawn');
  assert.strictEqual(runHook('pre_graph_tool', {
    tool_name: 'mcp__code_review_graph__query_graph_tool',
    tool_input: { pattern: 'callers_of', target: 'first' },
  }).permissionDecision, 'allow');
  assert.strictEqual(fs.readFileSync(events, 'utf8'), 'prepareCrgForRead\n',
    'a graph read from the installed cache prepares the graph without spawning marketplace refresh');
  assert.ok(!fs.existsSync(path.join(home, 'plugins', 'data', 'codex-toolshop-updates')));

  const installs = [];
  const builds = [];
  const options = {
    pluginDataDir: path.join(tmp, 'isolated-runtime'),
    ensureCrg: (runtime) => { installs.push(runtime); return true; },
    runCrg: (args, runOptions) => {
      builds.push({ args, runOptions });
      fs.mkdirSync(path.join(runOptions.cwd, '.code-review-graph'), { recursive: true });
      fs.writeFileSync(path.join(runOptions.cwd, '.code-review-graph', 'graph.db'), `graph-${builds.length}`);
      return { status: 0 };
    },
  };
  assert.strictEqual(prepareCrgForRead(repo, options), true, 'first demand synchronously prepares and builds');
  assert.strictEqual(builds.length, 1);
  assert.strictEqual(builds[0].args[0], 'build');
  assert.ok(!installs[0].version, 'first install is unpinned and requests the latest stable CRG');
  assert.ok(!installs[0].expectedVersion, 'first install must not carry an exact-version expectation');
  assert.strictEqual(installs[0].runtimeDir, path.join(options.pluginDataDir, 'crg-runtime'),
    'an unpinned first install lands in the legacy runtime directory that the updater promotes from');
  assert.strictEqual(path.dirname(builds[0].runOptions.crgCommand), path.join(installs[0].runtimeDir,
    process.platform === 'win32' ? 'Scripts' : 'bin'), 'refresh uses the same frozen runtime prepared by ensureCrg');
  assert.ok(installs[0].deadlineMs <= Date.now() + 570000);
  assert.ok(builds[0].runOptions.timeout <= 570000, 'refresh shares the hook preparation budget');
  assert.strictEqual(prepareCrgForRead(repo, options), true);
  assert.strictEqual(builds.length, 1, 'a repeated read reuses the verified graph');
  fs.writeFileSync(path.join(repo, 'tracked.js'), 'function changed() {}\n');
  assert.strictEqual(prepareCrgForRead(repo, options), true);
  assert.strictEqual(builds[1].args[0], 'update', 'tracked edits are detected at demand without forcing a full build');
  assert.strictEqual(prepareCrgForRead(repo, options), true);
  assert.strictEqual(builds.length, 2);

  let clock = 1000;
  fs.writeFileSync(path.join(repo, 'tracked.js'), 'function budgeted() {}\n');
  assert.strictEqual(prepareCrgForRead(repo, { ...options, deadlineMs: 2000, now: () => clock,
    ensureCrg: () => { clock = 1500; return true; },
  }), true);
  assert.strictEqual(builds.at(-1).runOptions.timeout, 500,
    'runtime preparation time is subtracted from the refresh budget');

  const failureDiagnostics = [];
  assert.strictEqual(prepareCrgForRead(repo, { ...options, diagnostics: failureDiagnostics,
    ensureCrg: () => false, runCrg: () => assert.fail('unready runtime must not refresh'),
  }), false);
  assert.strictEqual(failureDiagnostics.at(-1).code, 'runtime_prepare_failed');
  assert.strictEqual(prepareCrgForRead(tmp, { ensureCrg: () => assert.fail('non-Git must not prepare') }), false);
  process.env.CODEMAP_BOOST_DISABLE_GRAPH = '1';
  assert.strictEqual(prepareCrgForRead(repo, { ensureCrg: () => assert.fail('disabled must not prepare') }), false);
  delete process.env.CODEMAP_BOOST_DISABLE_GRAPH;
  assert.strictEqual(prepareCrgForRead(repo, { ...options, deadlineMs: Date.now() - 1,
    ensureCrg: () => assert.fail('exhausted budget must not install'),
  }), false);
  console.log('lazy_hooks.test.js PASS');
} finally {
  if (oldDisable === undefined) delete process.env.CODEMAP_BOOST_DISABLE_GRAPH;
  else process.env.CODEMAP_BOOST_DISABLE_GRAPH = oldDisable;
  fs.rmSync(tmp, { recursive: true, force: true });
}
