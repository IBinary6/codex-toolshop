'use strict';

const { createHash } = require('crypto');
const { delegationPrompt, latestPrompt } = require('./first_prompt');
const { validatedSessionId } = require('./guidance');
const { claimStep, hasStep, readState, releaseStep, writeState } = require('./state');

const OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_PREFIX = /^(\d{4})(?:-(\d{4}))?(?=｜)/u;
const HOOK_READ_TIMEOUT_MS = 1500;
const STOP_TITLE_UPDATES = [
  /^stop\s+(?:automatically\s+)?(?:(?:updating|changing)\s+(?:the\s+)?title(?:\s+(?:for|of)\s+this\s+(?:conversation|thread|task))?|renaming\s+this\s+(?:conversation|thread|task))$/iu,
  /^(?:disable\s+automatic\s+(?:title\s+updates|(?:conversation\s+)?naming)(?:\s+for\s+this\s+(?:conversation|thread|task))?|never\s+(?:automatically\s+)?rename\s+this\s+(?:conversation|thread|task))$/iu,
  /^(?:别再|不要再|停止|以后不要|今后不要)(?:自动)?(?:(?:更新|修改|更改|改)(?:(?:这个|当前|本)(?:对话|会话|任务)(?:的)?)?标题|重命名(?:这个|当前|本)(?:对话|会话|任务))$/u,
  /^(?:关闭|禁用)自动(?:命名|更新标题|改标题)$/u,
];
const SUPPRESS_THIS_TURN = [
  /^(?:keep|leave)\s+(?:the\s+|this\s+)?(?:(?:conversation|thread|task)(?:['’]s)?\s+)?title(?:\s+of\s+this\s+(?:conversation|thread|task))?\s+(?:unchanged|as is)$/iu,
  /^(?:do not|don['’]t)\s+(?:automatically\s+)?(?:(?:change|update)\s+(?:the\s+|this\s+)?(?:(?:conversation|thread|task)\s+)?title(?:\s+of\s+this\s+(?:conversation|thread|task))?|rename\s+this\s+(?:conversation|thread|task))$/iu,
  /^(?:(?:do not|don['’]t|never)\s+(?:use|call|invoke)\s+(?:any\s+)?tools|no\s+(?:tools|tool calls))\b/iu,
  /^(?:answer|respond|continue)\b[^.!?]*\bwithout\s+(?:using|calling)\s+(?:any\s+)?tools\b/iu,
  /^(?:保持(?:(?:这个|当前|本)(?:对话|会话|任务)(?:的)?)?标题不变|(?:不要|别|不用|无需)(?:自动)?(?:(?:更新|修改|更改|改)(?:(?:这个|当前|本)(?:对话|会话|任务)(?:的)?)?标题|重命名(?:这个|当前|本)(?:对话|会话|任务)))$/u,
  /^(?:(?:不要|别|禁止|无需)(?:使用|调用|动用|用)|不用)(?:任何)?工具/u,
];
// 现有标题最多 120 个字符，完整的日期范围增加 5 个字符。
const MAX_WRITTEN_TITLE_LENGTH = 125;

/** 返回 UTC 加固定偏移后的日历日期，供完整日期比较；标题仅显示月日。 */
function calendarDay(timestamp) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp + OFFSET_MS);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) return null;
  return date.toISOString().slice(0, 10);
}

function monthDay(day) { return day.slice(5).replace('-', ''); }

function dayInYear(mmdd, year) {
  const day = `${year}-${mmdd.slice(0, 2)}-${mmdd.slice(2)}`;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day) ? day : null;
}

function nearestDay(mmdd, anchor, pastOnly) {
  const year = Number(anchor.slice(0, 4));
  // 旧状态只有月日。考虑闰年及相邻年份，避免按标题中的四位数字排序。
  const dates = [];
  for (let offset = -8; offset <= (pastOnly ? 0 : 8); offset += 1) {
    const day = dayInYear(mmdd, year + offset);
    if (day && (!pastOnly || day <= anchor)) dates.push(day);
  }
  return dates.reduce((nearest, day) => !nearest
    || Math.abs(Date.parse(anchor) - Date.parse(day)) < Math.abs(Date.parse(anchor) - Date.parse(nearest))
    ? day : nearest, null);
}

/** baseTitle 保留最初的日期与主题。进展更新时使用当前已确认的日期前缀。 */
function datedBase(state) {
  const first = state.baseTitle?.match(DATE_PREFIX);
  const current = state.title?.match(DATE_PREFIX);
  if (!first || !current || first[1] !== current[1]) return null;
  const base = current[0] + state.baseTitle.slice(first[0].length);
  return state.title === base || state.title.startsWith(`${base} - `) || state.title.startsWith(`${base}｜`)
    ? base : null;
}

function targetTitle(state, day, observedDay, createdAt) {
  const current = datedBase(state);
  if (!current || !day) return null;
  const prefix = current.match(DATE_PREFIX);
  const created = calendarDay(createdAt * 1000);
  const previous = state.lastActivityDate ?? (prefix[2]
    ? nearestDay(prefix[2], observedDay, true)
    : nearestDay(prefix[1], created ?? day, !created));
  if (!previous || day <= previous) return null;
  return `${prefix[1]}-${monthDay(day)}${state.title.slice(prefix[0].length)}`;
}

function textPresent(value) { return typeof value === 'string' && Boolean(value.trim()); }

/** 直接识别明确指令，让禁止改标题或使用工具的请求先于任何 RPC 生效。 */
function requestedSuppression(prompt) {
  if (!textPresent(prompt)) return null;
  const clauses = prompt.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”\n]*”|"[^"\n]*"/gu, '')
    .split(/[.!?;。！？；,，\n]+|\s+(?:and|but)\s+|但是|但(?=请|这次|这轮|先|保持|不要|别|不用|无需|停止)|并且|然后/iu);
  let scope = null;
  let singleTurn = false;
  for (const clause of clauses) {
    const instruction = clause.trim().replace(/^(?:please\s+|请)/iu, '');
    const turnHint = /^(?:this (?:time|turn)|for this turn)\b\s*|^(?:这次|这轮|本轮|本次)/iu;
    const current = instruction.replace(turnHint, '');
    if (!current && turnHint.test(instruction)) {
      singleTurn = true;
      continue;
    }
    const action = current.replace(/^(?:please\s+|请|先)+/iu, '').trim();
    if (STOP_TITLE_UPDATES.some(pattern => pattern.test(action))) {
      if (!singleTurn && current === instruction) return 'conversation';
      scope = 'turn';
    } else if (SUPPRESS_THIS_TURN.some(pattern => pattern.test(action))) scope = 'turn';
    singleTurn = false;
  }
  return scope;
}

function suppressionMarker(turnId) {
  return `activity-suppressed-${createHash('sha256').update(turnId).digest('hex')}`;
}

function turnSuppressed(sessionId, turnId, env) {
  return hasStep(sessionId, suppressionMarker(turnId), env);
}

function suppressTurn(scope, sessionId, turnId, state, env) {
  claimStep(sessionId, suppressionMarker(turnId), env);
  if (scope !== 'conversation') return;
  const saved = readState(sessionId, env);
  if (saved?.status === 'done' && saved.title === state.title && !saved.progressDisabled) {
    writeState(sessionId, { ...saved, progressDisabled: true }, env);
  }
}

function hasUserContent(item) {
  return item.type === 'userMessage' && Array.isArray(item.content) && item.content.some(
    part => part.type === 'text' ? textPresent(part.text) : typeof part.type === 'string',
  );
}

function activityTime(kind, input, turn, observedAt, freshStop) {
  if (kind === 'prompt') return textPresent(input.prompt) || turn.items?.some(hasUserContent) ? observedAt : null;
  if (kind === 'tool') return observedAt;
  if (kind === 'stop' && textPresent(input.last_assistant_message)) {
    // 宿主可重复触发 Stop。优先使用当前轮对应回复的记录，避免把迟到的重复事件计入新一天。
    const reply = [...(turn.items ?? [])].reverse().find((item) => item.type === 'agentMessage'
      && item.text === input.last_assistant_message);
    return reply?.completedAtMs ?? (Number.isSafeInteger(turn.completedAt) ? turn.completedAt * 1000 : undefined)
      ?? reply?.startedAtMs ?? (freshStop ? observedAt : null);
  }
  if (kind !== 'interrupt') return null;
  // 取消本身不算活动，只补计该轮已记录的请求或回复。
  let latest = null;
  for (const item of turn.items ?? []) {
    const request = hasUserContent(item)
      || textPresent(delegationPrompt(item, 'send_message_to_thread'));
    const reply = item.type === 'agentMessage' && textPresent(item.text);
    if (!request && !reply) continue;
    const time = item.completedAtMs ?? item.startedAtMs ?? (request ? turn.startedAt * 1000 : null);
    if (Number.isSafeInteger(time) && time > latest) latest = time;
  }
  return latest;
}

function mainThread(thread) {
  return !thread.ephemeral && !thread.parentThreadId
    && !/^subagent/i.test(typeof thread.source === 'string' ? thread.source : '')
    && !(thread.source && typeof thread.source === 'object' && 'subAgent' in thread.source);
}

/** 在当前轮有真实请求或回复时推进日期。写入并确认后才更新插件状态。 */
async function refreshActivity(kind, input, state, {
  env, observedAt, clientFactory, desktopWriter,
}) {
  if (state?.status !== 'done' || state.progressDisabled || !state.firstTurnId) return;
  const base = datedBase(state);
  if (!base) return;
  const turnId = validatedSessionId({ session_id: input.turn_id });
  const day = calendarDay(observedAt);
  if (!turnId || !day || (kind === 'prompt' && typeof input.prompt !== 'string')
    || (kind === 'stop' && !textPresent(input.last_assistant_message))) return;
  if (kind === 'prompt') {
    const scope = requestedSuppression(input.prompt);
    if (scope) {
      suppressTurn(scope, input.session_id, turnId, state, env);
      return;
    }
  }
  if (turnSuppressed(input.session_id, turnId, env)) return;
  let freshStop = false;
  if (kind === 'stop') {
    // 即使当前日期已经确认，也记录这条回复，避免缺少时间戳的重复 Stop 在午夜后被当成新回复。
    const key = createHash('sha256').update(`${turnId}\n${input.last_assistant_message}`).digest('hex');
    freshStop = claimStep(input.session_id, `activity-stop-${key}`, env);
  }
  if (state.lastActivityDate >= day) return;
  if (kind === 'tool') {
    // 已有标题时，工具回调只在日期可能变化时检查一次。真正的请求或 Stop 仍可在失败后重试。
    const datePrefix = base.match(DATE_PREFIX);
    if (!textPresent(input.tool_name) || (!state.lastActivityDate && (datePrefix[2] ?? datePrefix[1]) === monthDay(day))) return;
    const key = createHash('sha256').update(turnId).digest('hex');
    if (!claimStep(input.session_id, `activity-tool-${day}-${key}`, env)) return;
  }

  const createClient = clientFactory || require('./naming').createNamingClient;
  let client;
  try {
    client = createClient({ timeoutMs: HOOK_READ_TIMEOUT_MS });
    const [thread, turn] = await Promise.all([client.readThreadName(input.session_id), client.readLatestTurn(input.session_id)]);
    if (!mainThread(thread) || thread.originalTitle !== state.title || turn?.id !== turnId) return;
    let openingItems;
    if (kind !== 'prompt') {
      let request = latestPrompt(turn.items);
      if (request === null) {
        try {
          openingItems = await client.readTurnOpeningItems(input.session_id, turnId);
          request = latestPrompt(openingItems);
        } catch {
          // 旧存储可能不支持分页，仍可使用当前事件或已有摘要中的活动证据。
        }
      }
      const scope = requestedSuppression(request);
      if (scope) {
        suppressTurn(scope, input.session_id, turnId, state, env);
        return;
      }
    }
    const evidence = openingItems ? { ...turn, items: [...(turn.items ?? []), ...openingItems] } : turn;
    const activityDay = calendarDay(activityTime(kind, input, evidence, observedAt, freshStop));
    const title = activityDay && activityDay <= day ? targetTitle(state, activityDay, day, thread.createdAt) : null;
    if (!title || title === state.title) return;

    const marker = `activity-${activityDay}`;
    if (!claimStep(input.session_id, marker, env)) return;
    try {
      const [currentThread, latest] = await Promise.all([
        client.readThreadName(input.session_id), client.readLatestTurn(input.session_id),
      ]);
      if (!mainThread(currentThread) || currentThread.originalTitle !== state.title || latest?.id !== turnId) return;
      const saved = readState(input.session_id, env);
      if (saved?.status !== 'done' || saved.title !== state.title || saved.progressDisabled
        || turnSuppressed(input.session_id, turnId, env)) return;
      if (currentThread.source === 'vscode') {
        const write = desktopWriter || require('./desktop_title').writeDesktopTitle;
        const timeoutMs = kind === 'interrupt' ? 1000 : 2400;
        if (!await write({ sessionId: input.session_id, turnId, title }, { env, timeoutMs })) return;
      } else {
        await client.writeThreadName(input.session_id, title);
        if ((await client.readThreadName(input.session_id)).originalTitle !== title) return;
      }
      const current = readState(input.session_id, env);
      if (current?.title === saved.title) {
        writeState(input.session_id, { ...current, title, lastActivityDate: activityDay }, env);
      }
    } finally {
      releaseStep(input.session_id, marker, env);
    }
  } catch {
    // 日期更新失败不影响会话；后续宿主事件仍可以推进日期。
  } finally {
    await client?.close().catch(() => {});
  }
}

module.exports = { calendarDay, monthDay, datedBase, mainThread, refreshActivity,
  requestedSuppression, suppressTurn, turnSuppressed, MAX_WRITTEN_TITLE_LENGTH };
