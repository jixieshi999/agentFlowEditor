import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from './state-files.js';
import { isProcessAlive, killProcessTree } from './safe-exec.js';
import { extractCliSessionId, isStaleCliSessionError, detectAgentAuthError } from './chat-stream-parser.js';

export const ACTIVE_RUN_STATUSES = new Set(['Queued', 'Starting', 'Running', 'RetryWaiting', 'AwaitingCompletion']);
export const RUN_LABELS = { Queued: '排队中', Starting: '准备启动', Running: '运行中', RetryWaiting: '等待重试',
  AwaitingCompletion: '进程已退出，等待完成标记', Completed: '已完成', Failed: '执行失败', Cancelled: '已取消', Interrupted: '执行中断，待手动恢复' };

function readTailText(filePath, maxBytes = 16384) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    if (!stat.size) return '';
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

function readWorkerStatus(statusFile) {
  try {
    if (!statusFile || !fs.existsSync(statusFile)) return null;
    return JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch {
    return null;
  }
}

export class TaskRuns {
  constructor({ execute, ready, changed = () => {}, concurrency = () => 5 }) {
    this.execute = execute; this.ready = ready; this.changed = changed; this.concurrency = concurrency;
    this.runs = new Map(); this.loaded = new Set(); this.active = new Map(); this.closed = false;
    this.shutdownController = new AbortController();
    this.reattachedTimers = new Set();
  }

  file(run) { return path.join(run.workDirectory, '.state', 'runs', `${run.runId}.run.json`); }
  save(run) { writeJsonAtomic(this.file(run), run); }
  touch(run) { this.save(run); this.changed(run); }

  load(workDirectory) {
    if (this.loaded.has(workDirectory)) return;
    const dir = path.join(workDirectory, '.state', 'runs');
    const loaded = [];
    const toWatch = [];
    let needsPump = false;

    if (fs.existsSync(dir)) for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.run.json'))) {
      let run;
      try {
        let raw = fs.readFileSync(path.join(dir, file), 'utf8');
        if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
        run = JSON.parse(raw);
      } catch { throw new Error('运行记录损坏，请检查 .state/runs 后重试'); }
      if (!run?.runId || !/^[a-f0-9-]{36}$/.test(run.runId) || !run.taskId || !RUN_LABELS[run.status]) throw new Error('运行记录格式无效');
      run.workDirectory = workDirectory;
      if (['Starting', 'Running'].includes(run.status)) {
        const latestAttempt = run.attempts?.at(-1) || null;
        const statusFile = run.statusFile || latestAttempt?.statusFile || null;
        const statusData = readWorkerStatus(statusFile);
        const workerPid = statusData?.workerPid || run.workerPid || latestAttempt?.workerPid || null;
        const childPid = statusData?.childPid || run.pid || latestAttempt?.pid || null;

        if (statusData?.state === 'exited') {
          if (childPid && !run.pid) run.pid = childPid;
          if (workerPid && !run.workerPid) run.workerPid = workerPid;
          const attempt = latestAttempt || (() => {
            const next = { attempt: run.attempt || 1, startedAt: run.startedAt || run.createdAt, pid: childPid };
            run.attempts = Array.isArray(run.attempts) ? run.attempts : [];
            run.attempts.push(next);
            return next;
          })();
          this.applyProcessResult(run, attempt, statusData);
          this.save(run);
          if (run.status === 'RetryWaiting') needsPump = true;
        } else if (statusData && (isProcessAlive(workerPid) || isProcessAlive(childPid))) {
          if (childPid) {
            run.pid = childPid;
            if (latestAttempt) latestAttempt.pid = childPid;
          }
          if (workerPid) {
            run.workerPid = workerPid;
            if (latestAttempt) latestAttempt.workerPid = workerPid;
          }
          if (statusFile && !run.statusFile) run.statusFile = statusFile;
          run.status = 'Running';
          this.save(run);
          toWatch.push(run);
        } else {
          run.status = 'Interrupted'; run.finishedAt = new Date().toISOString(); run.error = '服务重启中断了运行监控，请手动恢复';
          this.save(run);
        }
      }
      loaded.push(run);
    }
    loaded.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const run of loaded) this.runs.set(run.runId, run);
    this.loaded.add(workDirectory);
    for (const run of toWatch) this.watchDetachedRun(run);
    if (needsPump) {
      queueMicrotask(() => { if (!this.closed) this.pump(); });
    }
  }

  history(workDirectory, taskId) {
    this.load(workDirectory);
    return [...this.runs.values()].filter(r => r.workDirectory === workDirectory && r.taskId.toLowerCase() === taskId.toLowerCase())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  latest(workDirectory, taskId) { return this.history(workDirectory, taskId)[0] || null; }

  enqueue(workDirectory, taskId, {
    maxRetries = 0,
    retryDelaySeconds = 5,
    fingerprint,
    requestId = null,
    continueRequested = false,
    continueInstruction = null,
    resumeFrom = null
  } = {}) {
    const latest = this.latest(workDirectory, taskId);
    if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) return latest;
    // An orphaned process must finish before an interrupted task can be replayed.
    if (latest?.status === 'Interrupted' && latest.pid) {
      try { process.kill(latest.pid, 0); throw new Error('上次任务进程仍在运行，请结束原进程后恢复'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const sourceRun = resumeFrom || latest;
    const now = new Date(Math.max(Date.now(), Date.parse(latest?.createdAt || 0) + 1)).toISOString();
    const lastAttempt = sourceRun?.attempts?.at(-1) || null;
    const run = {
      runId: crypto.randomUUID(),
      requestId,
      taskId,
      workDirectory,
      fingerprint,
      status: 'Queued',
      createdAt: now,
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      attempt: 0,
      attempts: [],
      pid: null,
      maxRetries,
      retryDelaySeconds,
      retryAt: null,
      error: null,
      exitCode: null,
      previousRunId: latest?.runId || null,
      continueRequested: Boolean(continueRequested),
      continueInstruction: continueRequested && typeof continueInstruction === 'string'
        ? (continueInstruction.trim() || null)
        : null,
      cliSessionId: continueRequested ? (sourceRun?.cliSessionId || null) : null,
      cliSessionAgent: continueRequested ? (sourceRun?.cliSessionAgent || null) : null,
      nativeFallbackUsed: false,
      resumeMode: null,
      resumeContextFile: null,
      priorError: continueRequested ? (sourceRun?.error || null) : null,
      priorExitCode: continueRequested ? (sourceRun?.exitCode ?? null) : null,
      priorLogTail: continueRequested ? (lastAttempt?.logTail || sourceRun?.logTail || null) : null,
      priorStdoutFile: continueRequested ? (lastAttempt?.stdoutFile || sourceRun?.stdoutFile || null) : null,
      priorStderrFile: continueRequested ? (lastAttempt?.stderrFile || sourceRun?.stderrFile || null) : null
    };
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

  applyProcessResult(run, attempt, result, { aborted = false } = {}) {
    attempt.finishedAt = result?.finishedAt || new Date().toISOString();
    attempt.exitCode = result?.exitCode ?? null;
    attempt.errorType = result?.errorType || (result?.timedOut ? 'TimedOut' : result?.exitCode !== 0 ? 'ExitFailure' : null);
    run.exitCode = result?.exitCode ?? null;

    const stdoutText = (result?.stdout || readTailText(attempt.stdoutFile || run.stdoutFile, 65536)).trim();
    const stderrText = (result?.stderr || readTailText(attempt.stderrFile || run.stderrFile, 65536)).trim();
    const foundSession = extractCliSessionId(run.cliSessionAgent || '', stdoutText, stderrText);
    if (foundSession) {
      run.cliSessionId = foundSession;
      attempt.cliSessionId = foundSession;
    }
    const combinedTail = [stderrText, stdoutText].filter(Boolean).join('\n').slice(-4096);
    if (combinedTail) {
      attempt.logTail = combinedTail;
      run.logTail = combinedTail;
    }

    // 有些 CLI（如 codebuddy）未登录时仍以退出码 0 结束，只在 stderr 留一行提示。
    // 这里把这种「成功退出但什么都没干」识别成失败，否则看板会显示进程正常退出。
    const authError = detectAgentAuthError(stderrText);
    if (authError && !attempt.errorType && !aborted && !result?.aborted) {
      attempt.errorType = 'AuthRequired';
    }

    if (aborted || result?.aborted) {
      if (run.status !== 'Interrupted') run.status = 'Cancelled';
      run.finishedAt = attempt.finishedAt;
      run.error = run.status === 'Interrupted' ? '运行监控已中断，请手动恢复' : '任务已取消';
    } else if (attempt.errorType) {
      const rawErr = [stderrText, stdoutText].filter(Boolean).join('\n').trim();
      if (attempt.errorType === 'AuthRequired') {
        // 认证问题重试没有意义，直接终态，并给出可操作的下一步。
        run.status = 'Failed';
        run.error = `CLI 未登录或登录已失效（${(authError || rawErr).slice(0, 120)}），请先在终端完成登录再点「继续跑」`;
        run.finishedAt = attempt.finishedAt;
        return;
      }
      if (
        attempt.errorType === 'ExitFailure'
        && attempt.resumeMode === 'native'
        && !run.nativeFallbackUsed
        && isStaleCliSessionError(rawErr)
      ) {
        run.cliSessionId = null;
        run.nativeFallbackUsed = true;
        run.status = 'RetryWaiting';
        run.retryAt = new Date().toISOString();
        run.error = '原生 CLI 会话已过期，正在切换为断点上下文续跑';
        return;
      }
      const errLines = rawErr.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
      const significant = errLines.filter(l => !l.toLowerCase().startsWith('warning:'));
      const firstErrLine = (significant.length > 0 ? significant : errLines).slice(0, 2).join('; ');
      run.error = result?.timedOut
        ? '任务进程执行超时'
        : result?.errorType === 'LaunchFailed'
        ? (result?.message ? `无法启动任务进程（${result.message}）` : '无法启动任务进程')
        : (firstErrLine
            ? `任务进程退出失败（退出码 ${run.exitCode ?? '-'}: ${firstErrLine.slice(0, 120)}）`
            : `任务进程退出失败（退出码 ${run.exitCode ?? '-'}）`);
      run.status = run.attempt <= run.maxRetries ? 'RetryWaiting' : 'Failed';
      if (run.status === 'RetryWaiting') run.retryAt = new Date(Date.now() + run.retryDelaySeconds * 1000).toISOString();
      else run.finishedAt = attempt.finishedAt;
    } else {
      run.status = 'AwaitingCompletion';
      run.processExitedAt = attempt.finishedAt;
    }
  }

  watchDetachedRun(run) {
    if (this.closed || this.active.has(run.runId)) return;
    const latestAttempt = run.attempts?.at(-1) || (() => {
      const next = { attempt: run.attempt || 1, startedAt: run.startedAt || run.createdAt, pid: run.pid || null };
      run.attempts = Array.isArray(run.attempts) ? run.attempts : [];
      run.attempts.push(next);
      return next;
    })();
    const statusFile = run.statusFile || latestAttempt.statusFile;
    if (!statusFile) return;

    const controller = new AbortController();
    this.active.set(run.runId, controller);

    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearInterval(timer);
        this.reattachedTimers.delete(timer);
        timer = null;
      }
      this.active.delete(run.runId);
      controller.signal.removeEventListener('abort', onCancel);
      this.shutdownController.signal.removeEventListener('abort', onShutdown);
    };

    const onCancel = () => {
      const current = readWorkerStatus(statusFile);
      const childPid = current?.childPid || run.pid || latestAttempt.pid;
      const workerPid = current?.workerPid || run.workerPid || latestAttempt.workerPid;
      if (childPid) killProcessTree(childPid);
      if (workerPid) killProcessTree(workerPid);
      cleanup();
      if (run.status !== 'Interrupted') run.status = 'Cancelled';
      run.finishedAt = new Date().toISOString();
      latestAttempt.finishedAt = run.finishedAt;
      run.error = '任务已取消';
      this.touch(run);
      if (!this.closed) this.pump();
    };

    const onShutdown = () => {
      cleanup();
    };

    controller.signal.addEventListener('abort', onCancel, { once: true });
    this.shutdownController.signal.addEventListener('abort', onShutdown, { once: true });

    const inspect = () => {
      if (this.closed || controller.signal.aborted) return;
      const statusData = readWorkerStatus(statusFile);
      const workerPid = statusData?.workerPid || run.workerPid || latestAttempt.workerPid;
      const childPid = statusData?.childPid || run.pid || latestAttempt.pid;
      if (childPid && run.pid !== childPid) {
        run.pid = childPid;
        latestAttempt.pid = childPid;
      }
      if (workerPid && run.workerPid !== workerPid) {
        run.workerPid = workerPid;
        latestAttempt.workerPid = workerPid;
      }

      if (statusData?.state === 'exited') {
        cleanup();
        this.applyProcessResult(run, latestAttempt, statusData);
        this.touch(run);
        if (!this.closed) this.pump();
        return;
      }

      if (!isProcessAlive(workerPid) && !isProcessAlive(childPid)) {
        const finalCheck = readWorkerStatus(statusFile);
        if (finalCheck?.state === 'exited') {
          inspect();
          return;
        }
        cleanup();
        run.status = 'Interrupted';
        run.finishedAt = new Date().toISOString();
        run.error = '后台任务进程已意外退出，请手动恢复';
        this.touch(run);
        if (!this.closed) this.pump();
      }
    };

    timer = setInterval(inspect, 250);
    timer.unref?.();
    this.reattachedTimers.add(timer);
    inspect();
  }

  async perform(run, controller) {
    let detached = false;
    try {
      run.attempt++; run.status = 'Starting'; run.pid = null; run.workerPid = null; run.retryAt = null;
      run.startedAt = new Date().toISOString(); run.error = null;
      const attempt = { attempt: run.attempt, startedAt: run.startedAt, pid: null, workerPid: null, statusFile: null };
      run.attempts.push(attempt); this.touch(run);
      let result;
      try {
        result = await this.execute(run, {
          signal: controller.signal,
          detachSignal: this.shutdownController.signal,
          onSpawn: ({ pid, workerPid, statusFile } = {}) => {
            run.pid = pid;
            run.workerPid = workerPid || null;
            run.statusFile = statusFile || null;
            attempt.pid = pid;
            attempt.workerPid = workerPid || null;
            attempt.statusFile = statusFile || null;
            run.status = 'Running';
            this.touch(run);
          }
        });
      } catch (error) {
        result = { exitCode: null, errorType: error.name === 'AbortError' ? 'Cancelled' : 'LaunchFailed', message: error.message };
      }
      if (result?.detached || (this.shutdownController.signal.aborted && !controller.signal.aborted && (run.statusFile || run.workerPid))) {
        detached = true;
        this.save(run);
        return;
      }
      if (this.closed) return;
      this.applyProcessResult(run, attempt, result, { aborted: controller.signal.aborted });
      this.touch(run);
    } finally {
      this.active.delete(run.runId);
      if (!detached && !this.closed) this.pump();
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

  close({ preserveDetached = false } = {}) {
    this.closed = true;
    clearTimeout(this.retryTimer);
    if (preserveDetached) {
      this.shutdownController.abort();
    }
    for (const timer of this.reattachedTimers) {
      clearInterval(timer);
    }
    this.reattachedTimers.clear();
    for (const [id, controller] of [...this.active.entries()]) {
      const run = this.runs.get(id);
      if (preserveDetached && (run?.statusFile || run?.workerPid)) {
        this.save(run);
        continue;
      }
      this.finish(run, 'Interrupted', '运行监控已中断，请手动恢复');
      controller.abort();
    }
  }
}
