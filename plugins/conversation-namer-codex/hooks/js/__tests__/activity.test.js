'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { calendarDay } = require('../lib/activity');
const { armSession, readState, writeState } = require('../lib/state');
const { main: sessionStart } = require('../session_start');
const { queueNaming } = require('../user_prompt_submit');
const { deliverAfterTool, deliverAtInterrupt, deliverAtStop } = require('../desktop_delivery');

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'namer-activity-'));
const env = { ...process.env, PLUGIN_DATA: temporary };
delete env.CONVERSATION_NAMER_WORKER;
const beforeBoundary = Date.parse('2026-11-29T15:59:59.999Z');
const afterBoundary = beforeBoundary + 1;
const later = Date.parse('2026-12-01T00:00:00Z');
const base = '1109｜Chrome 启动页恢复';

function conversation(id, options = {}) {
  armSession({ source: 'startup', session_id: id }, env);
  const saved = { status: 'done', firstTurnId: 'first', baseTitle: base, title: base, ...options.state };
  writeState(id, saved, env);
  const task = { title: saved.title, opened: 0, updates: [], classified: 0 };
  const host = options.host ?? 'vscode';
  let turn;
  const dependencies = {
    env,
    async desktopWriter({ sessionId, title, turnId }) {
      assert.equal(host, 'vscode');
      assert.equal(sessionId, id);
      assert.equal(turnId, turn.id);
      task.updates.push(title);
      if (task.rejectWrite) return false;
      task.title = title;
      return true;
    },
    clientFactory() {
      task.opened += 1;
      return {
        async readThreadName() {
          return { source: host, originalTitle: task.title,
            createdAt: Date.parse('2026-11-15T00:00:00Z') / 1000, ...options.thread };
        },
        async readLatestTurn() { return turn; },
        async readTurnOpeningItems() { return options.openingItems ?? []; },
        async classifyProgress() {
          task.classified += 1;
          return task.classify ? task.classify() : { focus: null, stage: 'keep' };
        },
        async writeThreadName(_, title) {
          assert.notEqual(host, 'vscode');
          task.updates.push(title);
          if (!task.rejectWrite) task.title = title;
        },
        async close() {},
      };
    },
  };
  task.setTurn = (turnId, now, items = [{ type: 'userMessage', content: [{ type: 'text', text: '继续' }] }]) => {
    turn = { id: turnId, status: 'interrupted', startedAt: Math.floor(now / 1000), items };
  };
  task.prompt = (turnId, at, prompt = '继续') => queueNaming({
    hook_event_name: 'UserPromptSubmit', session_id: id, turn_id: turnId, prompt,
  }, { ...dependencies, now: () => at });
  task.stop = (turnId, at, message = '回复') => deliverAtStop({
    hook_event_name: 'Stop', session_id: id, turn_id: turnId, last_assistant_message: message,
  }, { ...dependencies, now: () => at });
  task.interrupt = (turnId, at) => deliverAtInterrupt({
    hook_event_name: 'Interrupt', session_id: id, turn_id: turnId,
  }, { ...dependencies, now: () => at });
  task.tool = (turnId, at, toolName = 'Bash') => deliverAfterTool({
    hook_event_name: 'PostToolUse', session_id: id, turn_id: turnId, tool_name: toolName,
  }, { ...dependencies, now: () => at });
  task.state = () => readState(id, env);
  return task;
}

function launcherCoverage() {
  const plugin = path.resolve(__dirname, '../../..');
  const preload = path.join(temporary, 'app-server-fixture.cjs');
  const hosted = path.join(temporary, 'hosted-title.json');
  // The manifest command and real runner receive host-shaped payloads. Stub only the outside App Server.
  fs.writeFileSync(preload, `
    Date.now = () => ${afterBoundary};
    const fs = require('node:fs');
    const appServer = require(${JSON.stringify(path.join(plugin, 'hooks/js/lib/app_server.js'))});
    appServer.createAppServer = () => ({
      async request(method, args) {
        const title = fs.readFileSync(process.env.NAMER_TEST_TITLE, 'utf8');
        if (method === 'initialize') return {};
        if (method === 'thread/read') return { thread: { id: args.threadId, name: title, source: 'cli', createdAt: 1604900000 } };
        if (method === 'thread/turns/list') return { data: [{ id: 'host-turn', startedAt: Math.floor(Date.now() / 1000),
          items: [{ type: 'userMessage', content: [{ type: 'text', text: 'New work' }] }] }] };
        if (method === 'thread/name/set') { fs.writeFileSync(process.env.NAMER_TEST_TITLE, args.name); return {}; }
        if (method === 'model/list') throw Error('Classifier unavailable');
        throw Error(method);
      },
      notify() {}, async close() {},
    });
  `);
  const { hooks } = require('../../../hooks/hooks.json');
  for (const event of ['UserPromptSubmit', 'PostToolUse', 'Stop', 'Interrupt']) {
    const id = `launcher-${event}`;
    const oldTitle = '1109｜Main issue';
    armSession({ source: 'startup', session_id: id }, env);
    writeState(id, { status: 'done', firstTurnId: 'first', baseTitle: oldTitle, title: oldTitle,
      lastActivityDate: '2020-11-09' }, env);
    fs.writeFileSync(hosted, oldTitle);
    const command = hooks[event][0].hooks[0].command.match(/^node "\$\{PLUGIN_ROOT\}\/([^"]+)" (\w+)$/u);
    assert.ok(command);
    const outcome = spawnSync(process.execPath, [path.join(plugin, command[1]), command[2]], {
      env: { ...env, PLUGIN_ROOT: plugin, NAMER_TEST_TITLE: hosted,
        NODE_OPTIONS: `--require="${preload.replace(/\\/g, '/')}"` },
      input: JSON.stringify({ hook_event_name: event, session_id: id, turn_id: 'host-turn',
        prompt: 'New work', last_assistant_message: 'A new reply', stop_hook_active: false, tool_name: 'Bash' }),
      encoding: 'utf8', timeout: 10000, windowsHide: process.platform === 'win32',
    });
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(outcome.stdout, '');
    assert.equal(fs.readFileSync(hosted, 'utf8'), '1109-1130｜Main issue');
    assert.equal(readState(id, env).title, '1109-1130｜Main issue');
  }
}

async function main() {
  assert.equal(calendarDay(beforeBoundary), '2026-11-29');
  assert.equal(calendarDay(afterBoundary), '2026-11-30');

  const desktop = conversation('boundary', { state: { title: `${base}｜待验收`, progressStage: 'review' } });
  desktop.setTurn('first', beforeBoundary);
  await desktop.stop('first', beforeBoundary);
  assert.deepEqual(desktop.updates, ['1109-1129｜Chrome 启动页恢复｜待验收']);
  await desktop.stop('first', afterBoundary);
  assert.equal(desktop.updates.length, 1, 'a replay without a timestamp cannot advance the date');
  desktop.setTurn('first', beforeBoundary, [{ type: 'agentMessage', text: '过午夜后的新回复', completedAtMs: afterBoundary }]);
  await desktop.stop('first', afterBoundary, '过午夜后的新回复');
  assert.deepEqual(desktop.updates, ['1109-1129｜Chrome 启动页恢复｜待验收', '1109-1130｜Chrome 启动页恢复｜待验收']);
  assert.equal(desktop.state().baseTitle, base);
  assert.equal(desktop.state().progressStage, 'review');
  assert.equal(desktop.state().lastActivityDate, '2026-11-30');
  await desktop.stop('first', later, '过午夜后的新回复');
  assert.equal(desktop.updates.length, 2, 'a persisted reply retains its recorded date when replayed');
  desktop.setTurn('same-date', afterBoundary);
  await desktop.prompt('same-date', afterBoundary);
  await desktop.stop('same-date', afterBoundary);
  assert.equal(desktop.updates.length, 2);
  desktop.setTurn('new-date', later);
  desktop.classify = () => {
    assert.equal(desktop.state().lastActivityDate, '2026-12-01');
    throw new Error('classifier unavailable');
  };
  await desktop.stop('new-date', later);
  assert.equal(desktop.title, '1109-1201｜Chrome 启动页恢复｜待验收');
  desktop.setTurn('change-stage', later);
  desktop.classify = () => ({ focus: '批量删除回归', stage: 'verify' });
  await desktop.stop('change-stage', later);
  assert.equal(desktop.title, '1109-1201｜Chrome 启动页恢复 - 批量删除回归 · 待验证');

  const cli = conversation('year', { host: 'cli', state: {
    baseTitle: '1228｜原始主题', title: '1228-1231｜原始主题 - 当前问题 · 待验证', progressFocus: '当前问题',
  } });
  const newYear = Date.parse('2026-12-31T16:00:00Z');
  cli.setTurn('canceled', newYear);
  await cli.prompt('canceled', newYear);
  await cli.interrupt('canceled', newYear);
  assert.deepEqual(cli.updates, ['1228-0101｜原始主题 - 当前问题 · 待验证']);
  assert.equal(cli.state().lastActivityDate, '2027-01-01');
  const jan2 = newYear + 86400000;
  cli.setTurn('another', jan2);
  await cli.interrupt('another', jan2);
  assert.equal(cli.state().title, '1228-0102｜原始主题 - 当前问题 · 待验证');
  await cli.prompt('another', newYear);
  assert.equal(cli.updates.length, 2, 'an older callback cannot undo a confirmed date');

  const sameDay = conversation('same-day', { state: { lastActivityDate: '2026-11-09' } });
  const nov9 = Date.parse('2026-11-09T00:00:00Z');
  sameDay.setTurn('same', nov9);
  await sameDay.prompt('same', nov9);
  await sameDay.interrupt('same', nov9);
  await sameDay.tool('same', nov9);
  assert.equal(sameDay.opened, 0);
  assert.deepEqual(sameDay.updates, []);

  const long = conversation('tool-crossing', { state: { lastActivityDate: '2026-11-29' } });
  long.setTurn('long-turn', beforeBoundary);
  await long.tool('long-turn', beforeBoundary);
  await long.tool('long-turn', afterBoundary, '');
  assert.equal(long.opened, 0);
  await long.tool('long-turn', afterBoundary);
  await long.tool('long-turn', afterBoundary);
  assert.equal(long.opened, 1);
  assert.deepEqual(long.updates, ['1109-1130｜Chrome 启动页恢复']);

  const attachment = conversation('attachment', { state: { lastActivityDate: '2026-11-29' } });
  attachment.setTurn('attachment', afterBoundary, [{ type: 'userMessage', content: [{ type: 'image', url: 'fixture' }] }]);
  await attachment.prompt('attachment', afterBoundary, '');
  assert.deepEqual(attachment.updates, ['1109-1130｜Chrome 启动页恢复']);

  const ack = conversation('ack', { state: { lastActivityDate: '2026-11-09' } });
  ack.setTurn('overlap', afterBoundary);
  await Promise.all([ack.prompt('overlap', afterBoundary), ack.prompt('overlap', afterBoundary), ack.stop('overlap', afterBoundary)]);
  assert.equal(ack.updates.length, 1);
  ack.setTurn('retry', later);
  ack.rejectWrite = true;
  await ack.prompt('retry', later);
  assert.equal(ack.state().lastActivityDate, '2026-11-30');
  ack.rejectWrite = false;
  await ack.stop('retry', later);
  assert.equal(ack.state().lastActivityDate, '2026-12-01');

  const optOut = conversation('opt-out', { state: { lastActivityDate: '2026-11-09' } });
  optOut.setTurn('disable', later);
  await optOut.prompt('disable', later, '请不要再自动更新这个对话的标题。');
  await optOut.stop('disable', later);
  assert.equal(optOut.state().progressDisabled, true);
  assert.equal(optOut.opened, 0);
  assert.deepEqual(optOut.updates, []);

  for (const [id, prompt] of [
    ['keep-title', 'Please keep this conversation title unchanged and continue verifying the fix.'],
    ['keep-title-zh', '这轮请保持当前对话标题不变，继续验证修复。'],
    ['no-tools', 'Please do not use tools and explain the design.'],
    ['no-tools-zh', '这次先别用工具。请解释设计。'],
    ['stop-for-one-turn', 'This time, please stop updating the title and review the fix.'],
  ]) {
    const task = conversation(id, { state: { lastActivityDate: '2026-11-29' } });
    task.setTurn('one', afterBoundary);
    await task.prompt('one', afterBoundary, prompt);
    await task.tool('one', afterBoundary);
    await task.stop('one', afterBoundary);
    await task.interrupt('one', afterBoundary);
    assert.equal(task.opened, 0, id);
    assert.deepEqual(task.updates, [], id);
    assert.equal(task.state().progressDisabled, undefined, id);
    task.setTurn('two', later);
    await task.prompt('two', later);
    assert.deepEqual(task.updates, ['1109-1201｜Chrome 启动页恢复'], id);
  }

  for (const [id, prompt, disabled] of [
    ['delegated-keep', 'Please keep this conversation title unchanged and continue verifying the fix.', undefined],
    ['delegated-disable', 'Stop updating the title for this conversation and continue verifying the fix.', true],
  ]) {
    const task = conversation(id, { state: { lastActivityDate: '2026-11-29' }, openingItems: [{
      type: 'functionCallOutput', name: 'send_message_to_thread', namespace: 'codex_app',
      output: `<codex_delegation><source_thread_id>caller</source_thread_id><input>${prompt}</input></codex_delegation>`,
    }] });
    task.setTurn(id, afterBoundary, []);
    await task.stop(id, afterBoundary);
    assert.deepEqual(task.updates, [], id);
    assert.equal(task.classified, 0, id);
    assert.equal(task.state().progressDisabled, disabled, id);
  }

  for (const [id, prompt] of [
    ['release-note-title', 'Stop updating the title of the release notes and verify the installer.'],
    ['attached-doc-title', 'Do not change the title of the attached document.'],
    ['quoted-phrase', 'Translate “Please keep this conversation title unchanged.” into Chinese.'],
  ]) {
    const task = conversation(id, { state: { lastActivityDate: '2026-11-29' } });
    task.setTurn(id, afterBoundary);
    await task.prompt(id, afterBoundary, prompt);
    assert.equal(task.state().progressDisabled, undefined, id);
    assert.deepEqual(task.updates, ['1109-1130｜Chrome 启动页恢复'], id);
  }

  for (const [id, state, thread] of [
    ['exact', { baseTitle: undefined, title: '1109｜Exact user title' }],
    ['disabled', { progressDisabled: true }],
    ['subagent', {}, { source: 'subagent:thread_spawn' }],
    ['child', {}, { parentThreadId: 'parent' }],
    ['ephemeral', {}, { ephemeral: true }],
    ['manual', {}],
    ['stale', {}],
  ]) {
    const task = conversation(id, { state, thread });
    task.setTurn(id === 'stale' ? 'next-turn' : 'event', later);
    if (id === 'manual') task.title = 'My manual title';
    await task.prompt('event', later);
    await task.stop('event', later);
    assert.deepEqual(task.updates, [], id);
    assert.equal(task.classified, 0, id);
  }

  const opening = conversation('opening');
  sessionStart({ hook_event_name: 'SessionStart', session_id: 'opening', source: 'resume' }, { env, writeContext() {} });
  opening.setTurn('empty', later, [{ type: 'reasoning' }]);
  await deliverAfterTool({ hook_event_name: 'PostToolUse', session_id: 'opening', turn_id: 'empty' }, { env });
  await opening.stop('empty', later, null);
  await opening.interrupt('empty', later);
  assert.deepEqual(opening.updates, []);

  const unowned = conversation('unknown', { state: { status: 'skipped' } });
  unowned.setTurn('event', later);
  await unowned.prompt('event', later);
  await unowned.stop('event', later);
  assert.equal(unowned.opened, 0);
  launcherCoverage();
}

main().finally(() => fs.rmSync(temporary, { recursive: true, force: true }))
  .catch((error) => { console.error(error); process.exitCode = 1; });
