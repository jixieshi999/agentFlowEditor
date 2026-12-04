import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml } from '../public/js/utils.js';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');

function loadApp({ fetchImpl, promptImpl } = {}) {
  const notices = [];
  const context = {
    document: { getElementById: () => null, addEventListener() {}, querySelectorAll: () => [] },
    localStorage: { getItem: () => null },
    SSEClient: class {},
    formatLocalDate,
    formatRelativeTime,
    formatDateTime,
    escapeHtml,
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({ tasks: [] }) })),
    showToast: text => notices.push(text)
  };
  if (promptImpl) context.window = { prompt: promptImpl };
  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, context);
  App.prototype.init = () => {};
  return { app: new App(), notices };
}

test('canContinueTask allows only Blocked, TimedOut and Stopped', () => {
  const { app } = loadApp();
  for (const status of ['Blocked', 'TimedOut', 'Stopped']) {
    assert.equal(app.canContinueTask({ status }), true, `${status} 应可续跑`);
  }
  for (const status of ['Waiting', 'Running', 'Stale', 'Completed', 'Invalid']) {
    assert.equal(app.canContinueTask({ status }), false, `${status} 不应可续跑`);
  }
  assert.equal(app.canContinueTask(null), false);
  assert.equal(app.canContinueTask({}), false);
});

test('renderContinueActionsHtml emits continue and rerun buttons only for resumable tasks', () => {
  const { app } = loadApp();
  const html = app.renderContinueActionsHtml({ id: 't1', status: 'Blocked' }, false);
  assert.match(html, /btn-continue/);
  assert.match(html, /btn-restart/);
  assert.match(html, /data-id="t1"/);
  assert.match(html, /继续跑/);

  assert.equal(app.renderContinueActionsHtml({ id: 't2', status: 'Completed' }, false), '');
  assert.equal(app.renderContinueActionsHtml({ id: 't3', status: 'Running' }, false), '');
});

test('continueTask posts the instruction to the continue endpoint and applies the snapshot', async () => {
  const calls = [];
  const { app } = loadApp({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ tasks: [{ id: 't1', status: 'Running' }] }) };
    }
  });
  let applied = null;
  app.handleSnapshot = snapshot => { applied = snapshot; };

  await app.continueTask('t1', '接着上次做');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/tasks/t1/continue');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body), { instruction: '接着上次做' });
  assert.deepEqual(applied, { tasks: [{ id: 't1', status: 'Running' }] });
});

test('continueTask sends a null instruction when none is provided', async () => {
  const bodies = [];
  const { app } = loadApp({
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ tasks: [] }) };
    }
  });
  app.handleSnapshot = () => {};
  await app.continueTask('t1');
  assert.deepEqual(bodies, [{ instruction: null }]);
});

test('handleContinueTask skips the request when the prompt is cancelled', async () => {
  const urls = [];
  const { app } = loadApp({
    fetchImpl: async url => { urls.push(url); return { ok: true, json: async () => ({}) }; },
    promptImpl: () => null
  });
  app.snapshot = { tasks: [{ id: 't1', status: 'Blocked' }] };
  await app.handleContinueTask('t1');
  assert.equal(urls.length, 0, '取消时不得发起请求');
});

test('handleContinueTask sends the trimmed instruction when confirmed', async () => {
  const bodies = [];
  const { app } = loadApp({
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({}) };
    },
    promptImpl: () => '  只改测试  '
  });
  app.snapshot = { tasks: [{ id: 't1', status: 'TimedOut' }] };
  app.handleSnapshot = () => {};
  await app.handleContinueTask('t1');
  assert.deepEqual(bodies, [{ instruction: '只改测试' }]);
});

test('handleContinueTask treats a blank prompt as continue without instruction', async () => {
  const bodies = [];
  const { app } = loadApp({
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({}) };
    },
    promptImpl: () => '   '
  });
  app.snapshot = { tasks: [{ id: 't1', status: 'Stopped' }] };
  app.handleSnapshot = () => {};
  await app.handleContinueTask('t1');
  assert.deepEqual(bodies, [{ instruction: null }]);
});

test('promptContinueInstruction mentions session resume when a CLI session exists', () => {
  let seenHint = '';
  const { app } = loadApp({ promptImpl: hint => { seenHint = hint; return ''; } });
  app.promptContinueInstruction({ id: 't1', status: 'Blocked', cliSessionId: 'sess-1' });
  assert.match(seenHint, /上次会话/);
  app.promptContinueInstruction({ id: 't2', status: 'Blocked' });
  assert.doesNotMatch(seenHint, /上次会话/);
});

test('task table row renders continue and rerun buttons only for resumable statuses', () => {
  const { app } = loadApp();
  const now = new Date().toISOString();
  const base = { id: 't1', title: '阻塞任务', source: 'codex', createdAt: now, lastChangedAt: now };

  for (const status of ['Blocked', 'TimedOut', 'Stopped']) {
    const html = app.renderTaskTableRowHtml({ ...base, status });
    assert.match(html, /btn-continue/, `${status} 应渲染继续跑`);
    assert.match(html, /btn-restart/, `${status} 应渲染重新跑`);
  }

  for (const status of ['Waiting', 'Running', 'Completed', 'Stale']) {
    const html = app.renderTaskTableRowHtml({ ...base, status });
    assert.doesNotMatch(html, /btn-continue/, `${status} 不应渲染继续跑`);
  }
});
