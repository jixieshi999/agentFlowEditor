import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { safeExec } from './safe-exec.js';
import { buildProxyEnv } from './settings-store.js';
import { readCodexModels } from './codex-models.js';

/**
 * 默认首批 Agent 注册表（配置驱动）
 * 新增 Agent 仅需在此处扩展配置，无需改动核心业务逻辑
 */
export const DEFAULT_AGENTS = [
  {
    id: 'antigravity',
    name: 'Antigravity (agy)',
    command: 'agy',
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: '安装 Antigravity 客户端后，CLI 工具 agy 会自动配置至系统 PATH'
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    command: 'codex',
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: '通过 npm 全局安装：npm install -g @openai/codex'
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: '通过 npm 全局安装：npm install -g @google/gemini-cli'
  },
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: '通过 npm 全局安装：npm install -g @anthropic-ai/claude-code'
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    command: null,
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: 'DeepSeek 官方目前暂无统一官方 CLI 二进制，请点击“手动指定路径”配置您本地封装的脚本或 CLI'
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    command: null,
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: 'WorkBuddy 通过 codebuddy CLI 执行，请使用 CodeBuddy CLI 项；如需自定义封装脚本，可手动指定路径'
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy CLI',
    command: 'codebuddy',
    versionArgs: ['--version'],
    wingetId: null,
    manualInstall: '通过 npm 全局安装：npm install -g @tencent-ai/codebuddy-code'
  }
];

/**
 * 从版本命令输出中提取干净的版本号
 */
export function extractVersion(output = '') {
  if (!output || typeof output !== 'string') return null;

  const trimmed = output.trim();
  if (!trimmed) return null;

  // 1. 尝试匹配形如 1.4.9 或 v0.167.1 或 0.167.1-beta
  const semverMatch = trimmed.match(/(?:version\s*|v|cli\s*|@)?([0-9]+\.[0-9]+(?:\.[0-9a-zA-Z._-]+)?)/i);
  if (semverMatch && semverMatch[1]) {
    return semverMatch[1];
  }

  // 2. 取第一行非空文本，若长度合适则返回
  const firstLine = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0];
  if (firstLine && firstLine.length <= 40) {
    return firstLine;
  }

  return 'unknown';
}

/**
 * 在 Windows 下从 where 输出的多行路径中选择最适合的可执行文件
 */
const RUNNABLE_WINDOWS_EXT = new Set(['.exe', '.cmd', '.bat', '.com']);

/**
 * `where.exe <name>` 在 npm 全局安装目录下可能只返回无扩展名的 sh 包装脚本
 * （如 C:\nvm4w\nodejs\codebuddy），Node 无法直接 spawn 它，会报 ENOENT。
 * 这里把无扩展名的候选替换成同目录下真实可执行的 .exe / .cmd / .bat。
 */
function expandRunnableWindowsPath(candidate) {
  const ext = path.extname(candidate).toLowerCase();
  if (RUNNABLE_WINDOWS_EXT.has(ext)) return candidate;
  for (const tryExt of ['.exe', '.cmd', '.bat']) {
    const full = candidate + tryExt;
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {}
  }
  return candidate;
}

export function selectBestWindowsPath(lines = []) {
  if (!lines || lines.length === 0) return null;
  const cleanLines = lines.map(l => l.trim()).filter(Boolean).map(expandRunnableWindowsPath);
  if (cleanLines.length === 0) return null;

  // 优先 .exe
  const exe = cleanLines.find(p => p.toLowerCase().endsWith('.exe'));
  if (exe) return exe;

  // 其次 .cmd
  const cmd = cleanLines.find(p => p.toLowerCase().endsWith('.cmd'));
  if (cmd) return cmd;

  // 再次 .bat
  const bat = cleanLines.find(p => p.toLowerCase().endsWith('.bat'));
  if (bat) return bat;

  // 默认第一行
  return cleanLines[0];
}

/**
 * 检测单个 Agent 的安装状态与版本
 */
export async function detectAgent(agent, customPath = null, options = {}) {
  const safeExecFn = options.safeExecFn || safeExec;
  const timeoutMs = options.timeoutMs || 4000;
  const platform = options.platform || process.platform;

  const baseResult = {
    id: agent.id,
    name: agent.name,
    command: agent.command,
    status: 'not_installed',
    installed: false,
    path: null,
    version: null,
    isCustom: false,
    wingetId: agent.wingetId || null,
    manualInstall: agent.manualInstall || null,
    error: null
  };

  let targetExecutable = null;
  let isCustom = false;

  // 1. 检查是否有手动指定的路径（高优先级）
  if (customPath && typeof customPath === 'string' && customPath.trim()) {
    const trimmedPath = customPath.trim();
    if (!fs.existsSync(trimmedPath)) {
      return {
        ...baseResult,
        status: 'failed',
        path: trimmedPath,
        isCustom: true,
        error: `指定的自定义路径不存在: "${trimmedPath}"`
      };
    }
    try {
      if (!fs.statSync(trimmedPath).isFile()) {
        return {
          ...baseResult,
          status: 'failed',
          path: trimmedPath,
          isCustom: true,
          error: `指定的自定义路径不是有效文件: "${trimmedPath}"`
        };
      }
    } catch (e) {
      return {
        ...baseResult,
        status: 'failed',
        path: trimmedPath,
        isCustom: true,
        error: `读取自定义路径状态失败: ${e.message}`
      };
    }
    targetExecutable = trimmedPath;
    isCustom = true;
  } else {
    // 2. 无手动路径时，检查是否配置了 command
    if (!agent.command || typeof agent.command !== 'string' || !agent.command.trim()) {
      return {
        ...baseResult,
        status: 'unconfigured',
        error: null
      };
    }

    const commandName = agent.command.trim();
    const lookupCmd = platform === 'win32' ? 'where.exe' : 'which';

    try {
      const lookupRes = await safeExecFn(lookupCmd, [commandName], {
        whitelist: [lookupCmd, 'where', 'where.exe', 'which'],
        timeout: timeoutMs
      });

      if (lookupRes.timedOut) {
        return {
          ...baseResult,
          status: 'failed',
          error: `PATH 查找超时 (${lookupCmd} ${commandName})`
        };
      }

      if (lookupRes.exitCode !== 0 || !lookupRes.stdout || !lookupRes.stdout.trim()) {
        return {
          ...baseResult,
          status: 'not_installed'
        };
      }

      const lines = lookupRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      targetExecutable = platform === 'win32'
        ? selectBestWindowsPath(lines)
        : lines[0];

      if (!targetExecutable) {
        return {
          ...baseResult,
          status: 'not_installed'
        };
      }
    } catch (lookupErr) {
      return {
        ...baseResult,
        status: 'failed',
        error: `PATH 查找出错: ${lookupErr.message}`
      };
    }
  }

  // 3. 执行版本探测命令
  try {
    const versionArgs = Array.isArray(agent.versionArgs) && agent.versionArgs.length > 0
      ? agent.versionArgs
      : ['--version'];

    const targetBase = path.basename(targetExecutable);
    const verRes = await safeExecFn(targetExecutable, versionArgs, {
      whitelist: [targetExecutable, agent.command, targetBase].filter(Boolean),
      timeout: timeoutMs
    });

    if (verRes.timedOut) {
      return {
        ...baseResult,
        status: 'failed',
        path: targetExecutable,
        isCustom,
        error: `获取版本超时 (${timeoutMs}ms)`
      };
    }

    if (verRes.exitCode !== 0) {
      return {
        ...baseResult,
        status: 'failed',
        path: targetExecutable,
        isCustom,
        error: verRes.stderr?.trim() || verRes.stdout?.trim() || `版本命令退出码非零 (${verRes.exitCode})`
      };
    }

    const outputText = (verRes.stdout || verRes.stderr || '').trim();
    const parsedVersion = extractVersion(outputText);
    return {
      ...baseResult,
      status: 'installed',
      installed: true,
      path: targetExecutable,
      version: parsedVersion,
      isCustom,
      error: null
    };
  } catch (verErr) {
    return {
      ...baseResult,
      status: 'failed',
      path: targetExecutable,
      isCustom,
      error: verErr.message || '执行版本命令失败'
    };
  }
}

/**
 * 检查系统 winget 工具是否可用
 */
export async function checkWingetAvailable(options = {}) {
  const safeExecFn = options.safeExecFn || safeExec;
  const timeoutMs = options.timeoutMs || 3000;
  const platform = options.platform || process.platform;

  if (platform !== 'win32') {
    return { available: false, version: null, reason: '仅在 Windows 平台上支持 winget' };
  }

  try {
    const res = await safeExecFn('winget', ['--version'], {
      whitelist: ['winget', 'winget.exe'],
      timeout: timeoutMs
    });
    if (res.exitCode === 0 && res.stdout) {
      const ver = extractVersion(res.stdout);
      return { available: true, version: ver || res.stdout.trim() };
    }
    return { available: false, version: null, reason: res.stderr?.trim() || 'winget 返回非零退出码' };
  } catch (err) {
    return { available: false, version: null, reason: err.message };
  }
}

/**
 * 解析 antigravity (`agy models`) CLI 输出的可用模型列表
 */
export function parseAgyModelsOutput(stdout) {
  if (!stdout || typeof stdout !== 'string') return [];
  const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const models = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (lower.startsWith('fetching') || lower.startsWith('error:') || lower.startsWith('warning:')) continue;
    const parts = line.split(/\t|\s{2,}/);
    const id = parts[0]?.trim();
    if (!id || !/^[a-zA-Z0-9._:/-]+$/.test(id)) continue;
    const label = parts[1]?.trim() || id;
    if (!models.some(m => m.id === id)) {
      models.push({ id, label, source: 'cli' });
    }
  }
  return models;
}

/**
 * codebuddy 的模型别名（跨版本稳定），作为解析失败时的兜底。
 * 具体模型名（gpt-6.1-sol / grok-4.7 / gemini-3.8-flash …）**不要写死**：
 * 同一台机器隔一天再跑，列表就从 gpt-5.6-sol / gemini-3.5-flash 换了一批。
 */
const CODEBUDDY_MODEL_ALIASES = {
  'default-model': '默认模型',
  'fast-model': '快速模型',
  'balanced-model': '均衡模型',
  'primary-model': '主力模型',
  'deep-model': '深度思考模型'
};

/**
 * 从 `codebuddy --help` 的 `--model` 说明里解析可用模型：
 * `--model <model> ... Currently supported: (a, b, c)`
 * 这是本地命令，不消耗额度，也不依赖登录状态。
 */
export function parseCodebuddyModelsOutput(text = '') {
  const raw = String(text || '');
  const match = raw.match(/Currently supported:\s*\(([^)]*)\)/i);
  if (!match) return [];
  const models = [];
  for (const id of match[1].split(',').map(part => part.trim()).filter(Boolean)) {
    if (models.some(m => m.id === id)) continue;
    const alias = CODEBUDDY_MODEL_ALIASES[id];
    models.push({ id, label: alias ? `${alias} (${id})` : id, source: 'cli' });
  }
  return models;
}

function withCustomModel(models, customModel) {
  const list = (models || []).map(m => ({ ...m }));
  if (customModel && !list.some(m => m.id === customModel)) {
    list.push({ id: customModel, label: customModel, source: 'setting' });
  }
  return list;
}

/**
 * Agent 注册表与检测服务管理类
 */
export class AgentRegistryService {
  constructor(options = {}) {
    this.registry = options.registry || DEFAULT_AGENTS;
    this.settingsStore = options.settingsStore || null;
    this.safeExecFn = options.safeExecFn || safeExec;
    this.timeoutMs = options.timeoutMs || 4000;
    this.platform = options.platform || process.platform;
    this.cache = new Map();
    this.modelsCache = new Map();
    this.lastDetectedAt = null;
    this.isDetecting = false;

    // Winget 安装状态与一次性确认令牌池
    this.wingetStatus = null;
    this.installTokens = new Map(); // token -> { token, agentId, wingetId, commandText, expiresAt }
    this.currentInstallTask = null; // 当前运行的安装任务
  }

  async checkWinget(force = false) {
    if (!this.wingetStatus || force) {
      this.wingetStatus = await checkWingetAvailable({
        safeExecFn: this.safeExecFn,
        platform: this.platform
      });
    }
    return this.wingetStatus;
  }

  getCustomPaths() {
    if (!this.settingsStore) return {};
    try {
      const s = this.settingsStore.load();
      return s.agentCustomPaths || {};
    } catch {
      return {};
    }
  }

  async detectOne(agentId) {
    const agent = this.registry.find(a => a.id === agentId);
    if (!agent) {
      throw new Error(`未知的 Agent ID: "${agentId}"`);
    }
    const customPaths = this.getCustomPaths();
    const customPath = customPaths[agentId] || null;
    const result = await detectAgent(agent, customPath, {
      safeExecFn: this.safeExecFn,
      timeoutMs: this.timeoutMs,
      platform: this.platform
    });
    this.cache.set(agentId, result);
    return result;
  }

  async detectAll() {
    this.isDetecting = true;
    try {
      const customPaths = this.getCustomPaths();
      const promises = this.registry.map(agent => {
        const customPath = customPaths[agent.id] || null;
        return detectAgent(agent, customPath, {
          safeExecFn: this.safeExecFn,
          timeoutMs: this.timeoutMs,
          platform: this.platform
        });
      });
      const results = await Promise.all(promises);
      for (const res of results) {
        this.cache.set(res.id, res);
      }
      this.lastDetectedAt = new Date().toISOString();
      return results;
    } finally {
      this.isDetecting = false;
    }
  }

  async list(autoDetect = true) {
    if (this.cache.size === 0 && autoDetect) {
      return await this.detectAll();
    }

    const customPaths = this.getCustomPaths();
    return this.registry.map(agent => {
      const cached = this.cache.get(agent.id);
      if (cached) {
        return cached;
      }
      return {
        id: agent.id,
        name: agent.name,
        command: agent.command,
        status: agent.command ? 'not_detected' : 'unconfigured',
        installed: false,
        path: customPaths[agent.id] || null,
        version: null,
        isCustom: Boolean(customPaths[agent.id]),
        wingetId: agent.wingetId || null,
        manualInstall: agent.manualInstall || null,
        error: null
      };
    });
  }

  async setCustomPath(agentId, customPath) {
    if (!this.settingsStore) {
      throw new Error('未配置 SettingsStore，无法保存自定义路径');
    }
    const agent = this.registry.find(a => a.id === agentId);
    if (!agent) {
      throw new Error(`未知的 Agent ID: "${agentId}"`);
    }
    this.settingsStore.setAgentCustomPath(agentId, customPath);
    return await this.detectOne(agentId);
  }

  /**
   * 生成安装命令预览与一次性确认令牌
   */
  async createInstallPreview(agentId) {
    const agent = this.registry.find(a => a.id === agentId);
    if (!agent) {
      const err = new Error(`未找到 ID 为 "${agentId}" 的 Agent`);
      err.statusCode = 404;
      throw err;
    }

    if (!agent.wingetId || typeof agent.wingetId !== 'string' || !agent.wingetId.trim()) {
      const err = new Error(`Agent "${agent.name}" 未在注册表中配置 winget 包名，暂不支持通过 winget 自动安装`);
      err.statusCode = 400;
      throw err;
    }

    const winget = await this.checkWinget();
    if (!winget.available) {
      const err = new Error(`未检测到可用的 winget 工具（${winget.reason || '未安装'}），请手动安装`);
      err.statusCode = 400;
      throw err;
    }

    const cleanWingetId = agent.wingetId.trim();
    const commandText = `winget install --id ${cleanWingetId} -e --accept-package-agreements --accept-source-agreements`;
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5分钟有效

    this.installTokens.set(token, {
      token,
      agentId: agent.id,
      wingetId: cleanWingetId,
      commandText,
      expiresAt
    });

    return {
      success: true,
      agentId: agent.id,
      agentName: agent.name,
      wingetId: cleanWingetId,
      commandText,
      token,
      expiresAt
    };
  }

  /**
   * 执行安装命令（严格校验令牌，同一时刻仅允许一个安装任务）
   */
  async startInstall(agentId, token, options = {}) {
    if (!token || typeof token !== 'string') {
      const err = new Error('缺少确认令牌，请先获取安装命令预览并确认');
      err.statusCode = 403;
      throw err;
    }

    const tokenData = this.installTokens.get(token);
    if (!tokenData || tokenData.expiresAt < Date.now()) {
      if (tokenData) this.installTokens.delete(token);
      const err = new Error('确认令牌已失效或已过期，请重新发起确认');
      err.statusCode = 403;
      throw err;
    }

    if (tokenData.agentId !== agentId) {
      this.installTokens.delete(token);
      const err = new Error('确认令牌与目标 Agent 不匹配，已被安全策略拦截');
      err.statusCode = 403;
      throw err;
    }

    // 令牌通过校验后立即销毁，确保单次有效不可重放
    this.installTokens.delete(token);

    // 检查是否有已有安装任务在进行中
    if (this.currentInstallTask && this.currentInstallTask.active) {
      const err = new Error(`已有 Agent "${this.currentInstallTask.agentId}" 正在安装中，请等待其执行完成`);
      err.statusCode = 409;
      throw err;
    }

    const agent = this.registry.find(a => a.id === agentId);
    if (!agent) {
      const err = new Error(`未找到目标 Agent: "${agentId}"`);
      err.statusCode = 404;
      throw err;
    }

    // 安装命令参数强制由注册表内的 wingetId 构造，完全忽略客户端传入的任何参数
    const packageId = tokenData.wingetId;
    const installArgs = [
      'install',
      '--id',
      packageId,
      '-e',
      '--accept-package-agreements',
      '--accept-source-agreements'
    ];

    const task = {
      active: true,
      agentId: agent.id,
      agentName: agent.name,
      wingetId: packageId,
      commandText: tokenData.commandText,
      status: 'running',
      exitCode: null,
      output: '',
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };

    this.currentInstallTask = task;

    const timeoutMs = options.timeoutMs || 600000; // 默认 10 分钟

    const runPromise = (async () => {
      try {
        const settings = this.settingsStore ? this.settingsStore.load() : {};
        const proxyEnv = buildProxyEnv(settings);
        const res = await this.safeExecFn('winget', installArgs, {
          env: proxyEnv,
          whitelist: ['winget', 'winget.exe'],
          timeout: timeoutMs
        });

        task.exitCode = res.exitCode;
        task.output = (res.stdout || '') + (res.stderr ? '\n' + res.stderr : '');
        task.finishedAt = new Date().toISOString();
        task.active = false;

        if (res.exitCode === 0) {
          task.status = 'succeeded';
          task.error = null;
          // 安装成功后自动重新检测该 Agent
          try {
            await this.detectOne(agentId);
          } catch {}
        } else {
          task.status = 'failed';
          task.error = res.stderr?.trim() || `安装命令退出码非零 (${res.exitCode})`;
        }
      } catch (err) {
        task.active = false;
        task.status = 'failed';
        task.exitCode = -1;
        task.error = err.message || '执行安装异常';
        task.output = err.message || '';
        task.finishedAt = new Date().toISOString();
      }
    })();

    if (options.waitFinish) {
      await runPromise;
    }

    return {
      success: true,
      message: '安装任务已启动',
      task: this.getInstallStatus()
    };
  }

  /**
   * 获取当前安装任务状态
   */
  getInstallStatus() {
    if (!this.currentInstallTask) {
      return {
        active: false,
        status: 'idle',
        agentId: null,
        agentName: null,
        commandText: null,
        exitCode: null,
        output: '',
        error: null,
        startedAt: null,
        finishedAt: null
      };
    }
    return { ...this.currentInstallTask };
  }

  /**
   * 获取指定 Agent 的模型候选建议列表
   */
  async listModels(agentId, options = {}) {
    const agent = this.registry.find(a => a.id === agentId || (agentId === 'agy' && a.id === 'antigravity'));
    if (!agent) {
      const err = new Error(`未找到 ID 为 "${agentId}" 的 Agent`);
      err.statusCode = 404;
      throw err;
    }

    const refresh = options?.refresh === true;
    const settings = this.settingsStore ? this.settingsStore.load() : {};
    const customModel = settings?.agentDefaults?.[agent.id]?.model || '';

    if (agent.id === 'antigravity' || agentId === 'agy') {
      const cached = !refresh ? this.modelsCache.get('antigravity') : null;
      if (cached && (Date.now() - cached.at) < 60_000) {
        const list = cached.models.map(m => ({ ...m }));
        if (customModel && customModel !== 'gemini-3.8-flash-high' && !list.some(m => m.id === customModel)) {
          list.push({ id: customModel, label: customModel, source: 'setting' });
        }
        return list;
      }
    }

    let detected = this.cache.get(agent.id);
    if (!detected || (refresh && detected.status !== 'installed')) {
      detected = await this.detectOne(agent.id);
    }
    const cmd = detected?.path || agent.command;

    // 如果是 antigravity (agy) 且可执行文件可用，调用 agy models 获取最新实时模型列表
    if ((agent.id === 'antigravity' || agentId === 'agy') && cmd && detected?.status !== 'not_installed') {
      try {
        const proxyEnv = buildProxyEnv(settings);
        const res = await this.safeExecFn(cmd, ['models'], {
          env: proxyEnv,
          whitelist: [cmd, 'agy', 'agy.exe', 'agy.cmd', 'agy.bat'],
          timeout: 25000
        });
        if (res.exitCode === 0 && res.stdout) {
          const models = parseAgyModelsOutput(res.stdout);
          if (models.length > 0) {
            this.modelsCache.set('antigravity', { at: Date.now(), models: models.map(m => ({ ...m })) });
            if (customModel && customModel !== 'gemini-3.8-flash-high' && !models.some(m => m.id === customModel)) {
              models.push({ id: customModel, label: customModel, source: 'setting' });
            }
            return models;
          }
        }
      } catch {}
    }

    if (agent.id === 'codex') return readCodexModels();

    if (agent.id === 'codebuddy') {
      const cached = !refresh ? this.modelsCache.get('codebuddy') : null;
      if (cached && (Date.now() - cached.at) < 600_000) {
        return withCustomModel(cached.models, customModel);
      }
      if (detected?.status !== 'not_installed') {
        try {
          // `--help` 会打印当前版本支持的模型清单，比任何硬编码列表都新。
          const res = await this.safeExecFn(cmd, ['--help'], {
            whitelist: [cmd, 'codebuddy', 'codebuddy.cmd', 'cbc'].filter(Boolean),
            timeout: 20000
          });
          const models = parseCodebuddyModelsOutput(`${res.stdout || ''}\n${res.stderr || ''}`);
          if (models.length > 0) {
            this.modelsCache.set('codebuddy', { at: Date.now(), models: models.map(m => ({ ...m })) });
            return withCustomModel(models, customModel);
          }
        } catch {}
      }
      // 解析不到就给稳定别名，至少让用户能选，而不是空白下拉框。
      const fallback = Object.entries(CODEBUDDY_MODEL_ALIASES)
        .map(([id, label]) => ({ id, label: `${label} (${id})`, source: 'fallback' }));
      return withCustomModel(fallback, customModel);
    }

    // 默认内置建议模型列表
    if (agent.id === 'antigravity' || agentId === 'agy') {
      return [
        { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', source: 'fallback' },
        { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)', source: 'fallback' },
        { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', source: 'fallback' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)', source: 'fallback' },
        { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)', source: 'fallback' },
        { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', source: 'fallback' }
      ];
    }
    if (agent.id === 'gemini') {
      return [
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }
      ];
    }
    if (agent.id === 'claude') {
      const models = [];
      try {
        const claudeSettings = path.join(os.homedir(), '.claude', 'settings.json');
        if (fs.existsSync(claudeSettings)) {
          const cfg = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
          if (cfg?.model && typeof cfg.model === 'string' && cfg.model.trim()) {
            models.push({ id: cfg.model.trim(), label: cfg.model.trim() });
          }
        }
      } catch {}
      const defaultClaude = [
        { id: 'claude-3-7-sonnet-20250219', label: 'Claude 3.7 Sonnet' },
        { id: 'claude-3-5-sonnet-20241022', label: 'Claude 3.5 Sonnet' },
        { id: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' },
        { id: 'claude-3-opus-20240229', label: 'Claude 3 Opus' }
      ];
      for (const def of defaultClaude) {
        if (!models.some(m => m.id === def.id)) {
          models.push(def);
        }
      }
      return models;
    }
    return [];
  }
}
