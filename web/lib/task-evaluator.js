/**
 * @typedef {'Waiting'|'Running'|'Stale'|'Completed'|'Blocked'|'TimedOut'|'Stopped'|'Invalid'} TaskStatus
 */

import { parseFeedback } from './feedback-parser.js';

/**
 * Applies task status rules and mutates application-owned state only.
 *
 * @param {object} card
 * @param {{ exists: boolean, readable: boolean, content: string, lastModifiedAt?: string|null, truncated?: boolean, error?: string|null }} read
 * @param {object} state
 * @param {Date} [now]
 * @returns {{ status: TaskStatus, snapshot: object, shouldPoll: boolean, message: string|null }}
 */
export function evaluateTask(card, read, state, now = new Date(), gate = {}) {
  const nowIso = now.toISOString();

  if (!state.firstSeenAt) {
    state.firstSeenAt = nowIso;
  }
  if (!state.watchStartedAt) {
    state.watchStartedAt = state.firstSeenAt;
  }

  if (state.stopped) {
    return setResult(state, 'Stopped', false);
  }

  if (gate.startRequired) {
    return setResult(state, 'Waiting', true, '等待手动启动');
  }

  if (Array.isArray(gate.blockedBy) && gate.blockedBy.length > 0) {
    return setResult(state, 'Waiting', true, `等待前置任务完成：${gate.blockedBy.join('、')}`);
  }

  if (state.lastStatus === 'Completed' || state.lastStatus === 'TimedOut') {
    return setResult(state, state.lastStatus, false);
  }

  state.lastCheckedAt = nowIso;

  if (read.readable) {
    state.snapshot = parseFeedback(read.content, card);
    state.lastChangedAt = read.lastModifiedAt || nowIso;
    state.lastReadTruncated = !!read.truncated;

    if (state.snapshot.terminalStatus === 'Completed') {
      state.completedAt = state.completedAt || nowIso;
      state.blockedAt = null;
      return setResult(state, 'Completed', false);
    }

    if (state.snapshot.terminalStatus === 'Blocked') {
      state.blockedAt = state.blockedAt || nowIso;
      state.completedAt = null;
      return setResult(state, 'Blocked', false);
    }

    state.blockedAt = null;
  }

  const watchStarted = new Date(state.watchStartedAt);
  const totalWatchHours = (now.getTime() - watchStarted.getTime()) / (1000 * 60 * 60);
  if (totalWatchHours > card.maxWatchHours) {
    return setResult(state, 'TimedOut', false);
  }

  if (!read.exists) {
    return setResult(state, 'Waiting', true);
  }

  if (!read.readable) {
    const keepStatus = state.lastStatus === 'Waiting' ? 'Waiting' : state.lastStatus;
    return setResult(state, keepStatus, true, read.error);
  }

  const changed = state.lastChangedAt ? new Date(state.lastChangedAt) : null;
  const staleMinutes = changed ? (now.getTime() - changed.getTime()) / (1000 * 60) : 0;
  const isStale = staleMinutes > card.staleAfterMinutes;

  return setResult(state, isStale ? 'Stale' : 'Running', true);
}

function setResult(state, status, shouldPoll, message = null) {
  state.lastStatus = status;

  if (state.lastReadTruncated) {
    const warning = '文件超过 5 MB，仅检查末尾 1 MB；进度与代码围栏上下文可能不完整';
    message = message ? `${message}；${warning}` : warning;
  }

  return {
    status,
    snapshot: state.snapshot || {
      progressLines: [],
      previewLines: [],
      terminalStatus: null,
      blockedReason: null,
      completedStages: 0,
      lastProgress: null
    },
    shouldPoll,
    message
  };
}
