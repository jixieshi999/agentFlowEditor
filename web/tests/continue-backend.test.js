import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskMonitor } from '../lib/task-monitor.js';
import { LayoutStore } from '../lib/layout-store.js';
import { ChainStore } from '../lib/chain-store.js';

function makeMonitor(dir, execute) {
  const settings = {
    workDirectory: dir,
    taskSubdirectory: 'tasks',
    maxConcurrentTasks: 1,
    staleAfterMinutes: 30,
    maxWatchHours: 30
  };
  const layout = new LayoutStore();
  const chains = new ChainStore();
  return new TaskMonitor(() => settings, null, () => chains.load(dir), null, {
    layoutStore: layout,
    safeExecFn: execute
  });
}

function writeCard(dir, id, feedback) {
  const tasks = path.join(dir, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  fs.writeFileSync(path.join(tasks, `${id}.json`), JSON.stringify({
    schema: 1,
    id,
    title: id,
    source: 'codex',
    taskDoc: `tasks/${id}.md`,
    feedbackDoc: `tasks/${id}.feedback.md`,
    doneMarker: `DONE-${id}`,
    autoStart: true
  }), 'utf8');
  fs.writeFileSync(path.join(tasks, `${id}.md`), `# ${id}\n`, 'utf8');
  fs.writeFileSync(path.join(tasks, `${id}.feedback.md`), feedback, 'utf8');
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afe-continue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

test('continueTask starts a new run flagged as continuation and keeps the instruction', async t => {
  const dir = tempDir(t);
  writeCard(dir, 'A', 'PROGRESS: 开始\nBLOCKED: 缺少依赖\n');
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  assert.equal(monitor.findEntry('A').state.lastStatus, 'Blocked', '前置：任务应处于阻塞状态');

  await monitor.continueTask('A', { instruction: '  继续做剩下两个阶段  ' });

  const run = monitor.runs.latest(dir, 'A');
  assert.ok(run, '续跑必须产生新的 run 记录');
  assert.equal(run.continueRequested, true, 'run 必须标记为续跑');
  assert.equal(run.continueInstruction, '继续做剩下两个阶段', '补充说明应去空格后落盘');
});

test('continueTask without instruction records a null instruction', async t => {
  const dir = tempDir(t);
  writeCard(dir, 'B', 'BLOCKED: 卡住了\n');
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  await monitor.continueTask('B');

  const run = monitor.runs.latest(dir, 'B');
  assert.ok(run);
  assert.equal(run.continueRequested, true);
  assert.equal(run.continueInstruction, null);
});

test('continueTask refuses a completed task with status 400', async t => {
  const dir = tempDir(t);
  writeCard(dir, 'C', 'PROGRESS: 全部完成\nDONE-C\n');
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  assert.equal(monitor.findEntry('C').state.lastStatus, 'Completed');

  await assert.rejects(
    () => monitor.continueTask('C'),
    err => err.status === 400 && /已完成/.test(err.message)
  );
});

test('continueTask rejects an unknown task with status 404', async t => {
  const dir = tempDir(t);
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  t.after(() => monitor.stop());

  await assert.rejects(
    () => monitor.continueTask('does-not-exist'),
    err => err.status === 404
  );
});

test('continueTask truncates an oversized instruction to 1000 chars', async t => {
  const dir = tempDir(t);
  writeCard(dir, 'D', 'BLOCKED: 超长说明\n');
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  await monitor.continueTask('D', { instruction: 'x'.repeat(1500) });

  const run = monitor.runs.latest(dir, 'D');
  assert.ok(run);
  assert.equal(run.continueInstruction.length, 1000);
});

test('CLI 未登录时以退出码 0 结束，也必须判定为失败而不是"进程正常退出"', async t => {
  // 实测 codebuddy 未登录时：exitCode=0、stdout 为空、stderr 一行 Authentication required。
  // 若只看退出码，任务会显示「进程已退出，等待完成标记」，看起来像 agent 不干活。
  const dir = tempDir(t);
  writeCard(dir, 'E', 'BLOCKED: 需要登录\n');
  const monitor = makeMonitor(dir, async () => ({
    exitCode: 0,
    stdout: '',
    stderr: 'Authentication required. Please use /login command to sign in to your account'
  }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  await monitor.continueTask('E');

  const run = await waitFor(() => {
    const latest = monitor.runs.latest(dir, 'E');
    if (!latest) return null;
    return ['Failed', 'AwaitingCompletion', 'RetryWaiting', 'Cancelled'].includes(latest.status) ? latest : null;
  });

  assert.equal(run.status, 'Failed', '认证失败必须是终态失败，不能停在等待完成标记');
  assert.match(run.error || '', /登录/, '错误信息要告诉用户去登录');
  assert.equal(run.attempts.at(-1).errorType, 'AuthRequired');
});

test('普通退出码 0 且无认证错误时，仍进入等待完成标记（防止误判）', async t => {
  const dir = tempDir(t);
  writeCard(dir, 'F', 'BLOCKED: 普通失败\n');
  const monitor = makeMonitor(dir, async () => ({ exitCode: 0, stdout: '干活完毕', stderr: '' }));
  t.after(() => monitor.stop());

  await monitor.refresh();
  await monitor.continueTask('F');

  const run = await waitFor(() => {
    const latest = monitor.runs.latest(dir, 'F');
    if (!latest) return null;
    return latest.status === 'AwaitingCompletion' ? latest : null;
  });

  assert.equal(run.status, 'AwaitingCompletion');
  assert.equal(run.attempts.at(-1).errorType, null);
});
