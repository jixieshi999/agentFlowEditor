import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { parseCard } from './card-parser.js';
import { evaluateTask } from './task-evaluator.js';
import { parseFeedback } from './feedback-parser.js';
import { readTaskCommandAt, buildTaskPrompt, buildContinuePrompt, buildResumeContextMarkdown } from './command-writer.js';
import { buildPresetCommand, getPresetPrompt, taskCommandPath } from './task-exec-sync.js';
import { tokenizeCommandLine } from './task-command-line.js';
import { appendSessionResumeArgs, buildCommand, isValidCliSessionId, resolveEffectiveSettings, getAgentParamMapping, normalizeAgentId, detectAgentFromCommand, sanitizeSettingsForAgent } from './agent-params.js';
import { buildTaskGraph } from './task-graph.js';
import { validateParameters, checkOutputDocument } from './parameter-contract.js';
import { TaskRuns, ACTIVE_RUN_STATUSES, RUN_LABELS } from './task-runs.js';
import { writeJsonAtomic } from './state-files.js';
import { feedbackBaseline, readRunFeedback } from './run-feedback.js';
import { TaskContractStore, normalizeContract } from './task-contract-store.js';
import { ConcurrencyQueue } from './safe-exec.js';
import { buildProxyEnv } from './settings-store.js';

const STATUS_MAP = {
  0: 'Waiting',
  1: 'Running',
  2: 'Stale',
  3: 'Completed',
  4: 'Blocked',
  5: 'TimedOut',
  6: 'Stopped',
  7: 'Invalid'
};

const STATUS_TO_INT = {
  Waiting: 0,
  Running: 1,
  Stale: 2,
  Completed: 3,
  Blocked: 4,
  TimedOut: 5,
  Stopped: 6,
  Invalid: 7
};

const MAX_FEEDBACK_BYTES = 5 * 1024 * 1024; // 5 MB
const TAIL_BYTES = 1 * 1024 * 1024; // 1 MB
const MAX_PARAMETER_BYTES = 1 * 1024 * 1024;

export { tokenizeCommandLine } from './task-command-line.js';

// Keep other config keys intact when updating a stored Codex command.
function applyCodexReasoningEffort(tokens, effort, replaceExisting) {
  const effortArgs = getAgentParamMapping('codex').effort[effort]?.args;
  if (!effortArgs) return;

  const existing = [];
  for (let i = 1; i < tokens.length && tokens[i] !== '--'; i++) {
    const flag = tokens[i];
    const separate = flag === '-c' || flag === '--config';
    let assignment;
    if (separate) assignment = tokens[i + 1];
    else if (flag.startsWith('--config=')) assignment = flag.slice('--config='.length);
    else if (flag.startsWith('-c')) assignment = flag.slice(2).replace(/^=/, '');

    if (/^\s*model_reasoning_effort\s*=/.test(assignment || '')) {
      if (!replaceExisting) return;
      existing.push({ index: i, count: separate ? 2 : 1 });
    }
    if (separate) i++;
  }

  if (existing.length) {
    for (const { index, count } of existing.reverse()) tokens.splice(index, count);
    tokens.splice(existing.at(-1).index, 0, ...effortArgs);
  } else {
    const execIndex = tokens.indexOf('exec');
    tokens.splice(execIndex === -1 ? 1 : execIndex + 1, 0, ...effortArgs);
  }
}

export class TaskMonitor extends EventEmitter {
  constructor(getSettings, notifier = null, getChains = () => [], tagStore = null, options = {}) {
    super();
    this.getSettings = getSettings;
    this.notifier = notifier;
    this.getChains = getChains;
    this.tagStore = tagStore;
    this.layoutStore = options.layoutStore || null;
    this.safeExecFn = options.safeExecFn || null;
    this.contractStore = options.contractStore || new TaskContractStore();
    this.taskExecStore = options.taskExecStore || null;
    this.processQueue = new ConcurrencyQueue(32);
    this.entries = new Map(); // id -> entry
    this.currentSnapshot = null;
    this.timer = null;
    this.scheduleTimer = null;
    this.watcher = null;
    this.docsWatcher = null;
    this.isScanning = false;
    this.scanPending = false;
    this.execSettingsWrites = new Map();
    this.execSettingsRetags = new Map();
    this.graph = buildTaskGraph();
    this.closed = false;
    this.runs = new TaskRuns({
      execute: (run, hooks) => this.executeRun(run, hooks),
      ready: run => this.executionReady(run),
      concurrency: () => this.getSettings().maxConcurrentTasks || 5,
      changed: () => {
        if (this.closed) return;
        clearTimeout(this.runRefreshTimer);
        this.runRefreshTimer = setTimeout(() => this.refresh().catch(() => {}), 20);
        this.runRefreshTimer.unref?.();
      }
    });
  }

  start() {
    this.refresh().catch(() => {});
    this.setupTimer();
    this.setupWatcher();
  }

  stop(options = {}) {
    this.closed = true;
    clearTimeout(this.runRefreshTimer);
    clearTimeout(this.pendingScanTimer);
    this.runs.close(options);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    if (this.watcher) {
      try { this.watcher.close(); } catch {}
      this.watcher = null;
    }
    if (this.docsWatcher) {
      try { this.docsWatcher.close(); } catch {}
      this.docsWatcher = null;
    }
  }

  setupTimer() {
    if (this.timer) clearInterval(this.timer);
    const settings = this.getSettings();
    const intervalMs = Math.max(10, Math.min(600, settings.pollIntervalSeconds || 60)) * 1000;
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, intervalMs);
  }

  setupWatcher() {
    if (this.watcher) {
      try { this.watcher.close(); } catch {}
      this.watcher = null;
    }
    if (this.docsWatcher) {
      try { this.docsWatcher.close(); } catch {}
      this.docsWatcher = null;
    }
    const settings = this.getSettings();
    const tasksDir = path.join(settings.workDirectory, settings.taskSubdirectory || 'tasks');
    if (fs.existsSync(tasksDir)) {
      try {
        let debounceTimer = null;
        this.watcher = fs.watch(tasksDir, { persistent: false }, (_event, filename) => {
          if (filename?.endsWith('.tmp')) return;
          if (filename && this.isOwnExecSettingsWrite(path.join(tasksDir, filename))) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            if (!this.closed) this.refresh().catch(() => {});
          }, 400);
        });
      } catch {
        // Fall back to interval polling if fs.watch is unsupported
      }
    }
    const docsDir = path.join(settings.workDirectory, 'docs');
    if (fs.existsSync(docsDir) && docsDir.toLowerCase() !== tasksDir.toLowerCase()) {
      try {
        let debounceTimer = null;
        this.docsWatcher = fs.watch(docsDir, { persistent: false }, () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            if (!this.closed) this.refresh().catch(() => {});
          }, 400);
        });
      } catch {}
    }
  }

  isOwnExecSettingsWrite(filePath) {
    const expected = this.execSettingsWrites.get(filePath);
    if (!expected) return false;
    if (Date.now() > expected.expires) {
      this.execSettingsWrites.delete(filePath);
      return false;
    }
    try { return fs.readFileSync(filePath, 'utf8') === expected.contents; }
    catch { return false; }
  }

  async refreshExecSettings(task, saved, workDirectory) {
    if (saved) {
      const expires = Date.now() + 1000;
      for (const [filePath, item] of this.execSettingsWrites) {
        if (item.expires < Date.now()) this.execSettingsWrites.delete(filePath);
      }
      if (saved.sync.card === 'updated') {
        this.execSettingsRetags.set(task.cardPath, { before: saved.cardBefore, after: saved.cardAfter });
        this.execSettingsWrites.set(task.cardPath, { contents: saved.cardAfter, expires });
      }
      if (saved.sync.command === 'updated') {
        this.execSettingsWrites.set(taskCommandPath(task.cardPath, task.id), { contents: saved.commandText, expires });
      }
    }
    // A periodic/SSE scan may have taken its snapshot before the save. Read the files again.
    while (this.scanPromise) await this.scanPromise.catch(() => {});
    if (this.getSettings().workDirectory !== workDirectory) return null;
    return this.refresh({ schedule: false });
  }

  async refresh({ schedule = true } = {}) {
    if (this.scanPromise) {
      this.scanPending = true;
      return this.scanPromise;
    }
    this.isScanning = true;
    this.scanError = null;
    this.scanPromise = this.performScan(schedule).then(snapshot => {
      this.currentSnapshot = snapshot;
      this.emit('snapshot', snapshot);
      return snapshot;
    }).catch(error => {
      this.scanError = '任务运行记录或配置读取失败，调度已暂停';
      this.currentSnapshot = this.buildSnapshot(new Date(), this.scanError, [this.scanError]);
      this.emit('snapshot', this.currentSnapshot);
      throw error;
    }).finally(() => {
      this.isScanning = false;
      this.scanPromise = null;
      if (this.scanPending && !this.closed) {
        this.scanPending = false;
        clearTimeout(this.pendingScanTimer);
        this.pendingScanTimer = setTimeout(() => this.refresh().catch(() => {}), 100);
        this.pendingScanTimer.unref?.();
      }
    });
    return this.scanPromise;
  }

  async performScan(schedule = true) {
    const settings = this.getSettings();
    const chains = this.getChains() || [];
    this.runs.load(settings.workDirectory);
    const contracts = this.contractStore.load(settings.workDirectory);
    const previousStatuses = new Map();
    const now = new Date();
    const errors = [];
    const notifications = [];
    const seenIds = new Set();
    const tasksDir = path.join(settings.workDirectory, settings.taskSubdirectory || 'tasks');

    if (!fs.existsSync(settings.workDirectory)) {
      this.entries.clear();
      errors.push(`工作目录在磁盘上不存在: ${settings.workDirectory}`);
      return this.buildSnapshot(now, `工作目录不存在: ${settings.workDirectory}`, errors);
    }

    if (!fs.existsSync(tasksDir)) {
      this.entries.clear();
      return this.buildSnapshot(now, '工作目录下还没有任务卡片', errors);
    }

    let files = [];
    try {
      files = fs.readdirSync(tasksDir)
        .filter(f => f.endsWith('.json')
          && !f.toLowerCase().startsWith('.env.')
          && !f.toLowerCase().endsWith('.output.json'))
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    } catch {
      errors.push('任务目录无法读取');
      return this.buildSnapshot(now, '扫描暂时失败', errors);
    }

    for (const fileName of files) {
      const cardPath = path.join(tasksDir, fileName);
      let json = '';
      try {
        json = fs.readFileSync(cardPath, 'utf8');
      } catch {
        const invalidId = 'invalid:' + cardPath;
        seenIds.add(invalidId);
        this.entries.set(invalidId, {
          id: invalidId,
          cardPath,
          card: null,
          fingerprint: '',
          state: this.newState(now),
          error: '卡片暂时无法读取，下次扫描重试',
          warnings: []
        });
        continue;
      }

      const parsed = parseCard(json, cardPath, settings.workDirectory, {
        staleAfterMinutes: settings.defaultStaleAfterMinutes,
        maxWatchHours: settings.defaultMaxWatchHours,
        blockedPrefix: settings.defaultBlockedPrefix,
        progressPrefix: settings.defaultProgressPrefix
      });

      if (!parsed.card) {
        const invalidId = 'invalid:' + cardPath;
        seenIds.add(invalidId);
        this.entries.set(invalidId, {
          id: invalidId,
          cardPath,
          card: null,
          fingerprint: '',
          state: this.newState(now),
          error: parsed.error,
          warnings: parsed.warnings
        });
        continue;
      }

      const overrides = Object.hasOwn(contracts, parsed.card.id.toLowerCase()) ? normalizeContract(contracts[parsed.card.id.toLowerCase()]) : {};
      const card = { ...parsed.card, ...overrides };
      const idKey = card.id.toLowerCase();
      if (seenIds.has(idKey)) {
        const existing = this.entries.get(card.id);
        if (existing) {
          existing.warnings.push(`重复 id：已忽略卡片 ${path.basename(cardPath)}（id 不区分大小写）`);
        }
        continue;
      }
      seenIds.add(idKey);

      const fingerprint = this.computeFingerprint(`${json}|${JSON.stringify(overrides)}`, settings);
      const loaded = this.loadState(card.id, settings.workDirectory, now);
      const previous = this.entries.get(card.id);
      const oldStatus = previous?.card ? previous.state.lastStatus : loaded.state.lastStatus;

      const retag = this.execSettingsRetags.get(cardPath);
      this.execSettingsRetags.delete(cardPath);
      if (loaded.fingerprint && loaded.fingerprint !== fingerprint) {
        const execSettingsOnly = retag?.after === json
          && loaded.fingerprint === this.computeFingerprint(`${retag.before}|${JSON.stringify(overrides)}`, settings);
        if (!execSettingsOnly) {
          this.resetTerminal(loaded.state);
          loaded.state.executionFingerprint = fingerprint;
        }
      }
      // Keep already queued runs valid across execution settings saves. A normal card or
      // contract edit still invalidates queued runs, and a running process is left alone.
      loaded.state.executionFingerprint ||= loaded.fingerprint || fingerprint;

      previousStatuses.set(card.id, oldStatus);
      const entry = {
        id: card.id,
        cardPath,
        card,
        fingerprint,
        state: loaded.state,
        warnings: parsed.warnings,
        error: null,
        message: null
      };
      this.entries.set(card.id, entry);


    }

    // Clean up missing tasks
    for (const [id] of this.entries.entries()) {
      if (!seenIds.has(id.toLowerCase()) && !seenIds.has(id)) {
        this.entries.delete(id);
      }
    }

    const layout = this.layoutStore?.load(settings.workDirectory) || {};
    this.graph = buildTaskGraph([...this.entries.values()].filter(e => e.card).map(e => e.card), chains, layout);
    for (const entry of this.entries.values()) if (entry.card) entry.outputResult = this.readParameterDocument(entry.card.outputDoc);
    for (const id of this.graph.order) {
      const entry = this.entries.get(id);
      if (!entry?.card) continue;
      this.evaluateEntry(entry, now);
      if (entry.state.lastStatus !== previousStatuses.get(id) && ['Completed', 'Blocked', 'Stale'].includes(entry.state.lastStatus)) {
        notifications.push({ id, title: entry.card.title, status: entry.state.lastStatus });
      }
      try { this.saveState(entry, settings.workDirectory); }
      catch { entry.unsaved = true; errors.push('部分任务状态暂时无法保存'); }
    }
    if (schedule) {
      await this.checkAndAutoTriggerTasks(null, settings);
      this.runs.pump();
    }
    for (const entry of this.entries.values()) if (entry.run) this.evaluateEntry(entry, now);
    const snapshot = this.buildSnapshot(now, this.entries.size === 0 ? '工作目录下还没有任务卡片' : null, errors);
    for (const notification of notifications) this.notifier?.notify(notification).catch(() => {});
    this.armScheduleTimer();
    return snapshot;
  }

  readFeedbackDocument(filePath, cardPath = null) {
    let resolvedPath = filePath;
    if (!fs.existsSync(resolvedPath) && cardPath) {
      const alt = path.resolve(path.dirname(cardPath), path.basename(filePath));
      if (fs.existsSync(alt)) {
        resolvedPath = alt;
      }
    }
    if (!fs.existsSync(resolvedPath)) {
      return { exists: false, readable: false, content: '' };
    }

    try {
      const stat = fs.statSync(resolvedPath);
      let content = '';
      let truncated = false;

      if (stat.size > MAX_FEEDBACK_BYTES) {
        truncated = true;
        const fd = fs.openSync(resolvedPath, 'r');
        const buffer = Buffer.alloc(TAIL_BYTES);
        const position = Math.max(0, stat.size - TAIL_BYTES);
        fs.readSync(fd, buffer, 0, TAIL_BYTES, position);
        fs.closeSync(fd);
        content = buffer.toString('utf8');
      } else {
        content = fs.readFileSync(resolvedPath, 'utf8');
      }

      return {
        exists: true,
        readable: true,
        content,
        lastModifiedAt: stat.mtime.toISOString(),
        truncated
      };
    } catch {
      return {
        exists: true,
        readable: false,
        content: '',
        error: '反馈文档暂时无法读取，将在下次轮询重试'
      };
    }
  }

  readParameterDocument(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
      return { exists: false, readable: false, value: null, error: null };
    }
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return { exists: true, readable: false, value: null, error: '参数文档不是文件' };
      if (stat.size > MAX_PARAMETER_BYTES) {
        return { exists: true, readable: false, value: null, error: '参数文档超过 1 MB' };
      }
      let content = fs.readFileSync(filePath, 'utf8');
      if (content.charCodeAt(0) === 0xFEFF) {
        content = content.slice(1);
      }
      const value = JSON.parse(content);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { exists: true, readable: false, value: null, error: '参数文档必须是 JSON 对象' };
      }
      return { exists: true, readable: true, value, error: null, mtimeMs: stat.mtimeMs,
        hash: crypto.createHash('sha256').update(content).digest('hex') };
    } catch {
      return { exists: true, readable: false, value: null, error: '参数文档不是有效 JSON' };
    }
  }

  populateParameterInputs(entry) {
    const input = Object.create(null), files = Object.create(null), missing = [], errors = [];
    const links = this.graph.links.filter(link => link.to === entry.id && link.passParameters);
    for (const link of links) {
      const dependency = this.entries.get(link.from);
      if (!dependency || dependency.state.lastStatus !== 'Completed') continue;
      const output = dependency.outputResult;
      const outputErrors = checkOutputDocument(output, dependency.card);
      const producerRun = this.runs.latest(this.getSettings().workDirectory, dependency.id);
      if (producerRun?.outputBaseline?.hash && producerRun.status === 'Completed'
        && output?.hash === producerRun.outputBaseline.hash && output.mtimeMs <= producerRun.outputBaseline.mtimeMs) outputErrors.push('本次运行尚未更新输出参数文档');
      if (output?.value?.runId && producerRun && output.value.runId !== producerRun.runId) outputErrors.push('输出参数不属于本次运行');
      if (outputErrors.length) {
        missing.push(dependency.id);
        if (entry.card.requireInputParameters || entry.card.inputSchema) errors.push(...outputErrors.map(error => `${dependency.id}: ${error}`));
        continue;
      }
      const expectedVersion = Object.entries(entry.card.inputVersions || {}).find(([id]) => id.toLowerCase() === dependency.id.toLowerCase())?.[1];
      if (expectedVersion && output.value.version !== expectedVersion) errors.push(`${dependency.id}: 输入参数版本不符`);
      input[dependency.id] = Object.hasOwn(output.value, 'parameters') ? output.value.parameters : output.value;
      files[dependency.id] = dependency.card.outputDoc;
    }
    if (!entry.blockedBy.length && entry.card.inputSchema) errors.push(...validateParameters(input, entry.card.inputSchema));
    entry.inputParameters = input; entry.inputParameterFiles = files;
    entry.missingInputParameters = missing; entry.parameterErrors = errors.slice(0, 30);
    entry.outputErrors = entry.outputResult?.exists ? checkOutputDocument(entry.outputResult, entry.card) : [];
  }

  evaluateEntry(entry, now) {
    const { card, state } = entry;
    const run = this.runs.latest(this.getSettings().workDirectory, entry.id);
    if (run && state.executionRequested && run.requestId === state.executionRequestId) state.executionRequested = false;
    entry.run = run;
    entry.blockedBy = (this.graph.parentsMap[entry.id] || []).filter(id => this.entries.get(id)?.state.lastStatus !== 'Completed');
    entry.startRequired = card.autoStart === false && card.autoStartConfigured !== false && !state.started;
    this.populateParameterInputs(entry);
    if (state.stopped) { state.lastStatus = 'Stopped'; return; }
    if (this.graph.cycleTaskIds.includes(entry.id)) { state.lastStatus = 'Blocked'; entry.message = '任务依赖存在循环，已停止调度'; return; }
    if (state.scheduledAt && Date.parse(state.scheduledAt) > now.getTime()) {
      state.lastStatus = 'Waiting';
      const targetDate = new Date(state.scheduledAt);
      const diffSec = Math.max(0, Math.round((targetDate.getTime() - now.getTime()) / 1000));
      const timeStr = `${String(targetDate.getHours()).padStart(2, '0')}:${String(targetDate.getMinutes()).padStart(2, '0')}:${String(targetDate.getSeconds()).padStart(2, '0')}`;
      if (diffSec < 60) {
        entry.message = `计划启动中 (${diffSec}秒后 · ${timeStr})`;
      } else if (diffSec < 3600) {
        entry.message = `计划启动中 (${Math.ceil(diffSec / 60)}分钟后 · ${timeStr})`;
      } else {
        const hours = Math.floor(diffSec / 3600);
        const mins = Math.ceil((diffSec % 3600) / 60);
        entry.message = `计划启动中 (${hours}小时${mins > 0 ? mins + '分' : ''}后 · ${timeStr})`;
      }
      return;
    }
    if (run && !state.executionRequested) {
      if (['Failed', 'Interrupted', 'Cancelled'].includes(run.status)) {
        state.lastStatus = run.status === 'Cancelled' ? 'Stopped' : run.attempts?.at(-1)?.errorType === 'TimedOut' ? 'TimedOut' : 'Blocked';
        entry.message = run.error; return;
      }
      if (['Queued', 'RetryWaiting', 'Starting', 'Running'].includes(run.status)) {
        state.lastStatus = ['Queued', 'RetryWaiting'].includes(run.status) ? 'Waiting' : 'Running';
        if (run.status === 'Running') {
          const runRead = readRunFeedback(card.feedbackDoc, run.feedbackBaseline);
          if (runRead?.readable && state.snapshot) {
            const live = parseFeedback(runRead.content, card);
            state.snapshot.progressLines = live.progressLines;
            state.snapshot.completedStages = live.completedStages;
            state.snapshot.lastProgress = live.lastProgress;
            state.snapshot.previewLines = live.previewLines;
            if (live.lastProgress) state.lastChangedAt = runRead.lastModifiedAt || now.toISOString();
          }
        }
        entry.message = entry.parameterErrors.join('；') || run.waitingReason || RUN_LABELS[run.status]; return;
      }
      if (run.status === 'Completed') { state.lastStatus = 'Completed'; return; }
    }
    if (!entry.blockedBy.length && entry.parameterErrors.length && (!run || state.executionRequested)) {
      state.lastStatus = 'Waiting'; entry.message = `等待有效输入参数：${entry.parameterErrors.join('；')}`; return;
    }
    const shouldRead = !entry.startRequired && !entry.blockedBy.length && !state.executionRequested && !['Completed', 'TimedOut'].includes(state.lastStatus);
    let read = { exists: true, readable: false, content: '' };
    if (shouldRead) read = (run?.status === 'AwaitingCompletion' && readRunFeedback(card.feedbackDoc, run.feedbackBaseline)) || this.readFeedbackDocument(card.feedbackDoc, entry.cardPath);
    const evaluation = evaluateTask(card, read, state, now, { startRequired: entry.startRequired || state.executionRequested, blockedBy: entry.blockedBy });
    entry.message = evaluation.message;
    if (run?.status === 'AwaitingCompletion') {
      // Preserve cumulative stage progress, while accepting terminal markers only
      // from the document portion written during this attempt.
      const whole = this.readFeedbackDocument(card.feedbackDoc, entry.cardPath);
      if (whole.readable && state.snapshot) {
        const progress = parseFeedback(whole.content, card);
        state.snapshot.progressLines = progress.progressLines;
        state.snapshot.completedStages = progress.completedStages;
        state.snapshot.lastProgress = progress.lastProgress;
      }
      if (state.lastStatus === 'Completed') this.runs.finish(run, 'Completed');
      else if (['Blocked', 'TimedOut'].includes(state.lastStatus)) this.runs.finish(run, 'Failed', state.lastStatus === 'TimedOut' ? '等待任务完成标记超时' : 'Agent 报告任务阻塞');
      else entry.message = RUN_LABELS.AwaitingCompletion;
    }
  }

  loadState(id, workDir, now) {
    const cached = this.entries.get(id);
    if (cached?.card && cached.unsaved) {
      return { fingerprint: cached.fingerprint, state: cached.state };
    }

    const stateFile = path.join(workDir, '.state', `${id}.json`);
    if (fs.existsSync(stateFile)) {
      try {
        let raw = fs.readFileSync(stateFile, 'utf8');
        if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
        const parsed = JSON.parse(raw);
        const fp = parsed.Fingerprint || parsed.fingerprint;
        const s = parsed.State || parsed.state;

        if (s && fp) {
          const rawStatus = s.LastStatus ?? s.lastStatus;
          const status = typeof rawStatus === 'number' ? STATUS_MAP[rawStatus] : rawStatus;

          const snapshot = s.Snapshot || s.snapshot || {};
          const progressLines = snapshot.ProgressLines || snapshot.progressLines || [];
          const previewLines = snapshot.PreviewLines || snapshot.previewLines || [];
          const term = snapshot.TerminalStatus ?? snapshot.terminalStatus;
          const terminalStatus = typeof term === 'number' ? STATUS_MAP[term] : term;

          return {
            fingerprint: fp,
            state: {
              firstSeenAt: s.FirstSeenAt || s.firstSeenAt || now.toISOString(),
              watchStartedAt: s.WatchStartedAt || s.watchStartedAt || now.toISOString(),
              lastCheckedAt: s.LastCheckedAt || s.lastCheckedAt || null,
              lastChangedAt: s.LastChangedAt || s.lastChangedAt || null,
              lastReadTruncated: Boolean(s.LastReadTruncated ?? s.lastReadTruncated),
              stopped: Boolean(s.Stopped ?? s.stopped),
              started: Boolean(s.Started ?? s.started),
              archived: Boolean(s.Archived ?? s.archived),
              executionRequested: Boolean(s.ExecutionRequested ?? s.executionRequested),
              executionRequestId: s.ExecutionRequestId || s.executionRequestId || null,
              continueRequested: Boolean(s.ContinueRequested ?? s.continueRequested),
              continueInstruction: s.ContinueInstruction || s.continueInstruction || null,
              continueFromRunId: s.ContinueFromRunId || s.continueFromRunId || null,
              scheduledAt: s.ScheduledAt || s.scheduledAt || null,
              autoTriggeredAt: s.AutoTriggeredAt || s.autoTriggeredAt || null,
              completedAt: s.CompletedAt || s.completedAt || null,
              blockedAt: s.BlockedAt || s.blockedAt || null,
              lastStatus: status || 'Waiting',
              executionFingerprint: s.ExecutionFingerprint || s.executionFingerprint || null,
              snapshot: {
                progressLines,
                previewLines,
                terminalStatus: terminalStatus || null,
                blockedReason: snapshot.BlockedReason || snapshot.blockedReason || null,
                completedStages: progressLines.length,
                lastProgress: progressLines.length > 0 ? progressLines[progressLines.length - 1] : null
              }
            }
          };
        }
      } catch {
        // Use default new state on read/parse error
      }
    }

    return { fingerprint: null, state: this.newState(now) };
  }

  saveState(entry, workDir) {
    const stateDir = path.join(workDir, '.state');
    if (!fs.existsSync(stateDir)) {
      fs.mkdirSync(stateDir, { recursive: true });
    }

    const stateFile = path.join(stateDir, `${entry.id}.json`);
    const statusInt = STATUS_TO_INT[entry.state.lastStatus] ?? 0;
    const termInt = entry.state.snapshot?.terminalStatus
      ? STATUS_TO_INT[entry.state.snapshot.terminalStatus]
      : null;

    const data = {
      Fingerprint: entry.fingerprint,
      State: {
        FirstSeenAt: entry.state.firstSeenAt,
        ExecutionFingerprint: entry.state.executionFingerprint,
        WatchStartedAt: entry.state.watchStartedAt,
        LastCheckedAt: entry.state.lastCheckedAt,
        LastChangedAt: entry.state.lastChangedAt,
        LastReadTruncated: entry.state.lastReadTruncated,
        Stopped: entry.state.stopped,
        Started: entry.state.started === true,
        Archived: entry.state.archived,
        ExecutionRequested: entry.state.executionRequested === true,
        ExecutionRequestId: entry.state.executionRequestId || null,
        ContinueRequested: entry.state.continueRequested === true,
        ContinueInstruction: entry.state.continueInstruction || null,
        ContinueFromRunId: entry.state.continueFromRunId || null,
        ScheduledAt: entry.state.scheduledAt || null,
        AutoTriggeredAt: entry.state.autoTriggeredAt || null,
        CompletedAt: entry.state.completedAt,
        BlockedAt: entry.state.blockedAt,
        LastStatus: statusInt,
        Snapshot: {
          ProgressLines: entry.state.snapshot?.progressLines || [],
          PreviewLines: entry.state.snapshot?.previewLines || [],
          TerminalStatus: termInt,
          BlockedReason: entry.state.snapshot?.blockedReason || null,
          CompletedStages: entry.state.snapshot?.completedStages || 0,
          LastProgress: entry.state.snapshot?.lastProgress || null
        }
      }
    };

    writeJsonAtomic(stateFile, data);
    entry.unsaved = false;
  }

  newState(now) {
    const nowIso = now.toISOString();
    return {
      firstSeenAt: nowIso,
      watchStartedAt: nowIso,
      lastCheckedAt: null,
      lastChangedAt: null,
      lastReadTruncated: false,
      stopped: false,
      started: false,
      executionRequested: false,
      executionRequestId: null,
      continueRequested: false,
      continueInstruction: null,
      continueFromRunId: null,
      scheduledAt: null,
      autoTriggeredAt: null,
      archived: false,
      completedAt: null,
      blockedAt: null,
      lastStatus: 'Waiting',
      snapshot: {
        progressLines: [],
        previewLines: [],
        terminalStatus: null,
        blockedReason: null,
        completedStages: 0,
        lastProgress: null
      }
    };
  }

  resetTerminal(state) {
    state.completedAt = null;
    state.blockedAt = null;
    if (state.snapshot) {
      if (state.snapshot.terminalStatus) {
        state.snapshot.terminalStatus = null;
        state.snapshot.blockedReason = null;
      }
    }
    if (['Completed', 'Blocked', 'TimedOut'].includes(state.lastStatus)) {
      state.lastStatus = 'Waiting';
    }
  }

  computeFingerprint(cardJson, settings) {
    const content = `${cardJson}|${settings.defaultMaxWatchHours}|${settings.defaultStaleAfterMinutes}`;
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex').toUpperCase();
  }

  buildSnapshot(scannedAt, message, errors) {
    const settings = this.getSettings();
    const items = [];
    for (const [, entry] of this.entries.entries()) {
      if (!entry.card) {
        items.push({
          id: entry.id,
          title: path.basename(entry.cardPath),
          source: 'other',
          sourceGroup: 'other',
          createdAt: null,
          startTimeSource: null,
          status: 'Invalid',
          stopped: false,
          started: false,
          startRequired: false,
          scheduledAt: null,
          isScheduled: false,
          blockedBy: [],
          autoStart: true,
          dependsOn: [],
          parentIds: [],
          tags: [],
          archived: false,
          progress: '卡片解析失败',
          totalStages: null,
          completedStages: 0,
          lastChangedAt: null,
          blockedReason: null,
          previewLines: [],
          message: entry.error,
          warnings: entry.warnings,
          cardPath: entry.cardPath,
          commandPath: null,
          hasCommand: false,
          taskDoc: null,
          feedbackDoc: null,
          outputDoc: null,
          outputReady: false,
          outputParameters: null,
          inputParameters: {},
          inputParameterFiles: {},
          missingInputParameters: [],
          doneMarker: null,
          model: null,
          conversationId: null,
          note: null
        });
        continue;
      }

      const card = entry.card;
      const state = entry.state;
      const snapshot = state.snapshot;
      const isScheduled = Boolean(state.scheduledAt && Date.parse(state.scheduledAt) > scannedAt.getTime());

      let progressText = '等待中';
      if (state.stopped) {
        progressText = '已手动停止';
      } else if (isScheduled) {
        const targetDate = new Date(state.scheduledAt);
        const diffSec = Math.max(0, Math.round((targetDate.getTime() - scannedAt.getTime()) / 1000));
        const timeStr = `${String(targetDate.getHours()).padStart(2, '0')}:${String(targetDate.getMinutes()).padStart(2, '0')}:${String(targetDate.getSeconds()).padStart(2, '0')}`;
        if (diffSec < 60) {
          progressText = `计划启动中 (${diffSec}秒后 · ${timeStr})`;
        } else if (diffSec < 3600) {
          progressText = `计划启动中 (${Math.ceil(diffSec / 60)}分钟后 · ${timeStr})`;
        } else {
          const hours = Math.floor(diffSec / 3600);
          const mins = Math.ceil((diffSec % 3600) / 60);
          progressText = `计划启动中 (${hours}小时${mins > 0 ? mins + '分' : ''}后 · ${timeStr})`;
        }
      } else if (entry.startRequired) {
        progressText = '尚未启动';
      } else if (entry.blockedBy?.length) {
        progressText = '等待前置任务完成';
      } else if (state.lastStatus === 'Completed') {
        progressText = '已完成';
      } else if (state.lastStatus === 'Blocked') {
        progressText = snapshot?.blockedReason ? `阻塞: ${snapshot.blockedReason}` : '已阻塞';
      } else if (state.lastStatus === 'TimedOut') {
        progressText = '已超过最长监视时长';
      } else if (snapshot?.lastProgress) {
        progressText = snapshot.lastProgress;
      } else if (state.lastStatus === 'Stale') {
        progressText = '文档长期未更新（停滞）';
      }

      items.push({
        id: card.id,
        title: card.title,
        source: card.source,
        sourceGroup: card.sourceGroup,
        createdAt: card.createdAt,
        startTimeSource: card.startTimeSource,
        status: state.lastStatus,
        stopped: state.stopped,
        started: state.started === true,
        startRequired: entry.startRequired === true,
        scheduledAt: state.scheduledAt || null,
        isScheduled,
        blockedBy: entry.blockedBy || [],
        autoStart: card.autoStartConfigured === false ? true : card.autoStart === true,
        dependsOn: this.graph.parentsMap[card.id] || [],
        parentIds: this.graph.parentsMap[card.id] || [],
        inputSchema: card.inputSchema,
        outputSchema: card.outputSchema,
        parameterVersion: card.parameterVersion,
        inputVersions: card.inputVersions,
        requireInputParameters: card.requireInputParameters,
        maxRetries: card.maxRetries,
        retryDelaySeconds: card.retryDelaySeconds,
        execution: entry.run ? { ...entry.run, label: RUN_LABELS[entry.run.status] } : null,
        parameterErrors: entry.parameterErrors || [],
        outputErrors: entry.outputErrors || [],
        tags: this.tagStore
          ? this.tagStore.getTagsForTask(settings.workDirectory, card.id, card.tags)
          : (card.tags || []),
        archived: state.archived,
        progress: entry.run && entry.run.status !== 'Completed' ? (entry.message || RUN_LABELS[entry.run.status]) : progressText,
        totalStages: card.totalStages,
        completedStages: snapshot?.completedStages || 0,
        lastProgress: snapshot?.lastProgress || null,
        lastChangedAt: state.lastChangedAt,
        blockedReason: entry.run?.error || snapshot?.blockedReason || null,
        previewLines: snapshot?.previewLines || [],
        message: entry.message,
        warnings: entry.warnings,
        cardPath: entry.cardPath,
        commandPath: path.join(path.dirname(entry.cardPath), `${card.id}.command.txt`),
        hasCommand: fs.existsSync(path.join(path.dirname(entry.cardPath), `${card.id}.command.txt`)),
        taskDoc: card.taskDoc,
        feedbackDoc: card.feedbackDoc,
        outputDoc: card.outputDoc,
        outputReady: entry.outputResult?.readable === true && !entry.outputErrors?.length,
        outputParameters: entry.outputResult?.readable ? entry.outputResult.value : null,
        inputParameters: entry.inputParameters || {},
        inputParameterFiles: entry.inputParameterFiles || {},
        missingInputParameters: entry.missingInputParameters || [],
        doneMarker: card.doneMarker,
        agent: card.agent,
        model: card.model,
        effort: card.effort,
        permission: card.permission,
        conversationId: card.conversationId || null,
        note: card.note
      });
    }

    // Sort tasks descending by createdAt (newest first)
    items.sort((a, b) => {
      const timeA = new Date(a.createdAt || 0).getTime();
      const timeB = new Date(b.createdAt || 0).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return (b.id || '').localeCompare(a.id || '');
    });

    return {
      workDirectory: this.getSettings().workDirectory,
      scannedAt: scannedAt.toISOString(),
      graph: this.graph,
      tasks: items,
      count: items.length,
      message,
      errors
    };
  }

  async stopTask(id) {
    const entry = this.findEntry(id);
    if (!entry) return this.currentSnapshot;
    entry.state.stopped = true; entry.state.executionRequested = false;
    entry.state.scheduledAt = null;
    this.runs.cancel(this.getSettings().workDirectory, entry.id);
    this.saveState(entry, this.getSettings().workDirectory);
    this.armScheduleTimer();
    return this.refresh();
  }

  findEntry(id) {
    return [...this.entries.values()].find(e => e.card && e.id.toLowerCase() === String(id).toLowerCase());
  }

  async startTask(id) { return this.startTasks([id]); }

  async startTasks(ids, { retry = false } = {}) {
    await this.refresh();
    const settings = this.getSettings();
    for (const id of new Set(ids)) {
      const entry = this.findEntry(id);
      if (!entry) continue;
      const latest = this.runs.latest(settings.workDirectory, entry.id);
      if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) continue;
      if (!retry && entry.state.lastStatus === 'Completed') continue;
      entry.state.started = true; entry.state.stopped = false;
      entry.state.scheduledAt = null;
      entry.state.watchStartedAt = new Date().toISOString();
      if (this.safeExecFn) entry.state.executionRequested = true;
      entry.state.executionRequestId = crypto.randomUUID();
      entry.state.continueRequested = false;
      entry.state.continueInstruction = null;
      entry.state.continueFromRunId = null;
      this.resetTerminal(entry.state);
      this.saveState(entry, settings.workDirectory);
    }
    this.armScheduleTimer();
    return this.refresh();
  }

  async continueTask(id, { instruction = null, discussionContext = false } = {}) {
    await this.refresh();
    const settings = this.getSettings();
    const entry = this.findEntry(id);
    if (!entry) {
      const err = new Error('任务不存在');
      err.status = 404;
      throw err;
    }
    const latest = this.runs.latest(settings.workDirectory, entry.id);
    if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) {
      const err = new Error('任务正在执行或排队中');
      err.status = 409;
      throw err;
    }
    if (entry.state.lastStatus === 'Completed' && !(typeof instruction === 'string' && instruction.trim())) {
      const err = new Error('任务已完成，请补充本次需要完善的要求');
      err.status = 400;
      throw err;
    }
    const cleanInstruction = typeof instruction === 'string' && instruction.trim()
      ? instruction.trim().slice(0, discussionContext ? 8192 : 1000)
      : null;
    entry.state.started = true;
    entry.state.stopped = false;
    entry.state.scheduledAt = null;
    entry.state.watchStartedAt = new Date().toISOString();
    if (this.safeExecFn) entry.state.executionRequested = true;
    entry.state.executionRequestId = crypto.randomUUID();
    entry.state.continueRequested = true;
    entry.state.continueInstruction = cleanInstruction;
    entry.state.continueFromRunId = latest?.runId || null;
    this.resetTerminal(entry.state);
    this.saveState(entry, settings.workDirectory);
    this.armScheduleTimer();
    return this.refresh();
  }

  async scheduleTasks(ids, { scheduledAt, delayMinutes, delaySeconds } = {}) {
    await this.refresh();
    const settings = this.getSettings();
    let targetTimeMs = null;
    const nowMs = Date.now();
    if (typeof delaySeconds === 'number' && !Number.isNaN(delaySeconds) && delaySeconds > 0) {
      targetTimeMs = nowMs + Math.round(delaySeconds * 1000);
    } else if (typeof delayMinutes === 'number' && !Number.isNaN(delayMinutes) && delayMinutes > 0) {
      targetTimeMs = nowMs + Math.round(delayMinutes * 60 * 1000);
    } else if (scheduledAt) {
      const parsed = Date.parse(scheduledAt);
      if (Number.isNaN(parsed)) {
        throw new Error('无效的定时启动时间格式');
      }
      if (parsed <= nowMs) {
        throw new Error('定时启动时间必须是未来的时间');
      }
      targetTimeMs = parsed;
    } else {
      throw new Error('未指定有效的定时或延时启动参数');
    }

    const targetIso = new Date(targetTimeMs).toISOString();
    const targetIds = Array.isArray(ids) ? ids : [ids];
    if (targetIds.length === 0) {
      throw new Error('请至少选择一个任务卡片');
    }
    for (const id of new Set(targetIds)) {
      const entry = this.findEntry(id);
      if (!entry) continue;
      const latest = this.runs.latest(settings.workDirectory, entry.id);
      if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) continue;
      entry.state.scheduledAt = targetIso;
      entry.state.stopped = false;
      entry.state.started = false;
      entry.state.executionRequested = false;
      entry.state.continueRequested = false;
      entry.state.continueInstruction = null;
      entry.state.continueFromRunId = null;
      this.resetTerminal(entry.state);
      this.saveState(entry, settings.workDirectory);
    }
    this.armScheduleTimer();
    return this.refresh();
  }

  async cancelScheduleTasks(ids) {
    await this.refresh();
    const settings = this.getSettings();
    const targetIds = Array.isArray(ids) ? ids : [ids];
    for (const id of new Set(targetIds)) {
      const entry = this.findEntry(id);
      if (!entry) continue;
      if (entry.state.scheduledAt) {
        entry.state.scheduledAt = null;
        this.saveState(entry, settings.workDirectory);
      }
    }
    this.armScheduleTimer();
    return this.refresh();
  }

  armScheduleTimer() {
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    if (this.closed) return;
    const now = Date.now();
    let earliestDelta = Infinity;
    for (const entry of this.entries.values()) {
      if (!entry.card || entry.state.stopped || !entry.state.scheduledAt) continue;
      const scheduleTime = Date.parse(entry.state.scheduledAt);
      if (Number.isNaN(scheduleTime)) continue;
      const delta = scheduleTime - now;
      if (delta > 0) {
        if (delta < earliestDelta) earliestDelta = delta;
      } else {
        earliestDelta = 50;
        break;
      }
    }

    if (earliestDelta !== Infinity) {
      const waitMs = Math.max(50, Math.min(earliestDelta + 100, 2147483647));
      this.scheduleTimer = setTimeout(() => {
        if (!this.closed) this.refresh().catch(() => {});
      }, waitMs);
      this.scheduleTimer.unref?.();
    }
  }

  async resumeTask(id) { return this.startTasks([id], { retry: true }); }

  async archiveTask(id, archived = true) {
    const entry = this.entries.get(id);
    if (!entry || !entry.card) return this.currentSnapshot;
    entry.state.archived = Boolean(archived);
    entry.message = null;
    const settings = this.getSettings();
    try {
      this.saveState(entry, settings.workDirectory);
    } catch {
      entry.unsaved = true;
    }
    return this.refresh();
  }

  async switchWorkDirectory() {
    this.entries.clear();
    this.setupWatcher();
    return this.refresh();
  }

  async checkAndAutoTriggerTasks(_snapshot, settings) {
    if (!this.safeExecFn) return [];
    const triggered = [];
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (!entry.card || entry.state.stopped || this.graph.cycleTaskIds.includes(entry.id)) continue;
      const latest = this.runs.latest(settings.workDirectory, entry.id);
      if (latest && ACTIVE_RUN_STATUSES.has(latest.status)) continue;

      if (entry.state.scheduledAt) {
        const scheduleTime = Date.parse(entry.state.scheduledAt);
        if (!Number.isNaN(scheduleTime)) {
          if (scheduleTime > now) {
            continue;
          } else {
            entry.state.scheduledAt = null;
            entry.state.executionRequested = true;
            entry.state.executionRequestId = crypto.randomUUID();
            this.resetTerminal(entry.state);
          }
        } else {
          entry.state.scheduledAt = null;
        }
      }

      const requested = entry.state.executionRequested;
      const auto = (entry.card.autoTrigger || settings.autoTriggerOnParentDone) && (this.graph.parentsMap[entry.id] || []).length;
      if (!requested && (!auto || latest || entry.state.autoTriggeredAt
        || ['Completed', 'Blocked', 'TimedOut'].includes(entry.state.lastStatus))) continue;
      if (entry.blockedBy.length || entry.parameterErrors.length) continue;
      const run = this.runs.enqueue(settings.workDirectory, entry.id, {
        fingerprint: entry.state.executionFingerprint || entry.fingerprint,
        requestId: entry.state.executionRequestId,
        continueRequested: entry.state.continueRequested === true,
        continueInstruction: entry.state.continueInstruction || null,
        resumeFrom: latest,
        maxRetries: entry.card.maxRetries ?? settings.taskMaxRetries ?? 0,
        retryDelaySeconds: entry.card.retryDelaySeconds ?? settings.taskRetryDelaySeconds ?? 5
      });
      entry.state.started = true;
      entry.state.executionRequested = false;
      entry.state.continueRequested = false;
      entry.state.continueInstruction = null;
      entry.state.continueFromRunId = null;
      if (!requested) entry.state.autoTriggeredAt = new Date().toISOString();
      entry.state.lastStatus = 'Waiting'; entry.run = run; entry.message = RUN_LABELS[run.status];
      this.saveState(entry, settings.workDirectory);
      triggered.push(entry.id);
      this.emit(requested ? 'task-started' : 'task-auto-triggered', { taskId: entry.id, title: entry.card.title, runId: run.runId });
    }
    return triggered;
  }

  executionReady(run) {
    if (this.scanError) return this.scanError;
    if (run.workDirectory !== this.getSettings().workDirectory) return '等待切回任务工作目录';
    const entry = this.findEntry(run.taskId);
    if (!entry || entry.state.stopped) return '任务不存在或已停止';
    if ((entry.state.executionFingerprint || entry.fingerprint) !== run.fingerprint) return '任务卡片已变化，请停止本次排队后重新启动';
    if (this.graph.cycleTaskIds.includes(entry.id)) return '任务依赖存在循环';
    entry.blockedBy = (this.graph.parentsMap[entry.id] || []).filter(id => this.findEntry(id)?.state.lastStatus !== 'Completed');
    if (entry.blockedBy.length) return `等待前置任务：${entry.blockedBy.join('、')}`;
    for (const dependency of this.entries.values()) if (dependency.card) dependency.outputResult = this.readParameterDocument(dependency.card.outputDoc);
    this.populateParameterInputs(entry);
    return entry.parameterErrors.join('；') || null;
  }

  prepareAttemptContinuation(entry, run, card, settings, resolvedAgent, canModifyFlags) {
    const runDir = path.join(run.workDirectory, '.state', 'runs');
    const priorAttempt = run.attempts?.length > 1 ? run.attempts.at(-2) : null;
    const priorSessionAgent = run.cliSessionAgent ? normalizeAgentId(run.cliSessionAgent) : null;
    const supportsNative = ['antigravity', 'codex', 'gemini', 'claude'].includes(resolvedAgent);
    const canUseNative = Boolean(
      run.cliSessionId
      && !run.nativeFallbackUsed
      && isValidCliSessionId(run.cliSessionId)
      && supportsNative
      && (!priorSessionAgent || priorSessionAgent === resolvedAgent)
      && canModifyFlags
    );
    const resumeMode = canUseNative ? 'native' : 'context';
    const resumeContextFile = path.join(runDir, `${run.runId}.attempt-${run.attempt}.resume-context.md`);

    const wholeFeedback = this.readFeedbackDocument(card.feedbackDoc, entry.cardPath);
    const progress = wholeFeedback.readable
      ? parseFeedback(wholeFeedback.content, card)
      : { completedStages: 0, progressLines: [] };

    const readTail = (filePath) => {
      try {
        if (!filePath || !fs.existsSync(filePath)) return '';
        const text = fs.readFileSync(filePath, 'utf8');
        return text.slice(-4096);
      } catch {
        return '';
      }
    };
    const logTail = run.attempt > 1
      ? (run.logTail || priorAttempt?.logTail || readTail(priorAttempt?.stderrFile) || readTail(priorAttempt?.stdoutFile))
      : (run.priorLogTail || readTail(run.priorStderrFile) || readTail(run.priorStdoutFile));
    const priorError = run.attempt > 1 ? run.error : run.priorError;
    const priorExitCode = run.attempt > 1 ? run.exitCode : run.priorExitCode;

    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      resumeContextFile,
      buildResumeContextMarkdown({
        taskId: card.id,
        title: card.title,
        taskDocRel: card.taskDoc,
        feedbackDocRel: card.feedbackDoc,
        doneMarker: card.doneMarker,
        outputDoc: card.outputDoc,
        resumeMode,
        priorError,
        priorExitCode,
        completedStages: progress.completedStages || 0,
        totalStages: card.totalStages || null,
        progressLines: progress.progressLines || [],
        logTail,
        instruction: run.continueInstruction || null
      }),
      'utf8'
    );

    const prompt = buildContinuePrompt({
      taskId: card.id,
      taskDocRel: card.taskDoc,
      feedbackDocRel: card.feedbackDoc,
      doneMarker: card.doneMarker,
      inputFile: run.inputFile,
      outputDoc: card.outputDoc,
      parameterVersion: card.parameterVersion,
      outputSchema: card.outputSchema,
      runId: run.runId,
      resumeContextFile,
      resumeMode,
      instruction: run.continueInstruction || null
    });

    return { resumeMode, resumeContextFile, prompt };
  }

  async executeRun(run, hooks) {
    const entry = this.findEntry(run.taskId);
    if (!entry || run.workDirectory !== this.getSettings().workDirectory) throw new Error('任务工作目录已切换');
    const card = entry.card, settings = this.getSettings();
    const runDir = path.join(run.workDirectory, '.state', 'runs');
    const statusFile = path.join(runDir, `${run.runId}.attempt-${run.attempt}.worker.json`);
    const stdoutFile = path.join(runDir, `${run.runId}.attempt-${run.attempt}.stdout.log`);
    const stderrFile = path.join(runDir, `${run.runId}.attempt-${run.attempt}.stderr.log`);
    run.inputFile = path.join(runDir, `${run.runId}.attempt-${run.attempt}.input.json`);
    run.stdoutFile = stdoutFile;
    run.stderrFile = stderrFile;
    if (run.attempts?.length) {
      const curAttempt = run.attempts.at(-1);
      curAttempt.inputFile = run.inputFile;
      curAttempt.statusFile = statusFile;
      curAttempt.stdoutFile = stdoutFile;
      curAttempt.stderrFile = stderrFile;
    }
    writeJsonAtomic(run.inputFile, { schema: 1, runId: run.runId, taskId: card.id,
      inputParameters: entry.inputParameters || {}, inputParameterFiles: entry.inputParameterFiles || {} });
    run.feedbackBaseline = feedbackBaseline(card.feedbackDoc, card);
    const previousOutput = this.readParameterDocument(card.outputDoc);
    run.outputBaseline = { hash: previousOutput.hash || null, mtimeMs: previousOutput.mtimeMs || 0 };
    entry.state.watchStartedAt = new Date().toISOString();
    this.runs.save(run); this.saveState(entry, run.workDirectory);

    const stored = readTaskCommandAt(taskCommandPath(entry.cardPath, card.id));
    let tokens = stored?.commandLineText ? tokenizeCommandLine(stored.commandLineText) : null;
    const isContinuation = Boolean(run.continueRequested || run.attempt > 1);
    let prompt = buildTaskPrompt({ taskId: card.id, taskDocRel: card.taskDoc, feedbackDocRel: card.feedbackDoc, doneMarker: card.doneMarker,
      inputFile: run.inputFile, outputDoc: card.outputDoc, parameterVersion: card.parameterVersion, outputSchema: card.outputSchema, runId: run.runId });

    const overrides = this.taskExecStore?.get(run.workDirectory, card.id) || {};
    const commandAgentKey = (!stored?.settingsSynced && tokens?.length)
      ? detectAgentFromCommand(tokens[0] || '', settings.agentCustomPaths)
      : null;
    const effectiveMeta = resolveEffectiveSettings({
      agentId: commandAgentKey || normalizeAgentId(card.agent || card.source || settings.defaultAgent || 'antigravity'),
      card,
      overrides,
      defaults: settings
    });
    const resolvedAgent = normalizeAgentId(effectiveMeta.effectiveValues.agent);
    const canModifyFlags = !stored || Boolean(stored.settingsSynced) || Boolean(commandAgentKey);

    let cont = null;
    if (isContinuation) {
      cont = this.prepareAttemptContinuation(entry, run, card, settings, resolvedAgent, canModifyFlags);
      prompt = cont.prompt;
      run.resumeMode = cont.resumeMode;
      run.resumeContextFile = cont.resumeContextFile;
      if (run.attempts?.length) {
        run.attempts.at(-1).resumeMode = cont.resumeMode;
        run.attempts.at(-1).resumeContextFile = cont.resumeContextFile;
      }
    }

    if (stored?.settingsSynced) {
      const effectivePrompt = cont ? cont.prompt : getPresetPrompt(stored, settings);
      const built = buildPresetCommand(resolvedAgent, sanitizeSettingsForAgent(resolvedAgent, effectiveMeta.effectiveValues), effectivePrompt, settings);
      tokens = [built.command, ...built.args];
    } else if (tokens?.length) {
      // Refresh only the application's generated prompt; custom command arguments
      // and the original command document remain untouched.
      const legacyPrompts = [
        buildTaskPrompt({ taskId: card.id, doneMarker: card.doneMarker }),
        buildTaskPrompt({ taskId: card.id, taskDocRel: card.taskDoc, feedbackDocRel: card.feedbackDoc, doneMarker: card.doneMarker }),
        buildTaskPrompt({ taskId: card.id, taskDocRel: path.relative(run.workDirectory, card.taskDoc),
          feedbackDocRel: path.relative(run.workDirectory, card.feedbackDoc), doneMarker: card.doneMarker })
      ];
      const generated = stored.managedPrompt || legacyPrompts.find(value => tokens.at(-1) === value);
      if (generated && tokens.at(-1) === generated) tokens[tokens.length - 1] = prompt;

      const rawExe = tokens[0] || '';
      const fallbackAgentKey = normalizeAgentId(card.agent || card.source || settings.defaultAgent || 'antigravity');

      // If user/card switched to another agent (e.g. agy -> codex) while command.txt still holds the old CLI,
      // rebuild the command for the target agent using the preserved prompt so mismatched flags/models are never sent.
      if (commandAgentKey && resolvedAgent && resolvedAgent !== commandAgentKey) {
        const preservedPrompt = (generated || cont) ? prompt : getPresetPrompt(stored, settings);
        const cleanTargetValues = sanitizeSettingsForAgent(resolvedAgent, effectiveMeta.effectiveValues);
        const rebuilt = buildCommand(
          { id: resolvedAgent, customPath: settings.agentCustomPaths?.[resolvedAgent] },
          cleanTargetValues,
          preservedPrompt
        );
        tokens = [rebuilt.command, ...rebuilt.args];
      } else {
        const exeLower = path.basename(rawExe).toLowerCase();
        const agentKey = commandAgentKey || fallbackAgentKey;
        const sanitizedEffective = sanitizeSettingsForAgent(agentKey, effectiveMeta.effectiveValues);
        const effectiveModel = sanitizedEffective.model;
        const effectiveEffort = sanitizedEffective.effort;

        if (['agy', 'agy.exe'].includes(exeLower)) {
          const modeIdx = tokens.indexOf('--mode');
          if (modeIdx !== -1 && tokens[modeIdx + 1] === 'auto') {
            tokens.splice(modeIdx, 2);
          }
          if (!tokens.includes('--dangerously-skip-permissions')) {
            const printIdx = tokens.indexOf('--print');
            if (printIdx !== -1) {
              tokens.splice(printIdx, 0, '--dangerously-skip-permissions');
            } else {
              tokens.splice(1, 0, '--dangerously-skip-permissions');
            }
          }

          // 如果没有指定模型，则自动读取配置加上模型；若有 overrides.model 则更新
          if (overrides?.model) {
            const mIdx = tokens.indexOf('--model');
            if (mIdx !== -1 && mIdx + 1 < tokens.length) {
              tokens[mIdx + 1] = overrides.model;
            } else {
              const printIdx = tokens.indexOf('--print');
              const insertIdx = printIdx !== -1 ? printIdx : Math.max(1, tokens.length - 1);
              tokens.splice(insertIdx, 0, '--model', overrides.model);
            }
          } else if (!tokens.includes('--model') && effectiveModel) {
            const printIdx = tokens.indexOf('--print');
            const insertIdx = printIdx !== -1 ? printIdx : Math.max(1, tokens.length - 1);
            tokens.splice(insertIdx, 0, '--model', effectiveModel);
          }

          // 如果没有指定强度，则自动读取配置加上强度；若有 overrides.effort 则更新
          if (overrides?.effort && effectiveEffort) {
            const eIdx = tokens.indexOf('--effort');
            if (eIdx !== -1 && eIdx + 1 < tokens.length) {
              tokens[eIdx + 1] = overrides.effort;
            } else {
              const printIdx = tokens.indexOf('--print');
              const insertIdx = printIdx !== -1 ? printIdx : Math.max(1, tokens.length - 1);
              tokens.splice(insertIdx, 0, '--effort', overrides.effort);
            }
          } else if (!tokens.includes('--effort') && effectiveEffort) {
            const printIdx = tokens.indexOf('--print');
            const insertIdx = printIdx !== -1 ? printIdx : Math.max(1, tokens.length - 1);
            tokens.splice(insertIdx, 0, '--effort', effectiveEffort);
          }

          const modelIdx = tokens.indexOf('--model');
          const effortIdx = tokens.indexOf('--effort');
          if (modelIdx !== -1 && effortIdx !== -1 && effortIdx + 1 < tokens.length) {
            const mVal = (tokens[modelIdx + 1] || '').toLowerCase();
            const eVal = (tokens[effortIdx + 1] || '').toLowerCase();
            if (mVal.endsWith('-high') && (eVal === 'max' || eVal === 'xhigh')) {
              tokens[effortIdx + 1] = 'high';
            } else if (mVal.endsWith('-medium') && ['max', 'xhigh', 'high'].includes(eVal)) {
              tokens[effortIdx + 1] = 'medium';
            } else if (mVal.endsWith('-low') && ['max', 'xhigh', 'high', 'medium'].includes(eVal)) {
              tokens[effortIdx + 1] = 'low';
            }
          }
        } else if (commandAgentKey === 'codex') {
          const bypassIdx = tokens.indexOf('--dangerously-bypass-approvals-and-sandbox');
          if (bypassIdx !== -1) {
            tokens.splice(bypassIdx, 1);
            if (!tokens.includes('-s')) {
              tokens.splice(bypassIdx, 0, '-s', 'workspace-write');
            }
          }
          // codex exec 不支持 -a / --ask-for-approval（仅交互式 codex 根命令支持），若存在则剔除
          let aIdx;
          while ((aIdx = tokens.indexOf('-a')) !== -1) {
            const count = (aIdx + 1 < tokens.length && !tokens[aIdx + 1].startsWith('-')) ? 2 : 1;
            tokens.splice(aIdx, count);
          }
          let askIdx;
          while ((askIdx = tokens.indexOf('--ask-for-approval')) !== -1) {
            const count = (askIdx + 1 < tokens.length && !tokens[askIdx + 1].startsWith('-')) ? 2 : 1;
            tokens.splice(askIdx, count);
          }
          // codex exec 不支持 --effort，若误传则剔除
          let eIdx;
          while ((eIdx = tokens.indexOf('--effort')) !== -1) {
            const count = (eIdx + 1 < tokens.length && !tokens[eIdx + 1].startsWith('-')) ? 2 : 1;
            tokens.splice(eIdx, count);
          }
          if (!tokens.includes('-s')) {
            const execIdx = tokens.indexOf('exec');
            const insertIdx = execIdx !== -1 ? execIdx + 1 : 1;
            tokens.splice(insertIdx, 0, '-s', 'workspace-write');
          }
          if (!tokens.includes('--skip-git-repo-check')) {
            const promptIdx = tokens.length - 1;
            if (promptIdx >= 1) {
              tokens.splice(promptIdx, 0, '--skip-git-repo-check');
            } else {
              tokens.push('--skip-git-repo-check');
            }
          }

          // 如果没有指定模型，则自动读取配置加上模型；若有 overrides.model 则更新
          if (overrides?.model) {
            const mIdx = tokens.indexOf('-m');
            if (mIdx !== -1 && mIdx + 1 < tokens.length) {
              tokens[mIdx + 1] = overrides.model;
            } else {
              const modelIdx = tokens.indexOf('--model');
              if (modelIdx !== -1 && modelIdx + 1 < tokens.length) {
                tokens[modelIdx + 1] = overrides.model;
              } else {
                const execIdx = tokens.indexOf('exec');
                const insertIdx = execIdx !== -1 ? execIdx + 1 : 1;
                tokens.splice(insertIdx, 0, '-m', overrides.model);
              }
            }
          } else if (!tokens.includes('-m') && !tokens.includes('--model') && effectiveModel) {
            const execIdx = tokens.indexOf('exec');
            const insertIdx = execIdx !== -1 ? execIdx + 1 : 1;
            tokens.splice(insertIdx, 0, '-m', effectiveModel);
          }
          if (effectiveEffort) {
            applyCodexReasoningEffort(tokens, effectiveEffort, effectiveMeta.effort.source !== 'default');
          }
        } else if (['gemini', 'gemini.cmd', 'gemini.exe'].includes(exeLower)) {
          let eIdx;
          while ((eIdx = tokens.indexOf('--effort')) !== -1) {
            const count = (eIdx + 1 < tokens.length && !tokens[eIdx + 1].startsWith('-')) ? 2 : 1;
            tokens.splice(eIdx, count);
          }
          if (!tokens.includes('--skip-trust')) {
            const pIdx = tokens.indexOf('-p');
            if (pIdx !== -1) {
              tokens.splice(pIdx, 0, '--skip-trust');
            } else {
              tokens.splice(1, 0, '--skip-trust');
            }
          }
          if (overrides?.model) {
            const mIdx = tokens.indexOf('-m');
            if (mIdx !== -1 && mIdx + 1 < tokens.length) {
              tokens[mIdx + 1] = overrides.model;
            } else {
              const modelIdx = tokens.indexOf('--model');
              if (modelIdx !== -1 && modelIdx + 1 < tokens.length) {
                tokens[modelIdx + 1] = overrides.model;
              } else {
                const pIdx = tokens.indexOf('-p');
                const insertIdx = pIdx !== -1 ? pIdx : 1;
                tokens.splice(insertIdx, 0, '-m', overrides.model);
              }
            }
          } else if (!tokens.includes('-m') && !tokens.includes('--model') && effectiveModel) {
            const pIdx = tokens.indexOf('-p');
            const insertIdx = pIdx !== -1 ? pIdx : 1;
            tokens.splice(insertIdx, 0, '-m', effectiveModel);
          }
        } else if (['claude', 'claude.cmd', 'claude.exe'].includes(exeLower)) {
          if (overrides?.model) {
            const mIdx = tokens.indexOf('--model');
            if (mIdx !== -1 && mIdx + 1 < tokens.length) {
              tokens[mIdx + 1] = overrides.model;
            } else {
              tokens.splice(1, 0, '--model', overrides.model);
            }
          } else if (!tokens.includes('--model') && effectiveModel) {
            tokens.splice(1, 0, '--model', effectiveModel);
          }
        }
      }
    }
    if (!tokens?.length) {
      const effectiveVals = sanitizeSettingsForAgent(resolvedAgent, effectiveMeta.effectiveValues);
      const command = buildCommand({ id: resolvedAgent, customPath: settings.agentCustomPaths?.[resolvedAgent] }, effectiveVals, prompt);
      tokens = [command.command, ...command.args];
    }
    if (cont?.resumeMode === 'native') {
      appendSessionResumeArgs(resolvedAgent, tokens, run.cliSessionId);
    }
    run.cliSessionAgent = resolvedAgent;
    this.runs.save(run);
    // Custom commands receive the same immutable input snapshot through the environment.
    return this.safeExecFn(tokens[0], tokens.slice(1), {
      ...hooks,
      detachedTask: true,
      statusFile,
      stdoutFile,
      stderrFile,
      queue: this.processQueue,
      cwd: run.workDirectory,
      env: {
        ...buildProxyEnv(settings),
        AGENT_TASK_INPUT: run.inputFile,
        AGENT_TASK_RUN_ID: run.runId,
        ...(cont ? {
          AGENT_TASK_RESUME_CONTEXT: cont.resumeContextFile,
          AGENT_TASK_RESUME_MODE: cont.resumeMode
        } : {}),
        GEMINI_CLI_TRUST_WORKSPACE: 'true'
      },
      whitelist: [tokens[0]], allowMultiline: true, maxArgLength: 131072,
      timeout: Math.min((card.maxWatchHours || 30) * 3600000, 86400000)
    });
  }

  // Kept for callers that dispatch an already constructed command.
  runTaskProcess(entry, commandLine, workDir) {
    const tokens = tokenizeCommandLine(commandLine);
    if (!this.safeExecFn || !tokens.length) return;
    return this.safeExecFn(tokens[0], tokens.slice(1), { cwd: workDir,
      env: {
        ...buildProxyEnv(this.getSettings()),
        GEMINI_CLI_TRUST_WORKSPACE: 'true'
      },
      whitelist: [tokens[0]], allowMultiline: true,
      maxArgLength: 131072, timeout: Math.min((entry.card?.maxWatchHours || 30) * 3600000, 86400000) });
  }
}
