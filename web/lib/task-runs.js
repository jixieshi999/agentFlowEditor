import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from './state-files.js';

export const ACTIVE_RUN_STATUSES = new Set(['Queued', 'Starting', 'Running', 'RetryWaiting', 'AwaitingCompletion']);
export const RUN_LABELS = { Queued: '排队中', Starting: '准备启动', Running: '运行中', RetryWaiting: '等待重试',
  AwaitingCompletion: '进程已退出，等待完成标记', Completed: '已完成', Failed: '执行失败', Cancelled: '已取消', Interrupted: '执行中断，待手动恢复' };

export class TaskRuns {
  constructor({ execute, ready, changed = () => {}, concurrency = () => 5 }) {
    this.execute = execute; this.ready = ready; this.changed = changed; this.concurrency = concurrency;
    this.runs = new Map(); this.loaded = new Set(); this.active = new Map(); this.closed = false;
  }

  file(run) { return path.join(run.workDirectory, '.state', 'runs', `${run.runId}.run.json`); }
  save(run) { writeJsonAtomic(this.file(run), run); }
  touch(run) { this.save(run); this.changed(run); }

  load(workDirectory) {
    if (this.loaded.has(workDirectory)) return;
    const dir = path.join(workDirectory, '.state', 'runs');
    const loaded = [];
    if (fs.existsSync(dir)) for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.run.json'))) {
      let run;
      try { run = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { throw new Error('运行记录损坏，请检查 .state/runs 后重试'); }
      if (!run?.runId || !/^[a-f0-9-]{36}$/.test(run.runId) || !run.taskId || !RUN_LABELS[run.status]) throw new Error('运行记录格式无效');
      run.workDirectory = workDirectory;
      if (['Starting', 'Running'].includes(run.status)) {
        run.status = 'Interrupted'; run.finishedAt = new Date().toISOString(); run.error = '服务重启中断了运行监控，请手动恢复';
        this.save(run);
      }
      loaded.push(run);
    }
    loaded.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const run of loaded) this.runs.set(run.runId, run);
    this.loaded.add(workDirectory);
  }

  history(workDirectory, taskId) {
    this.load(workDirectory);
    return [...this.runs.values()].filter(r => r.workDirectory === workDirectory && r.taskId.toLowerCase() === taskId.toLowerCase())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  latest(workDirectory, taskId) { return this.history(workDirectory, taskId)[0] || null; }

  enqueue(workDirectory, taskId, { maxRetries = 0, retryDelaySeconds = 5, fingerprint, requestId = null } = {}) {
    const latest = this.latest(workDirectory, taskId);
    if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) return latest;
    // An orphaned process must finish before an interrupted task can be replayed.
    if (latest?.status === 'Interrupted' && latest.pid) {
      try { process.kill(latest.pid, 0); throw new Error('上次任务进程仍在运行，请结束原进程后恢复'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const now = new Date(Math.max(Date.now(), Date.parse(latest?.createdAt || 0) + 1)).toISOString();
    const run = { runId: crypto.randomUUID(), requestId, taskId, workDirectory, fingerprint, status: 'Queued',
      createdAt: now, queuedAt: now, startedAt: null, finishedAt: null, attempt: 0, attempts: [], pid: null,
      maxRetries, retryDelaySeconds, retryAt: null, error: null, exitCode: null, previousRunId: latest?.runId || null };
    this.save(run); this.runs.set(run.runId, run); this.changed(run);
    return run;
  }

  pump() {
    if (this.closed) return;
    const considered = new Set();
    while (this.active.size < this.concurrency()) {
      const run = [...this.runs.values()].find(r => !this.active.has(r.runId) && !considered.has(r.runId)
        && (r.status === 'Queued' || (r.status === 'RetryWaiting' && Date.parse(r.retryAt) <= Date.now())));
      if (!run) break;
      considered.add(run.runId);
      const reason = this.ready(run);
      if (reason) { if (run.waitingReason !== reason) { run.waitingReason = reason; this.touch(run); } continue; }
      run.waitingReason = null;
      const controller = new AbortController();
      this.active.set(run.runId, controller);
      this.perform(run, controller).catch(() => {
        run.status = 'Interrupted'; run.error = '无法保存运行状态，已暂停执行'; this.changed(run);
      });
    }
    clearTimeout(this.retryTimer);
    const next = [...this.runs.values()].filter(r => r.status === 'RetryWaiting' && Date.parse(r.retryAt) > Date.now())
      .map(r => Date.parse(r.retryAt));
    if (next.length) { this.retryTimer = setTimeout(() => this.pump(), Math.max(1, Math.min(...next) - Date.now())); this.retryTimer.unref?.(); }
  }

  async perform(run, controller) {
    try {
      run.attempt++; run.status = 'Starting'; run.pid = null; run.retryAt = null;
      run.startedAt = new Date().toISOString(); run.error = null;
      const attempt = { attempt: run.attempt, startedAt: run.startedAt, pid: null };
      run.attempts.push(attempt); this.touch(run);
      let result;
      try {
        result = await this.execute(run, {
          signal: controller.signal,
          onSpawn: ({ pid }) => { run.pid = pid; attempt.pid = pid; run.status = 'Running'; this.touch(run); }
        });
      } catch (error) {
        result = { exitCode: null, errorType: error.name === 'AbortError' ? 'Cancelled' : 'LaunchFailed', message: error.message };
      }
      if (this.closed) return;
      attempt.finishedAt = new Date().toISOString(); attempt.exitCode = result.exitCode ?? null;
      attempt.errorType = result.errorType || (result.timedOut ? 'TimedOut' : result.exitCode !== 0 ? 'ExitFailure' : null);
      run.exitCode = result.exitCode ?? null;
      if (controller.signal.aborted) {
        if (run.status !== 'Interrupted') run.status = 'Cancelled';
        run.finishedAt = attempt.finishedAt; run.error = run.status === 'Interrupted' ? '运行监控已中断，请手动恢复' : '任务已取消';
      } else if (attempt.errorType) {
        const rawErr = (result.stderr || result.stdout || '').trim();
        const errLines = rawErr.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
        const significant = errLines.filter(l => !l.toLowerCase().startsWith('warning:'));
        const firstErrLine = (significant.length > 0 ? significant : errLines).slice(0, 2).join('; ');
        run.error = result.timedOut
          ? '任务进程执行超时'
          : result.errorType === 'LaunchFailed'
          ? (result.message ? `无法启动任务进程（${result.message}）` : '无法启动任务进程')
          : (firstErrLine
              ? `任务进程退出失败（退出码 ${run.exitCode ?? '-'}: ${firstErrLine.slice(0, 120)}）`
              : `任务进程退出失败（退出码 ${run.exitCode ?? '-'}）`);
        run.status = run.attempt <= run.maxRetries ? 'RetryWaiting' : 'Failed';
        if (run.status === 'RetryWaiting') run.retryAt = new Date(Date.now() + run.retryDelaySeconds * 1000).toISOString();
        else run.finishedAt = attempt.finishedAt;
      } else { run.status = 'AwaitingCompletion'; run.processExitedAt = attempt.finishedAt; }
      this.touch(run);
    } finally {
      this.active.delete(run.runId);
      this.pump();
    }
  }

  finish(run, status, error = null) {
    if (!run || run.status === status) return;
    run.status = status; run.error = error; run.finishedAt = new Date().toISOString(); this.touch(run);
  }

  cancel(workDirectory, taskId) {
    const run = this.latest(workDirectory, taskId);
    if (!run || !ACTIVE_RUN_STATUSES.has(run.status)) return;
    const controller = this.active.get(run.runId);
    if (controller) controller.abort();
    else this.finish(run, 'Cancelled', '任务已取消');
  }

  close() {
    this.closed = true; clearTimeout(this.retryTimer);
    for (const [id, controller] of this.active) {
      const run = this.runs.get(id); this.finish(run, 'Interrupted', '运行监控已中断，请手动恢复'); controller.abort();
    }
  }
}
