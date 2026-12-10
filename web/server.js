import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SettingsStore, buildProxyEnv, formatProxyCommandLine } from './lib/settings-store.js';
import { TaskNotifier } from './lib/notifier.js';
import { TaskMonitor } from './lib/task-monitor.js';
import {
  assertExecWritePath, buildPresetCommand, ExecSyncError, getPresetPrompt, saveTaskExecutionSettings, syncTaskCommand, taskCommandPath
} from './lib/task-exec-sync.js';
import { pickDirectoryDialog } from './lib/folder-picker.js';
import { listDirectoryFolders } from './lib/directory-browser.js';
import { ChainStore, normalizeChains } from './lib/chain-store.js';
import { AgentRegistryService } from './lib/agents.js';
import { TaskExecStore } from './lib/task-exec-store.js';
import { LayoutStore } from './lib/layout-store.js';
import { TemplateStore, validateTaskId, assertSafePathInside } from './lib/template-store.js';
import { TagStore } from './lib/tag-store.js';
import { writeTaskCommandFile, readTaskCommandAt } from './lib/command-writer.js';
import { ChatStore } from './lib/chat-store.js';
import { ChatService } from './lib/chat-service.js';
import { readTaskChatDocument, taskDiscussionPrompt, taskChatContinuation } from './lib/task-chat.js';
import { safeExec } from './lib/safe-exec.js';
import { buildTaskGraph, assertAcyclicGraph } from './lib/task-graph.js';
import { TaskContractStore } from './lib/task-contract-store.js';
import {
  wouldCreateCycle,
  computeHierarchicalLayers,
  computeConnectedComponents,
  mergeLayout,
  pruneLayoutPositions
} from './lib/canvas-layout.js';
import {
  buildCommand,
  resolveEffectiveSettings,
  argsToCommandLineText,
  EFFORT_LEVELS,
  PERMISSION_LEVELS,
  AGENT_PARAM_MAPPINGS,
  getAgentParamMapping,
  normalizeAgentId,
  getAgentCustomPath,
  sanitizeSettingsForAgent
} from './lib/agent-params.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createServer(options = {}) {
  const settingsPath = options.dataDir ? path.join(options.dataDir, 'settings.json') : null;
  const settingsStore = new SettingsStore(settingsPath);
  let currentSettings = settingsStore.load();

  if (options.workDir) {
    currentSettings = settingsStore.switchDirectory(options.workDir);
  } else if (!fs.existsSync(settingsStore.filePath)) {
    currentSettings = settingsStore.save(currentSettings);
  }

  const port = typeof options.port === 'number' ? options.port : (process.env.PORT ? parseInt(process.env.PORT, 10) : 3000);
  const host = options.host || (currentSettings.allowLan ? '0.0.0.0' : '127.0.0.1');

  const notifier = new TaskNotifier(() => currentSettings);
  const chainStore = new ChainStore();
  const taskExecStore = options.taskExecStore || new TaskExecStore();
  const layoutStore = options.layoutStore || new LayoutStore();
  const contractStore = new TaskContractStore();
  const templateStore = options.templateStore || new TemplateStore();
  const chatStore = options.chatStore || new ChatStore();
  const tagStore = options.tagStore || new TagStore();
  const monitor = new TaskMonitor(
    () => currentSettings,
    notifier,
    () => chainStore.load(currentSettings.workDirectory),
    tagStore,
    {
      layoutStore,
      contractStore,
      safeExecFn: options.safeExecFn || safeExec,
      taskExecStore
    }
  );
  const agentService = options.agentService || new AgentRegistryService({
    settingsStore,
    safeExecFn: options.safeExecFn,
    platform: options.platform
  });
  const chatService = options.chatService || new ChatService({
    chatStore,
    safeExecFn: options.safeExecFn,
    agentService,
    settingsStore,
    taskContextProvider: (workDirectory, taskId) => {
      if (path.resolve(workDirectory) !== path.resolve(currentSettings.workDirectory)) throw new Error('工作目录已切换，请重新打开卡片讨论');
      const entry = monitor.findEntry(taskId);
      const task = monitor.currentSnapshot?.tasks?.find(t => t.id === taskId);
      if (!entry?.card || !task) throw new Error('关联任务不存在或不可访问');
      return taskDiscussionPrompt(task,
        readTaskChatDocument(entry.card, entry.card.taskDoc),
        readTaskChatDocument(entry.card, entry.card.feedbackDoc, { tail: true }),
        readTaskChatDocument(entry.card, entry.card.outputDoc, { limit: 4000 }));
    }
  });

  const app = express();
  app.use(express.json());

  // Disable caching for static assets to ensure code changes take effect immediately
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    next();
  });

  // Public static assets
  app.use(express.static(path.join(__dirname, 'public')));

  // Session & Rate Limiting state
  const activeSessions = new Map();
  const loginAttempts = new Map();
  const MAX_LOGIN_FAILS = 5;
  const LOCKOUT_MS = 30000;

  function getClientIp(req) {
    const raw = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    if (raw.startsWith('::ffff:')) return raw.slice(7);
    return raw;
  }

  function isRateLimited(ip) {
    const rec = loginAttempts.get(ip);
    if (!rec) return false;
    if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
      return true;
    }
    if (rec.lockedUntil && rec.lockedUntil <= Date.now()) {
      loginAttempts.delete(ip);
      return false;
    }
    return false;
  }

  function recordFailedLogin(ip) {
    const rec = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
    rec.count++;
    if (rec.count >= MAX_LOGIN_FAILS) {
      rec.lockedUntil = Date.now() + LOCKOUT_MS;
    }
    loginAttempts.set(ip, rec);
  }

  function recordSuccessfulLogin(ip) {
    loginAttempts.delete(ip);
  }

  function verifyPassword(candidate, actual) {
    if (typeof candidate !== 'string' || typeof actual !== 'string') return false;
    const hashCandidate = crypto.createHash('sha256').update(candidate).digest();
    const hashActual = crypto.createHash('sha256').update(actual).digest();
    return crypto.timingSafeEqual(hashCandidate, hashActual);
  }

  function getCookie(req, name) {
    const header = req.headers?.cookie;
    if (!header) return null;
    const parts = header.split(';');
    for (const part of parts) {
      const [k, v] = part.trim().split('=');
      if (k === name) return decodeURIComponent(v || '');
    }
    return null;
  }

  function createSession() {
    const token = crypto.randomBytes(32).toString('hex');
    activeSessions.set(token, {
      createdAt: Date.now(),
      expiresAt: Date.now() + 24 * 3600 * 1000
    });
    return token;
  }

  function validateSession(token) {
    if (!token) return false;
    const sess = activeSessions.get(token);
    if (!sess) return false;
    if (sess.expiresAt < Date.now()) {
      activeSessions.delete(token);
      return false;
    }
    return true;
  }

  function destroySession(token) {
    if (token) activeSessions.delete(token);
  }

  function isLocalhost(req) {
    const ip = getClientIp(req);
    return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
  }

  function isAuthenticated(req) {
    const token = getCookie(req, 'agent_token')
      || req.headers['x-access-token']
      || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);

    if (token && validateSession(token)) {
      return true;
    }

    if (token && verifyPassword(token, currentSettings.accessPassword)) {
      return true;
    }

    return false;
  }

  function requireAuth(req, res, next) {
    if (isAuthenticated(req)) {
      return next();
    }
    return res.status(401).json({ error: '未授权：请提供有效的访问口令' });
  }

  // GET /api/auth/status
  app.get('/api/auth/status', (req, res) => {
    res.json({ loggedIn: isAuthenticated(req) });
  });

  // POST /api/auth/login
  app.post('/api/auth/login', (req, res) => {
    const clientIp = getClientIp(req);
    if (isRateLimited(clientIp)) {
      const rec = loginAttempts.get(clientIp);
      const retryAfterSec = Math.max(1, Math.ceil((rec.lockedUntil - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({ error: '登录失败次数过多，已临时锁定，请稍后再试' });
    }

    const { password } = req.body || {};
    if (!password || !verifyPassword(String(password), currentSettings.accessPassword)) {
      recordFailedLogin(clientIp);
      return res.status(401).json({ error: '口令错误' });
    }

    recordSuccessfulLogin(clientIp);
    const token = createSession();
    res.setHeader('Set-Cookie', `agent_token=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`);
    res.json({ success: true, message: '登录成功' });
  });

  // POST /api/auth/logout
  app.post('/api/auth/logout', (req, res) => {
    const token = getCookie(req, 'agent_token')
      || req.headers['x-access-token']
      || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
    if (token) {
      destroySession(token);
    }
    res.setHeader('Set-Cookie', 'agent_token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    res.json({ success: true, message: '已退出登录' });
  });

  // GET /api/auth/password
  app.get('/api/auth/password', (req, res) => {
    if (!isLocalhost(req) && !isAuthenticated(req)) {
      return res.status(403).json({ error: '非本机访问必须先登录才能查看口令' });
    }
    res.json({ password: currentSettings.accessPassword });
  });

  // POST /api/auth/reset-password
  app.post('/api/auth/reset-password', (req, res) => {
    if (!isLocalhost(req) && !isAuthenticated(req)) {
      return res.status(403).json({ error: '非本机访问必须先登录才能重置口令' });
    }
    const newPassword = settingsStore.resetAccessPassword();
    currentSettings = settingsStore.load();
    activeSessions.clear();
    res.json({ success: true, password: newPassword });
  });

  // GET /api/auth/protected-test
  app.get('/api/auth/protected-test', requireAuth, (req, res) => {
    res.json({ success: true, message: '受保护操作鉴权成功' });
  });

  // GET /api/agents - 获取 Agent 列表与检测状态（只读，无需口令）
  app.get('/api/agents', async (req, res) => {
    try {
      const agents = await agentService.list();
      const winget = await agentService.checkWinget();
      const enrichedAgents = agents.map(agent => {
        const mapping = getAgentParamMapping(agent.id);
        return {
          ...agent,
          mappings: mapping ? {
            effort: mapping.effort,
            permission: mapping.permission
          } : null
        };
      });
      res.json({
        success: true,
        agents: enrichedAgents,
        winget,
        effortLevels: EFFORT_LEVELS,
        permissionLevels: PERMISSION_LEVELS
      });
    } catch (err) {
      res.status(500).json({ error: err.message || '获取 Agent 列表失败' });
    }
  });

  // GET /api/agents/:id/models - 获取 Agent 建议模型列表（只读）
  app.get('/api/agents/:id/models', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const models = await agentService.listModels(req.params.id, { refresh });
      res.json({ success: true, models });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message || '获取模型列表失败' });
    }
  });

  // POST /api/agents/detect - 重新检测 Agent CLI（只读检测，无需口令）
  app.post('/api/agents/detect', async (req, res) => {
    try {
      const { agentId } = req.body || {};
      const winget = await agentService.checkWinget(true);
      if (agentId) {
        const result = await agentService.detectOne(String(agentId).trim());
        const agents = await agentService.list(false);
        return res.json({ success: true, agent: result, agents, winget });
      } else {
        const agents = await agentService.detectAll();
        return res.json({ success: true, agents, winget });
      }
    } catch (err) {
      res.status(500).json({ error: err.message || '检测 Agent CLI 失败' });
    }
  });

  // POST /api/agents/:id/path - 手动配置 Agent CLI 路径（需口令鉴权）
  app.post('/api/agents/:id/path', requireAuth, async (req, res) => {
    try {
      const agentId = req.params.id;
      const { path: customPath } = req.body || {};
      const result = await agentService.setCustomPath(agentId, customPath || '');
      currentSettings = settingsStore.load();
      res.json({ success: true, agent: result });
    } catch (err) {
      const status = (err.message.includes('不存在') || err.message.includes('必须为绝对路径')) ? 400 : 500;
      res.status(status).json({ error: err.message || '设置 Agent 自定义路径失败' });
    }
  });

  // POST /api/agents/:id/install-preview - 生成 winget 安装命令预览与一次性令牌（需口令鉴权）
  app.post('/api/agents/:id/install-preview', requireAuth, async (req, res) => {
    try {
      const preview = await agentService.createInstallPreview(req.params.id);
      res.json(preview);
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message || '生成安装命令预览失败' });
    }
  });

  // POST /api/agents/:id/install - 执行 winget 安装（需口令鉴权与有效确认令牌）
  app.post('/api/agents/:id/install', requireAuth, async (req, res) => {
    try {
      const { token } = req.body || {};
      const result = await agentService.startInstall(req.params.id, token, {
        waitFinish: Boolean(options.syncInstall)
      });
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message || '启动 Agent 安装任务失败' });
    }
  });

  // GET /api/agents/install-status - 获取当前 winget 安装进度与状态（只读）
  app.get('/api/agents/install-status', (req, res) => {
    const task = agentService.getInstallStatus();
    res.json({ success: true, task });
  });

  // Active SSE client connections
  const sseClients = new Set();

  function broadcastSnapshot(snapshot) {
    const data = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  monitor.on('snapshot', (snapshot) => {
    broadcastSnapshot(snapshot);
  });

  // SSE Endpoint
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    res.write('retry: 3000\n\n');

    const current = monitor.currentSnapshot;
    if (current) {
      res.write(`data: ${JSON.stringify(current)}\n\n`);
    }

    sseClients.add(res);

    const pingTimer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(pingTimer);
        sseClients.delete(res);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(pingTimer);
      sseClients.delete(res);
    });
  });

  // GET /api/tasks
  app.get('/api/tasks', (req, res) => {
    res.json(monitor.currentSnapshot || {
      workDirectory: currentSettings.workDirectory,
      scannedAt: new Date().toISOString(),
      tasks: [],
      count: 0,
      message: '正在扫描...',
      errors: []
    });
  });

  // GET /api/tasks/history — 检索历史卡片（含已归档卡片），支持按标签、状态、关键词检索
  app.get('/api/tasks/history', async (req, res) => {
    try {
      if (!monitor.currentSnapshot) {
        await monitor.refresh();
      }
      const tasks = monitor.currentSnapshot?.tasks || [];
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

      const filtered = tasks.filter(t => {
        if (tag) {
          const hasTag = Array.isArray(t.tags) && t.tags.some(item => item.toLowerCase() === tag);
          if (!hasTag) return false;
        }
        if (status && status !== 'all' && t.status !== status) {
          return false;
        }
        if (q) {
          const matchTitle = (t.title || '').toLowerCase().includes(q);
          const matchId = (t.id || '').toLowerCase().includes(q);
          const matchProgress = (t.progress || '').toLowerCase().includes(q);
          const matchTags = Array.isArray(t.tags) && t.tags.some(item => item.toLowerCase().includes(q));
          if (!matchTitle && !matchId && !matchProgress && !matchTags) {
            return false;
          }
        }
        return true;
      });

      const items = filtered.map(t => ({
        id: t.id,
        title: t.title,
        source: t.source,
        status: t.status,
        createdAt: t.createdAt,
        tags: t.tags || [],
        archived: Boolean(t.archived),
        progress: t.progress,
        taskDoc: t.taskDoc,
        feedbackDoc: t.feedbackDoc,
        agent: t.agent || t.source,
        model: t.model,
        effort: t.effort,
        permission: t.permission
      }));

      res.json({ tasks: items, total: items.length });
    } catch (err) {
      res.status(500).json({ error: err.message || '检索历史卡片失败' });
    }
  });

  // GET /api/tasks/:id
  app.get('/api/tasks/:id', (req, res) => {
    const id = req.params.id;
    const snapshot = monitor.currentSnapshot;
    const task = snapshot?.tasks?.find(t => t.id === id);

    if (!task) {
      return res.status(404).json({ error: '任务不存在' });
    }

    let taskDocContent = null;
    let feedbackDocContent = null;
    let commandContent = null;

    let taskDocPath = task.taskDoc;
    if (taskDocPath && !fs.existsSync(taskDocPath) && task.cardPath) {
      const alt = path.resolve(path.dirname(task.cardPath), path.basename(taskDocPath));
      if (fs.existsSync(alt)) taskDocPath = alt;
    }
    if (taskDocPath && fs.existsSync(taskDocPath)) {
      try {
        taskDocContent = fs.readFileSync(taskDocPath, 'utf8');
      } catch {}
    }

    let feedbackDocPath = task.feedbackDoc;
    if (feedbackDocPath && !fs.existsSync(feedbackDocPath) && task.cardPath) {
      const alt = path.resolve(path.dirname(task.cardPath), path.basename(feedbackDocPath));
      if (fs.existsSync(alt)) feedbackDocPath = alt;
    }
    if (feedbackDocPath && fs.existsSync(feedbackDocPath)) {
      try {
        feedbackDocContent = fs.readFileSync(feedbackDocPath, 'utf8');
      } catch {}
    }

    const cardDir = task.cardPath
      ? path.dirname(task.cardPath)
      : path.join(currentSettings.workDirectory, currentSettings.taskSubdirectory || 'tasks');
    const commandPath = path.join(cardDir, `${task.id}.command.txt`);
    if (fs.existsSync(commandPath)) {
      try {
        commandContent = fs.readFileSync(commandPath, 'utf8');
      } catch {}
    }

    const stored = readTaskCommandAt(commandPath);
    res.json({
      task,
      taskDocContent,
      feedbackDocContent,
      commandContent,
      commandPath,
      runs: monitor.runs.history(currentSettings.workDirectory, task.id),
      presetCommandLine: stored?.commandLineText ?? null,
      execSettings: getTaskExecDetails(task, stored)
    });
  });

  function getTaskExecDetails(task, stored = task?.cardPath ? readTaskCommandAt(taskCommandPath(task.cardPath, task.id)) : null) {
    if (!task) return null;
    const overrides = taskExecStore.get(currentSettings.workDirectory, task.id);
    const resolved = resolveEffectiveSettings({
      card: task,
      overrides,
      defaults: currentSettings
    });

    const agentId = resolved.agent.value;
    const sanitized = sanitizeSettingsForAgent(agentId, resolved.effectiveValues);
    const sanitizedResolved = {
      ...resolved,
      model: sanitized.model ? resolved.model : { value: null, source: 'none' },
      effort: sanitized.effort ? resolved.effort : { value: null, source: 'none' },
      permission: sanitized.permission ? resolved.permission : { value: null, source: 'none' },
      effectiveValues: {
        agent: agentId,
        model: sanitized.model,
        effort: sanitized.effort,
        permission: sanitized.permission
      }
    };
    const effectiveValues = sanitizedResolved.effectiveValues;
    const isAutoRisk = effectiveValues.permission === 'auto';

    let preview = {
      command: null,
      args: [],
      commandLineText: '',
      error: null
    };

    try {
      const customPath = getAgentCustomPath(currentSettings, agentId);
      const prompt = stored?.settingsSynced ? getPresetPrompt(stored, currentSettings) : '执行当前任务';
      const built = stored?.settingsSynced
        ? buildPresetCommand(agentId, effectiveValues, prompt, currentSettings)
        : buildCommand({ id: agentId, customPath }, effectiveValues, prompt);
      preview = {
        command: built.command,
        args: built.args,
        prompt,
        commandLineText: argsToCommandLineText(built.command, built.args),
        error: null
      };
    } catch (err) {
      preview = {
        command: null,
        args: [],
        commandLineText: '',
        error: err.message
      };
    }

    return {
      resolved: sanitizedResolved,
      overrides,
      effectiveValues,
      isAutoRisk,
      proxy: {
        enabled: Boolean(currentSettings.proxyEnabled),
        httpProxy: currentSettings.httpProxy || '',
        httpsProxy: currentSettings.httpsProxy || '',
        allProxy: currentSettings.allProxy || '',
        noProxy: currentSettings.noProxy || '',
        proxyCommandLine: formatProxyCommandLine(
          preview.commandLineText,
          currentSettings,
          process.platform === 'win32' ? 'cmd' : 'bash'
        )
      },
      preview
    };
  }

  // GET /api/tasks/history — 检索历史卡片（含已归档卡片），支持按标签、状态、关键词检索
  app.get('/api/tasks/history', async (req, res) => {
    try {
      if (!monitor.currentSnapshot) {
        await monitor.refresh();
      }
      const tasks = monitor.currentSnapshot?.tasks || [];
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

      const filtered = tasks.filter(t => {
        if (tag) {
          const hasTag = Array.isArray(t.tags) && t.tags.some(item => item.toLowerCase() === tag);
          if (!hasTag) return false;
        }
        if (status && status !== 'all' && t.status !== status) {
          return false;
        }
        if (q) {
          const matchTitle = (t.title || '').toLowerCase().includes(q);
          const matchId = (t.id || '').toLowerCase().includes(q);
          const matchProgress = (t.progress || '').toLowerCase().includes(q);
          const matchTags = Array.isArray(t.tags) && t.tags.some(item => item.toLowerCase().includes(q));
          if (!matchTitle && !matchId && !matchProgress && !matchTags) {
            return false;
          }
        }
        return true;
      });

      const items = filtered.map(t => ({
        id: t.id,
        title: t.title,
        source: t.source,
        status: t.status,
        createdAt: t.createdAt,
        tags: t.tags || [],
        archived: Boolean(t.archived),
        progress: t.progress,
        taskDoc: t.taskDoc,
        feedbackDoc: t.feedbackDoc,
        agent: t.agent || t.source,
        model: t.model,
        effort: t.effort,
        permission: t.permission
      }));

      res.json({ tasks: items, total: items.length });
    } catch (err) {
      res.status(500).json({ error: err.message || '检索历史卡片失败' });
    }
  });

  // GET /api/tasks/:id/exec-settings - 获取任务执行设置与命令行预览（只读）
  app.get('/api/tasks/:id/exec-settings', (req, res) => {
    const id = req.params.id;
    const snapshot = monitor.currentSnapshot;
    const task = snapshot?.tasks?.find(t => t.id === id);
    if (!task) {
      return res.status(404).json({ error: '任务不存在' });
    }
    const details = getTaskExecDetails(task);
    res.json({ success: true, ...details });
  });

  function sendExecSyncError(res, err) {
    return res.status(err.status || 400).json({ success: false, error: err.message, ...(err.sync ? { sync: err.sync } : {}) });
  }

  async function readBackExecSettings(task, workDirectory, updated = null) {
    let snapshot;
    try {
      snapshot = await monitor.refreshExecSettings(task, updated, workDirectory);
    } catch {
      throw new ExecSyncError('文件已写入，但任务快照刷新失败，请刷新后检查卡片与命令', 500, updated?.sync);
    }
    const fresh = snapshot?.tasks?.find(item => item.id === task.id);
    if (!fresh) throw new ExecSyncError('文件已写入，但工作目录或任务已变化，请重新打开详情', 409, updated?.sync);
    const commandPath = taskCommandPath(fresh.cardPath, fresh.id);
    const stored = readTaskCommandAt(commandPath);
    return { task: fresh, snapshot, commandPath, commandContent: stored?.raw ?? null,
      presetCommandLine: stored?.commandLineText ?? null,
      ...getTaskExecDetails(fresh, stored) };
  }

  // A save reconciles the actual card and command even if this override already existed.
  app.post('/api/tasks/:id/exec-settings', requireAuth, async (req, res) => {
    try {
      const task = monitor.currentSnapshot?.tasks?.find(item => item.id === req.params.id && item.cardPath && item.status !== 'Invalid');
      if (!task) return res.status(404).json({ error: '任务不存在或卡片已失效' });
      const workDirectory = currentSettings.workDirectory;
      const updated = saveTaskExecutionSettings({ task, settings: currentSettings, request: req.body || {}, store: taskExecStore });
      const fresh = await readBackExecSettings(task, workDirectory, updated);
      res.json({ success: true, settings: updated.saved, sync: updated.sync,
        syncedCard: updated.sync.card === 'updated', syncedCommand: updated.sync.command === 'updated', ...fresh });
    } catch (err) {
      sendExecSyncError(res, err);
    }
  });

  // Reset only the override. The reconciled card and preset are left in place.
  app.delete('/api/tasks/:id/exec-settings', requireAuth, async (req, res) => {
    try {
      const task = monitor.currentSnapshot?.tasks?.find(item => item.id === req.params.id && item.cardPath && item.status !== 'Invalid');
      if (!task) return res.status(404).json({ error: '任务不存在或卡片已失效' });
      const workDirectory = currentSettings.workDirectory;
      assertExecWritePath(workDirectory, taskExecStore.getPath(workDirectory), { stateFile: true });
      taskExecStore.delete(workDirectory, task.id);
      res.json({ success: true, ...await readBackExecSettings(task, workDirectory) });
    } catch (err) {
      sendExecSyncError(res, err);
    }
  });

  app.get('/api/tasks/:id/command', (req, res) => {
    const task = monitor.currentSnapshot?.tasks?.find(item => item.id === req.params.id && item.cardPath);
    const cmdData = task ? readTaskCommandAt(taskCommandPath(task.cardPath, task.id)) : null;
    if (!cmdData) return res.status(404).json({ error: '未找到可读取的预置命令文件' });
    res.json({ success: true, taskId: task.id, ...cmdData });
  });

  // POST /api/tasks/:id/command - 生成或更新 <taskId>.command.txt 命令文件（需口令鉴权）
  app.post('/api/tasks/:id/command', requireAuth, async (req, res) => {
    try {
      const id = req.params.id;
      const snapshot = monitor.currentSnapshot;
      const task = snapshot?.tasks?.find(t => t.id === id);
      if (!task) {
        return res.status(404).json({ error: '任务不存在' });
      }

      const body = req.body || {};
      const customCmd = typeof body.commandLineText === 'string' ? body.commandLineText.trim() : null;
      const autoTrigger = body.autoTrigger !== undefined ? Boolean(body.autoTrigger) : true;

      const details = getTaskExecDetails(task);
      const effective = details.effectiveValues || {};
      if (!task.cardPath) return res.status(404).json({ error: '任务不存在或卡片已失效' });
      assertExecWritePath(currentSettings.workDirectory, taskCommandPath(task.cardPath, id));
      if (!customCmd) {
        const workDirectory = currentSettings.workDirectory;
        const updated = syncTaskCommand(task, currentSettings, effective);
        const fresh = await readBackExecSettings(task, workDirectory, updated);
        return res.json({ success: true, taskId: id, sync: updated.sync, filePath: fresh.commandPath,
          commandLineText: fresh.presetCommandLine, executable: fresh.preview.command, args: fresh.preview.args,
          autoTrigger: readTaskCommandAt(fresh.commandPath)?.autoTrigger ?? false, ...fresh });
      }

      const saved = writeTaskCommandFile(currentSettings.workDirectory, id, {
        taskSubdirectory: path.relative(currentSettings.workDirectory, path.dirname(task.cardPath)),
        commandLineText: customCmd,
        agent: effective.agent || task.agent || 'agy',
        model: effective.model || task.model,
        effort: effective.effort || task.effort,
        permission: effective.permission || task.permission,
        customPath: currentSettings.agentCustomPaths?.[effective.agent || task.agent],
        parentIds: task.parentIds || [],
        taskDocRel: task.taskDoc,
        feedbackDocRel: task.feedbackDoc,
        doneMarker: task.doneMarker,
        autoTrigger
      });

      res.json({ success: true, taskId: id, ...saved });
    } catch (err) {
      sendExecSyncError(res, err);
    }
  });

  // GET /api/chains
  app.get('/api/chains', (req, res) => {
    res.json({
      workDirectory: currentSettings.workDirectory,
      chains: chainStore.load(currentSettings.workDirectory)
    });
  });

  // POST /api/chains — persist ordering in application-owned .state only.
  app.post('/api/chains', async (req, res) => {
    try {
      if (!Array.isArray(req.body?.chains)) {
        return res.status(400).json({ error: 'chains 必须为数组' });
      }
      if (!monitor.currentSnapshot) await monitor.refresh();
      const knownIds = new Set((monitor.currentSnapshot?.tasks || []).map(task => task.id.toLowerCase()));
      const chains = normalizeChains(req.body.chains).map(chain => ({
        ...chain,
        taskIds: chain.taskIds.filter(id => knownIds.has(id.toLowerCase())),
        links: chain.links.filter(link => knownIds.has(link.from.toLowerCase()) && knownIds.has(link.to.toLowerCase())),
        updatedAt: new Date().toISOString()
      }));
      const layout = layoutStore.load(currentSettings.workDirectory);
      const oldChains = chainStore.load(currentSettings.workDirectory);
      const chainEdges = list => buildTaskGraph([...monitor.entries.values()].filter(e => e.card).map(e => ({ id: e.id })), list).links;
      const oldEdges = chainEdges(oldChains), newEdges = chainEdges(chains);
      const key = link => `${link.from.toLowerCase()}\0${link.to.toLowerCase()}`;
      const oldKeys = new Set(oldEdges.map(key)), newKeys = new Set(newEdges.map(key));
      const updatedLayout = structuredClone(layout);
      for (const [child, parents] of Object.entries(updatedLayout.parents)) {
        updatedLayout.parents[child] = parents.filter(parent => !oldKeys.has(key({ from: parent, to: child })) || newKeys.has(key({ from: parent, to: child })));
        for (const link of newEdges) if (link.to.toLowerCase() === child.toLowerCase() && !oldKeys.has(key(link)) && !updatedLayout.parents[child].some(p => p.toLowerCase() === link.from.toLowerCase())) updatedLayout.parents[child].push(link.from);
      }
      assertAcyclicGraph(buildTaskGraph([...monitor.entries.values()].filter(e => e.card).map(e => e.card), chains, updatedLayout));
      layoutStore.save(currentSettings.workDirectory, updatedLayout);
      const saved = chainStore.save(currentSettings.workDirectory, chains);
      const snapshot = await monitor.refresh();
      res.json({ success: true, chains: saved, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // POST /api/chains/:id/start — arm every task in a chain at once.
  app.post('/api/chains/:id/start', async (req, res) => {
    try {
      const chain = chainStore.load(currentSettings.workDirectory).find(item => item.id === req.params.id);
      if (!chain) return res.status(404).json({ error: '串联不存在' });
      await monitor.startTasks(chain.taskIds);
      res.json({ success: true, chain, snapshot: monitor.currentSnapshot });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const buildLayoutResponse = (savedLayout) => {
    const tasks = monitor.currentSnapshot?.tasks || [];
    const merged = mergeLayout(tasks, { ...savedLayout, parents: monitor.graph.parentsMap });
    const computed = computeHierarchicalLayers(merged.tasks, merged.parentsMap, merged.order);
    const grouped = computeConnectedComponents(merged.tasks, merged.parentsMap, merged.order);
    const positions = pruneLayoutPositions(tasks, savedLayout?.positions);

    return {
      success: true,
      workDirectory: currentSettings.workDirectory,
      layout: savedLayout,
      layers: computed.layers,
      layerOfTask: computed.layerOfTask,
      clusters: grouped.clusters,
      isolatedTasks: grouped.isolatedTasks,
      parentsMap: merged.parentsMap,
      order: merged.order,
      positions,
      layoutMode: savedLayout?.layoutMode || null
    };
  };

  // GET /api/layout - 获取当前工作目录的编排画布数据（只读）
  app.get('/api/layout', async (req, res) => {
    try {
      if (!monitor.currentSnapshot) {
        await monitor.refresh();
      }
      const savedLayout = layoutStore.load(currentSettings.workDirectory);
      res.json(buildLayoutResponse(savedLayout));
    } catch (err) {
      res.status(500).json({ error: err.message || '获取编排画布失败' });
    }
  });

  // PUT /api/layout - 更新编排画布拖动排序与层级连线（需口令鉴权）
  app.put('/api/layout', requireAuth, async (req, res) => {
    try {
      await monitor.refresh();
      const candidate = layoutStore.normalize(req.body);
      assertAcyclicGraph(buildTaskGraph([...monitor.entries.values()].filter(e => e.card).map(e => e.card), chainStore.load(currentSettings.workDirectory), candidate));
      const saved = layoutStore.save(currentSettings.workDirectory, candidate);
      await monitor.refresh();
      res.json(buildLayoutResponse(saved));
    } catch (err) {
      res.status(400).json({ error: err.message || '保存编排布局失败' });
    }
  });

  // GET /api/templates - 获取模板列表
  app.get('/api/templates', (req, res) => {
    try {
      const templates = templateStore.list(currentSettings.workDirectory);
      res.json({
        success: true,
        workDirectory: currentSettings.workDirectory,
        templates
      });
    } catch (err) {
      res.status(500).json({ error: err.message || '获取模板列表失败' });
    }
  });

  // GET /api/templates/:id - 获取单个模板详情
  app.get('/api/templates/:id', (req, res) => {
    try {
      const template = templateStore.get(currentSettings.workDirectory, req.params.id);
      if (!template) {
        return res.status(404).json({ error: '未找到指定模板' });
      }
      res.json({
        success: true,
        template
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '获取模板详情失败' });
    }
  });

  // POST /api/templates - 保存选中卡片为模板（需口令鉴权）
  app.post('/api/templates', requireAuth, async (req, res) => {
    try {
      const { name, description, taskIds, includeTaskDocs } = req.body || {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: '模板名称不能为空' });
      }
      if (!Array.isArray(taskIds) || taskIds.length === 0) {
        return res.status(400).json({ error: '请至少选择一张任务卡片' });
      }

      if (!monitor.currentSnapshot) {
        await monitor.refresh();
      }
      const allTasks = monitor.currentSnapshot?.tasks || [];
      const selectedIdSet = new Set(taskIds.map(id => String(id || '').trim()));
      const selectedTasks = allTasks.filter(t => selectedIdSet.has(t.id));

      if (selectedTasks.length === 0) {
        return res.status(400).json({ error: '选中的任务在当前工作目录中不存在' });
      }

      const layout = layoutStore.load(currentSettings.workDirectory);
      const template = templateStore.create(currentSettings.workDirectory, {
        name,
        description,
        selectedTasks,
        parentsMap: monitor.graph.parentsMap,
        includeTaskDocs: Boolean(includeTaskDocs)
      });

      res.json({
        success: true,
        template
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '保存模板失败' });
    }
  });

  // PUT /api/templates/:id - 更新模板名称或描述（需口令鉴权）
  app.put('/api/templates/:id', requireAuth, (req, res) => {
    try {
      const { name, description } = req.body || {};
      const updated = templateStore.update(currentSettings.workDirectory, req.params.id, { name, description });
      res.json({
        success: true,
        template: updated
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '更新模板失败' });
    }
  });

  // DELETE /api/templates/:id - 删除模板（需口令鉴权）
  app.delete('/api/templates/:id', requireAuth, (req, res) => {
    try {
      const deleted = templateStore.delete(currentSettings.workDirectory, req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: '未找到指定模板' });
      }
      res.json({
        success: true,
        message: '模板已删除'
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '删除模板失败' });
    }
  });

  // POST /api/templates/:id/preview - 预览从模板生成的文件列表（需口令鉴权）
  app.post('/api/templates/:id/preview', requireAuth, (req, res) => {
    try {
      const { batchPrefix } = req.body || {};
      const preview = templateStore.preview(
        currentSettings.workDirectory,
        req.params.id,
        batchPrefix,
        currentSettings.taskSubdirectory || 'tasks'
      );
      res.json({
        success: true,
        ...preview
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '预览生成失败' });
    }
  });

  // POST /api/templates/:id/instantiate - 从模板生成新任务卡片并同步布局（需口令鉴权）
  app.post('/api/templates/:id/instantiate', requireAuth, async (req, res) => {
    try {
      const { batchPrefix } = req.body || {};
      const result = templateStore.instantiate(
        currentSettings.workDirectory,
        req.params.id,
        batchPrefix,
        currentSettings.taskSubdirectory || 'tasks',
        layoutStore
      );
      // 触发一次即时扫描刷新
      await monitor.refresh();
      res.json({
        success: true,
        ...result,
        snapshot: monitor.currentSnapshot
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '实例化模板失败' });
    }
  });

  // GET /api/chats - 获取会话列表
  app.get('/api/chats', (req, res) => {
    try {
      const chats = chatStore.list(currentSettings.workDirectory);
      res.json({
        success: true,
        workDirectory: currentSettings.workDirectory,
        chats
      });
    } catch (err) {
      res.status(500).json({ error: err.message || '获取对话列表失败' });
    }
  });

  // GET /api/chats/:id - 获取单个会话详情与历史
  app.get('/api/chats/:id', (req, res) => {
    try {
      const chat = chatStore.get(currentSettings.workDirectory, req.params.id);
      if (!chat) {
        return res.status(404).json({ error: '未找到指定对话' });
      }
      res.json({
        success: true,
        ...chat,
        isActive: chatService.isChatActive(req.params.id)
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '获取对话详情失败' });
    }
  });

  // POST /api/chats - 创建新会话（需口令鉴权）
  app.post('/api/tasks/:id/chat', requireAuth, (req, res) => {
    try {
      const task = monitor.currentSnapshot?.tasks?.find(t => t.id === req.params.id);
      if (!task || !monitor.findEntry(task.id)?.card) return res.status(404).json({ error: '任务不存在或卡片无效' });
      const meta = chatStore.create(currentSettings.workDirectory, getTaskExecDetails(task).effectiveValues, task);
      res.json({ success: true, chat: meta });
    } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
  });

  app.post('/api/chats', requireAuth, (req, res) => {
    try {
      const meta = chatStore.create(currentSettings.workDirectory, req.body || {});
      res.json({
        success: true,
        chat: meta
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '创建对话失败' });
    }
  });

  // PUT /api/chats/:id - 更新会话信息（需口令鉴权）
  app.put('/api/chats/:id', requireAuth, (req, res) => {
    try {
      const patch = {};
      for (const field of ['title', 'agent', 'model', 'effort', 'permission']) {
        if (req.body?.[field] !== undefined) patch[field] = req.body[field];
      }
      const updated = chatStore.updateMeta(currentSettings.workDirectory, req.params.id, patch);
      res.json({
        success: true,
        chat: updated
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '更新对话失败' });
    }
  });

  // DELETE /api/chats/:id - 删除会话（需口令鉴权）
  app.delete('/api/chats/:id', requireAuth, (req, res) => {
    try {
      chatService.stopChat(req.params.id);
      const deleted = chatStore.delete(currentSettings.workDirectory, req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: '未找到指定对话' });
      }
      res.json({
        success: true,
        message: '对话已删除'
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '删除对话失败' });
    }
  });

  // Creating a pending task must not depend on a successful model response.
  app.post('/api/chats/:id/cards', requireAuth, async (req, res) => {
    try {
      const { content, agent, model, effort, permission } = req.body || {};
      const chat = chatStore.get(currentSettings.workDirectory, req.params.id);
      if (!chat) return res.status(404).json({ error: '未找到指定对话' });
      const resolved = resolveEffectiveSettings({ card: chat.meta, overrides: { agent, model, effort, permission }, defaults: currentSettings });
      const explicitModel = (model && typeof model === 'string' && model.trim()) || (chat.meta?.model && typeof chat.meta.model === 'string' && chat.meta.model.trim()) || undefined;
      const card = chatService.createCardFromChat(currentSettings.workDirectory, req.params.id, content, {
        agent: resolved.effectiveValues.agent,
        model: explicitModel,
        effort: effort === null ? null : resolved.effectiveValues.effort,
        permission: resolved.effectiveValues.permission,
        autoTrigger: false
      });
      const snapshot = await monitor.refresh();
      res.json({ success: true, card, snapshot });
    } catch (error) { res.status(400).json({ error: error.message || '生成任务卡片失败' }); }
  });

  // POST /api/chats/:id/messages - 发送消息并触发 Agent CLI（支持 SSE 流式与交互确认，需口令鉴权）
  app.post('/api/chats/:id/messages', requireAuth, async (req, res) => {
    const wantsSse = String(req.headers.accept || '').includes('text/event-stream');
    let heartbeat = null;
    res.once('close', () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (!res.writableEnded) chatService.stopChat(req.params.id);
    });

    if (!wantsSse) {
      try {
        const { content, agent, model, effort, permission, generateCard, autoTrigger, riskConfirmed } = req.body || {};
        const result = await chatService.sendMessage(currentSettings.workDirectory, req.params.id, {
          content,
          agent,
          model,
          effort,
          permission,
          generateCard: Boolean(generateCard),
          autoTrigger: autoTrigger !== undefined ? Boolean(autoTrigger) : true,
          riskConfirmed: Boolean(riskConfirmed)
        });

        if (generateCard) {
          await monitor.refresh();
        }

        res.json({
          success: true,
          ...result,
          snapshot: monitor.currentSnapshot
        });
      } catch (err) {
        const status = err.status || 400;
        res.status(status).json({ error: err.message || '发送消息失败' });
      }
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const sendEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        heartbeat = null;
        return;
      }
      res.write(': ping\n\n');
    }, 15000);

    try {
      const { content, agent, model, effort, permission, generateCard, autoTrigger, riskConfirmed } = req.body || {};
      const result = await chatService.sendMessage(currentSettings.workDirectory, req.params.id, {
        content,
        agent,
        model,
        effort,
        permission,
        generateCard: Boolean(generateCard),
        autoTrigger: autoTrigger !== undefined ? Boolean(autoTrigger) : true,
        riskConfirmed: Boolean(riskConfirmed),
        stream: true,
        onChunk: (chunk) => sendEvent('chunk', chunk),
        onConfirm: (confirmPayload) => sendEvent('confirm', confirmPayload)
      });

      if (generateCard) {
        await monitor.refresh();
      }

      sendEvent('result', {
        success: true,
        ...result,
        snapshot: monitor.currentSnapshot
      });
    } catch (err) {
      sendEvent('error', {
        error: err.message || '发送消息失败',
        status: err.status || 400
      });
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (!res.writableEnded) res.end();
    }
  });

  // POST /api/chats/:id/confirm - 向正在等待确认的会话 CLI 提交用户授权决定（需口令鉴权）
  app.post('/api/chats/:id/confirm', requireAuth, (req, res) => {
    try {
      const accepted = chatService.confirmAction(req.params.id, req.body || {});
      if (!accepted) {
        return res.status(404).json({ error: '未找到对应的待确认操作或操作已超时' });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message || '提交确认失败' });
    }
  });

  // POST /api/chats/:id/stop - 停止正在执行的会话（需口令鉴权）
  app.post('/api/chats/:id/stop', requireAuth, (req, res) => {
    try {
      const stopped = chatService.stopChat(req.params.id);
      res.json({
        success: true,
        stopped,
        message: stopped ? '已发送停止指令' : '该会话当前无正在执行的命令'
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '停止执行失败' });
    }
  });

  app.put('/api/tasks/:id/contract', requireAuth, async (req, res) => {
    try {
      await monitor.refresh();
      const entry = monitor.findEntry(req.params.id);
      if (!entry) return res.status(404).json({ error: '任务不存在' });
      const contract = contractStore.save(currentSettings.workDirectory, entry.id, req.body || {});
      const snapshot = await monitor.refresh();
      res.json({ success: true, contract, snapshot });
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.get('/api/tasks/:id/runs', (req, res) => {
    const entry = monitor.findEntry(req.params.id);
    if (!entry) return res.status(404).json({ error: '任务不存在' });
    res.json({ runs: monitor.runs.history(currentSettings.workDirectory, entry.id) });
  });

  // POST /api/tasks/:id/start — explicit opt-in for cards with autoStart=false.
  app.post('/api/tasks/:id/start', async (req, res) => {
    try {
      const snapshot = await monitor.startTask(req.params.id);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/start-batch — explicitly arm several selected tasks.
  app.post('/api/tasks/start-batch', async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      if (ids.length === 0) return res.status(400).json({ error: '请选择至少一个任务' });
      const snapshot = await monitor.startTasks(ids);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/schedule — 对选中的任务设置定时或延时启动
  app.post('/api/tasks/schedule', async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      if (ids.length === 0) return res.status(400).json({ error: '请选择至少一个任务' });
      const { scheduledAt, delayMinutes, delaySeconds } = req.body || {};
      const snapshot = await monitor.scheduleTasks(ids, { scheduledAt, delayMinutes, delaySeconds });
      res.json({ success: true, count: ids.length, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message || '设置定时/延时启动失败' });
    }
  });

  // POST /api/tasks/cancel-schedule — 取消选中任务的定时计划
  app.post('/api/tasks/cancel-schedule', async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      if (ids.length === 0) return res.status(400).json({ error: '请选择至少一个任务' });
      const snapshot = await monitor.cancelScheduleTasks(ids);
      res.json({ success: true, count: ids.length, snapshot });
    } catch (err) {
      res.status(500).json({ error: err.message || '取消定时启动失败' });
    }
  });

  // POST /api/tasks/:id/stop
  app.post('/api/tasks/:id/stop', async (req, res) => {
    try {
      const snapshot = await monitor.stopTask(req.params.id);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/resume
  app.post('/api/tasks/:id/resume', async (req, res) => {
    try {
      const snapshot = await monitor.resumeTask(req.params.id);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/continue — 断点续跑失败/阻塞/中断的任务
  app.post('/api/tasks/:id/continue', async (req, res) => {
    try {
      let instruction = typeof req.body?.instruction === 'string' ? req.body.instruction : null;
      let discussionContext = false;
      if (req.body?.chatId) {
        // Discussion must finish before its agreed requirements can be dispatched.
        if (chatService.isChatActive(req.body.chatId)) return res.status(409).json({ error: '请先结束当前讨论，再继续执行' });
        instruction = taskChatContinuation(chatStore, currentSettings.workDirectory, req.params.id, req.body.chatId, instruction);
        discussionContext = true;
      }
      const snapshot = await monitor.continueTask(req.params.id, { instruction, discussionContext });
      res.json(snapshot);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/archive
  app.post('/api/tasks/:id/archive', async (req, res) => {
    try {
      const archived = req.body.archived !== false;
      const snapshot = await monitor.archiveTask(req.params.id, archived);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // =================== 标签管理 (Tag Management) ===================

  // GET /api/tags — 获取所有标签及其使用卡片计数（只读公开）
  app.get('/api/tags', async (req, res) => {
    try {
      if (!monitor.currentSnapshot) {
        await monitor.refresh();
      }
      const tasks = monitor.currentSnapshot?.tasks || [];
      const validTaskIds = new Set(tasks.map(t => t.id));
      const cardTagsMap = {};
      for (const t of tasks) {
        const entry = monitor.entries.get(t.id);
        if (entry?.card?.tags) {
          cardTagsMap[t.id] = entry.card.tags;
        }
      }
      const tags = tagStore.getAllTagsWithCounts(
        currentSettings.workDirectory,
        validTaskIds,
        cardTagsMap
      );
      res.json({ tags });
    } catch (err) {
      res.status(500).json({ error: err.message || '获取标签列表失败' });
    }
  });

  // PUT /api/tasks/:id/tags — 更新单张卡片的标签（受 requireAuth 保护）
  app.put('/api/tasks/:id/tags', requireAuth, async (req, res) => {
    try {
      const taskId = req.params.id;
      const rawTags = Array.isArray(req.body?.tags) ? req.body.tags : [];
      const updatedTags = tagStore.setTaskTags(currentSettings.workDirectory, taskId, rawTags);
      const snapshot = await monitor.refresh();
      res.json({ success: true, taskId, tags: updatedTags, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message || '更新卡片标签失败' });
    }
  });

  // POST /api/tags/rename — 全局重命名标签（受 requireAuth 保护）
  app.post('/api/tags/rename', requireAuth, async (req, res) => {
    try {
      const { oldTag, newTag } = req.body || {};
      if (!oldTag || !newTag) {
        return res.status(400).json({ error: '原标签与新标签均不能为空' });
      }
      tagStore.renameTag(currentSettings.workDirectory, oldTag, newTag);
      const snapshot = await monitor.refresh();
      res.json({ success: true, message: `标签 "${oldTag}" 已成功重命名为 "${newTag}"`, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message || '重命名标签失败' });
    }
  });

  // POST /api/tags/merge — 全局合并标签（受 requireAuth 保护）
  app.post('/api/tags/merge', requireAuth, async (req, res) => {
    try {
      const { sourceTags, targetTag } = req.body || {};
      if (!Array.isArray(sourceTags) || sourceTags.length === 0 || !targetTag) {
        return res.status(400).json({ error: '请提供源标签列表与目标标签' });
      }
      tagStore.mergeTags(currentSettings.workDirectory, sourceTags, targetTag);
      const snapshot = await monitor.refresh();
      res.json({ success: true, message: `标签已成功合并入 "${targetTag}"`, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message || '合并标签失败' });
    }
  });

  // DELETE /api/tags/:tag — 全局删除标签（受 requireAuth 保护）
  app.delete('/api/tags/:tag', requireAuth, async (req, res) => {
    try {
      const tagToDelete = decodeURIComponent(req.params.tag || '');
      if (!tagToDelete) {
        return res.status(400).json({ error: '未指定要删除的标签' });
      }
      tagStore.deleteTag(currentSettings.workDirectory, tagToDelete);
      const snapshot = await monitor.refresh();
      res.json({ success: true, message: `标签 "${tagToDelete}" 已全局删除`, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message || '删除标签失败' });
    }
  });

  // =================== 历史卡片检索与快速新建/复制 ===================


  // POST /api/tasks/duplicate — 复制历史卡片为新卡片（受 requireAuth 保护）
  app.post('/api/tasks/duplicate', requireAuth, async (req, res) => {
    try {
      const {
        sourceTaskId,
        newTaskId,
        title,
        taskDocContent,
        tags,
        agent,
        model,
        effort,
        permission
      } = req.body || {};

      if (!newTaskId) {
        return res.status(400).json({ error: '新任务 ID 不能为空' });
      }

      validateTaskId(newTaskId);

      const resolvedWorkDir = path.resolve(currentSettings.workDirectory);
      const taskSubdir = currentSettings.taskSubdirectory || 'tasks';
      const tasksDir = path.join(resolvedWorkDir, taskSubdir);

      if (!fs.existsSync(tasksDir)) {
        fs.mkdirSync(tasksDir, { recursive: true });
      }

      const cardFilePath = path.join(tasksDir, `${newTaskId}.json`);
      const taskDocPath = path.join(tasksDir, `${newTaskId}-task.md`);
      const feedbackDocPath = path.join(tasksDir, `${newTaskId}-feedback.md`);

      assertSafePathInside(resolvedWorkDir, cardFilePath);
      assertSafePathInside(resolvedWorkDir, taskDocPath);
      assertSafePathInside(resolvedWorkDir, feedbackDocPath);

      if (fs.existsSync(cardFilePath) || fs.existsSync(taskDocPath) || fs.existsSync(feedbackDocPath)) {
        return res.status(400).json({ error: `目标任务文件 "${newTaskId}" 已存在，禁止覆盖` });
      }

      let sourceCard = null;
      let sourceTaskContent = '';

      if (sourceTaskId) {
        const sourceEntry = monitor.entries.get(sourceTaskId);
        if (sourceEntry?.card) {
          sourceCard = sourceEntry.card;
        } else {
          const candidatePath = path.join(tasksDir, `${sourceTaskId}.json`);
          if (fs.existsSync(candidatePath)) {
            try {
              sourceCard = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
            } catch {}
          }
        }

        if (sourceCard && sourceCard.taskDoc && fs.existsSync(sourceCard.taskDoc)) {
          try {
            sourceTaskContent = fs.readFileSync(sourceCard.taskDoc, 'utf8');
          } catch {}
        }
      }

      const effectiveTitle = (title || sourceCard?.title || '新任务').trim();
      const effectiveSource = (agent || sourceCard?.agent || sourceCard?.source || 'custom-agent');
      const nowIso = new Date().toISOString();
      const relTaskDoc = path.join(taskSubdir, `${newTaskId}-task.md`).replace(/\\/g, '/');
      const relFeedbackDoc = path.join(taskSubdir, `${newTaskId}-feedback.md`).replace(/\\/g, '/');

      const initialTags = Array.isArray(tags) ? tags : (sourceCard?.tags || []);

      const newCard = {
        schema: 1,
        id: newTaskId,
        title: effectiveTitle,
        source: effectiveSource,
        createdAt: nowIso,
        taskDoc: relTaskDoc,
        feedbackDoc: relFeedbackDoc,
        doneMarker: `DONE-${newTaskId}`,
        blockedPrefix: 'BLOCKED:',
        progressPrefix: 'PROGRESS:',
        totalStages: sourceCard?.totalStages || 4,
        staleAfterMinutes: sourceCard?.staleAfterMinutes || currentSettings.defaultStaleAfterMinutes || 30,
        maxWatchHours: sourceCard?.maxWatchHours || currentSettings.defaultMaxWatchHours || 30,
        agent: agent || sourceCard?.agent || undefined,
        mode: sourceCard?.mode || 'cli',
        model: model !== undefined ? model : sourceCard?.model,
        effort: effort !== undefined ? effort : sourceCard?.effort,
        permission: permission !== undefined ? permission : sourceCard?.permission,
        tags: Array.isArray(initialTags) ? initialTags : []
      };

      // 1. 写入任务卡片 JSON
      fs.writeFileSync(cardFilePath, JSON.stringify(newCard, null, 2), 'utf8');

      // 2. 写入任务单 Markdown
      const finalTaskContent = (taskDocContent !== undefined ? taskDocContent : sourceTaskContent) ||
`# ${effectiveTitle}

任务 ID：\`${newTaskId}\`
创建时间：${nowIso}

## 需求
（在此编写具体任务需求）
`;
      fs.writeFileSync(taskDocPath, finalTaskContent, 'utf8');

      // 3. 写入回馈文档骨架（严禁预填完成或阻塞标记）
      const finalFeedbackContent =
`# 回馈：${effectiveTitle}

（由执行 agent 在此追加 PROGRESS / DONE / BLOCKED 行）
`;
      fs.writeFileSync(feedbackDocPath, finalFeedbackContent, 'utf8');

      // 4. 同步写入标签至 .state/tags.json
      if (Array.isArray(initialTags) && initialTags.length > 0) {
        try {
          tagStore.setTaskTags(currentSettings.workDirectory, newTaskId, initialTags);
        } catch {}
      }

      // 5. 预写执行命令文件 <newTaskId>.command.txt（但不执行）
      let commandInfo = null;
      try {
        commandInfo = writeTaskCommandFile(currentSettings.workDirectory, newTaskId, {
          taskSubdirectory: taskSubdir,
          agent: newCard.agent || newCard.source || 'agy',
          model: newCard.model,
          effort: newCard.effort,
          permission: newCard.permission,
          parentIds: newCard.parentIds || [],
          taskDocRel: relTaskDoc,
          feedbackDocRel: relFeedbackDoc,
          doneMarker: newCard.doneMarker,
          autoTrigger: true
        });
      } catch {}

      // 6. 刷新监控
      const snapshot = await monitor.refresh();

      res.json({
        success: true,
        taskId: newTaskId,
        card: newCard,
        commandPath: commandInfo?.filePath || null,
        snapshot
      });
    } catch (err) {
      res.status(400).json({ error: err.message || '复制创建任务失败' });
    }
  });

  // POST /api/refresh
  app.post('/api/refresh', async (req, res) => {
    try {
      const snapshot = await monitor.refresh();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/directories
  app.get('/api/directories', (req, res) => {
    res.json({
      current: currentSettings.workDirectory,
      directories: settingsStore.getDirectoriesList(currentSettings)
    });
  });

  app.get('/api/directories/folders', requireAuth, async (req, res) => {
    try {
      const result = await listDirectoryFolders(req.query.path ?? currentSettings.workDirectory);
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(400).json({ error: error.message || '无法浏览目录' });
    }
  });

  // POST /api/directories/browse (Triggers OS native folder picker dialog)
  app.post('/api/directories/browse', async (req, res) => {
    try {
      const result = await (options.pickDirectoryFn || pickDirectoryDialog)();
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/directories/add
  app.post('/api/directories/add', async (req, res) => {
    try {
      const { directory, alias } = req.body;
      const saved = settingsStore.addDirectory(directory, alias);
      currentSettings = saved;
      const snapshot = await monitor.switchWorkDirectory();
      res.json({
        success: true,
        current: currentSettings.workDirectory,
        directories: settingsStore.getDirectoriesList(currentSettings),
        snapshot
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // POST /api/directories/remove
  app.post('/api/directories/remove', async (req, res) => {
    try {
      const { directory } = req.body;
      const oldCurrent = currentSettings.workDirectory;
      const saved = settingsStore.removeDirectory(directory);
      currentSettings = saved;
      let snapshot = monitor.currentSnapshot;
      if (oldCurrent !== currentSettings.workDirectory) {
        snapshot = await monitor.switchWorkDirectory();
      }
      res.json({
        success: true,
        current: currentSettings.workDirectory,
        directories: settingsStore.getDirectoriesList(currentSettings),
        snapshot
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // POST /api/directories/switch
  app.post('/api/directories/switch', async (req, res) => {
    try {
      const { directory, alias } = req.body;
      const saved = settingsStore.switchDirectory(directory, alias);
      currentSettings = saved;
      const snapshot = await monitor.switchWorkDirectory();
      res.json({
        success: true,
        current: currentSettings.workDirectory,
        directories: settingsStore.getDirectoriesList(currentSettings),
        snapshot
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // GET /api/settings
  app.get('/api/settings', (req, res) => {
    const safeSettings = { ...currentSettings };
    if (safeSettings.barkDeviceKey) {
      const len = safeSettings.barkDeviceKey.length;
      safeSettings.barkDeviceKeyMasked = len > 4
        ? safeSettings.barkDeviceKey.slice(0, 2) + '****' + safeSettings.barkDeviceKey.slice(-2)
        : '****';
    } else {
      safeSettings.barkDeviceKeyMasked = '';
    }
    // Never expose accessPassword in plaintext
    safeSettings.accessPasswordMasked = '********';
    delete safeSettings.accessPassword;
    res.json(safeSettings);
  });

  // POST /api/settings
  app.post('/api/settings', async (req, res) => {
    try {
      const input = req.body;
      if (input.barkDeviceKey === '****' || input.barkDeviceKey?.includes('****')) {
        input.barkDeviceKey = currentSettings.barkDeviceKey;
      }
      if (!input.accessPassword || input.accessPassword === '********' || input.accessPassword.includes('****')) {
        input.accessPassword = currentSettings.accessPassword;
      }

      const saved = settingsStore.save(input);
      currentSettings = saved;
      monitor.setupTimer();
      monitor.setupWatcher();
      const snapshot = await monitor.refresh();
      res.json({ success: true, settings: saved, snapshot });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // GET /api/settings/prompt
  app.get('/api/settings/prompt', (req, res) => {
    const customSettings = {
      ...currentSettings,
      workDirectory: req.query.workDir || currentSettings.workDirectory,
      taskSubdirectory: req.query.taskSubdirectory || req.query.subDir || currentSettings.taskSubdirectory || 'tasks',
      defaultSource: req.query.source || currentSettings.defaultSource,
      defaultDoneMarkerTemplate: req.query.marker || currentSettings.defaultDoneMarkerTemplate,
      defaultBlockedPrefix: req.query.blocked || currentSettings.defaultBlockedPrefix,
      defaultProgressPrefix: req.query.progress || currentSettings.defaultProgressPrefix
    };
    const prompt = settingsStore.generateAgentPrompt(customSettings, customSettings.workDirectory);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.send(prompt);
  });

  // GET /api/settings/protocol
  app.get('/api/settings/protocol', (req, res) => {
    const customSettings = {
      ...currentSettings,
      workDirectory: req.query.workDir || currentSettings.workDirectory,
      taskSubdirectory: req.query.taskSubdirectory || req.query.subDir || currentSettings.taskSubdirectory || 'tasks',
      defaultSource: req.query.source || currentSettings.defaultSource,
      defaultDoneMarkerTemplate: req.query.marker || currentSettings.defaultDoneMarkerTemplate,
      defaultBlockedPrefix: req.query.blocked || currentSettings.defaultBlockedPrefix,
      defaultProgressPrefix: req.query.progress || currentSettings.defaultProgressPrefix
    };
    const json = settingsStore.generateProtocolJson(customSettings, customSettings.workDirectory);
    const download = req.query.download === '1';
    if (download) {
      res.setHeader('Content-Disposition', 'attachment; filename=".agent-protocol.json"');
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(json);
  });

  // Fallback to index.html for SPA
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  // Start monitor & HTTP server
  monitor.start();

  let serverInstance = null;
  const sockets = new Set();
  const startPromise = new Promise((resolve) => {
    serverInstance = app.listen(port, host, () => {
      resolve();
    });
    serverInstance.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
  });

  async function close(closeOptions = {}) {
    monitor.stop({ preserveDetached: closeOptions.preserveDetached !== false });
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    for (const sock of sockets) {
      try { sock.destroy(); } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => {
      if (serverInstance) {
        if (typeof serverInstance.closeAllConnections === 'function') {
          serverInstance.closeAllConnections();
        }
        serverInstance.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  return {
    app,
    get server() { return serverInstance; },
    monitor,
    settingsStore,
    layoutStore,
    templateStore,
    chatStore,
    chatService,
    tagStore,
    agentService,
    startPromise,
    close,
    requireAuth,
    activeSessions,
    loginAttempts,
    host
  };
}

// Auto-run if executed directly
const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectRun) {
  const args = process.argv.slice(2);
  let customPort = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  let customHost = null;
  let customWorkDir = null;
  let customDataDir = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      customPort = parseInt(args[++i], 10);
    } else if (args[i] === '--host' && args[i + 1]) {
      customHost = args[++i];
    } else if (args[i] === '--workdir' && args[i + 1]) {
      customWorkDir = path.resolve(args[++i]);
    } else if (args[i] === '--data-dir' && args[i + 1]) {
      customDataDir = path.resolve(args[++i]);
    }
  }

  const instance = createServer({
    port: customPort,
    host: customHost,
    workDir: customWorkDir,
    dataDir: customDataDir
  });

  instance.startPromise.then(() => {
    const addr = instance.server.address();
    const boundHost = addr.address === '0.0.0.0' ? '0.0.0.0' : addr.address;
    console.log(`[AgentFlowEditor (AFE)] 运行于: http://${boundHost}:${addr.port}`);
  });

  process.on('SIGTERM', () => instance.close());
  process.on('SIGINT', () => instance.close());

  process.on('uncaughtException', (err) => {
    console.error('[AgentFlowEditor (AFE)] 未捕获异常:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[AgentFlowEditor (AFE)] 未处理 Promise 拒绝:', reason);
  });
}
