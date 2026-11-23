import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTask } from '../lib/task-evaluator.js';

describe('TaskEvaluator Tests', () => {
  const dummyCard = {
    id: 'eval-card',
    doneMarker: 'DONE',
    blockedPrefix: 'BLOCKED:',
    progressPrefix: 'PROGRESS:',
    staleAfterMinutes: 30,
    maxWatchHours: 30
  };

  test('Marks Waiting when feedback doc does not exist', () => {
    const state = { lastStatus: 'Waiting' };
    const read = { exists: false, readable: false, content: '' };
    const res = evaluateTask(dummyCard, read, state, new Date());

    assert.equal(res.status, 'Waiting');
    assert.equal(res.shouldPoll, true);
  });

  test('Transitions to Running when doc exists and recently modified', () => {
    const state = { lastStatus: 'Waiting' };
    const now = new Date();
    const read = {
      exists: true,
      readable: true,
      content: 'PROGRESS: 阶段1',
      lastModifiedAt: new Date(now.getTime() - 5 * 60 * 1000).toISOString()
    };
    const res = evaluateTask(dummyCard, read, state, now);

    assert.equal(res.status, 'Running');
    assert.equal(res.shouldPoll, true);
    assert.equal(state.snapshot.completedStages, 1);
  });

  test('Transitions to Stale when doc unchanged beyond threshold', () => {
    const state = { lastStatus: 'Running' };
    const now = new Date();
    const read = {
      exists: true,
      readable: true,
      content: 'PROGRESS: 阶段1',
      lastModifiedAt: new Date(now.getTime() - 40 * 60 * 1000).toISOString()
    };
    const res = evaluateTask(dummyCard, read, state, now);

    assert.equal(res.status, 'Stale');
    assert.equal(res.shouldPoll, true);
  });

  test('Honors Stopped flag', () => {
    const state = { stopped: true, lastStatus: 'Stopped' };
    const read = { exists: true, readable: true, content: 'DONE' };
    const res = evaluateTask(dummyCard, read, state, new Date());

    assert.equal(res.status, 'Stopped');
    assert.equal(res.shouldPoll, false);
  });

  test('Transitions Blocked task to Running when feedback doc receives newer progress', () => {
    const now = new Date();
    const state = {
      lastStatus: 'Blocked',
      blockedAt: new Date(now.getTime() - 10 * 60 * 1000).toISOString(),
      snapshot: { terminalStatus: 'Blocked', blockedReason: '旧阻塞' }
    };
    const read = {
      exists: true,
      readable: true,
      content: `BLOCKED: 旧阻塞\nPROGRESS: 0/4 [14:07:52] 看板已启动任务执行\n`,
      lastModifiedAt: new Date(now.getTime() - 1 * 60 * 1000).toISOString()
    };
    const res = evaluateTask(dummyCard, read, state, now);

    assert.equal(res.status, 'Running');
    assert.equal(res.shouldPoll, true);
    assert.equal(state.blockedAt, null);
    assert.equal(state.snapshot.terminalStatus, null);
  });

  test('Maintains Blocked status when feedback doc still ends with BLOCKED', () => {
    const now = new Date();
    const state = { lastStatus: 'Running' };
    const read = {
      exists: true,
      readable: true,
      content: `PROGRESS: 阶段 1\nBLOCKED: 网络连接超时\n`,
      lastModifiedAt: new Date(now.getTime() - 2 * 60 * 1000).toISOString()
    };
    const res = evaluateTask(dummyCard, read, state, now);

    assert.equal(res.status, 'Blocked');
    assert.equal(res.shouldPoll, false);
    assert.equal(state.snapshot.terminalStatus, 'Blocked');
    assert.equal(state.snapshot.blockedReason, '网络连接超时');
  });

  test('Transitions Blocked task to Completed when feedback doc receives doneMarker', () => {
    const now = new Date();
    const state = { lastStatus: 'Blocked', blockedAt: new Date(now.getTime() - 10 * 60 * 1000).toISOString() };
    const read = {
      exists: true,
      readable: true,
      content: `BLOCKED: 临时问题\nDONE\n`,
      lastModifiedAt: new Date(now.getTime() - 1 * 60 * 1000).toISOString()
    };
    const res = evaluateTask(dummyCard, read, state, now);

    assert.equal(res.status, 'Completed');
    assert.equal(res.shouldPoll, false);
    assert.equal(state.blockedAt, null);
  });
});
