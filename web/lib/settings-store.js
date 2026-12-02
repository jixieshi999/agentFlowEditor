import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_AGENT_DEFAULTS = {
  antigravity: {
    model: 'gemini-3.8-flash-high',
    effort: 'high',
    permission: 'ask'
  },
  codex: {
    model: 'gpt-6.1-sol',
    effort: null,
    permission: 'ask'
  },
  gemini: {
    model: 'gemini-2.5-pro',
    effort: null,
    permission: 'ask'
  },
  claude: {
    model: 'claude-3-7-sonnet-20250219',
    effort: null,
    permission: 'ask'
  }
};

export class SettingsStore {
  constructor(customPath = null) {
    this.filePath = customPath || getDefaultSettingsPath();
  }

  load() {
    const defaults = {
      workDirectory: path.resolve(os.homedir(), 'AgentWorkspace'),
      workspaceDirectories: [],
      pollIntervalSeconds: 60,
      defaultMaxWatchHours: 30,
      defaultStaleAfterMinutes: 30,
      notifyCompleted: true,
      notifyBlocked: true,
      notifyStale: true,
      barkEnabled: false,
      barkAddress: '',
      barkDeviceKey: '',
      darkMode: false,
      taskSubdirectory: 'tasks',
      defaultSource: 'custom-agent',
      customSources: 'codex, agy, claude',
      defaultDoneMarkerTemplate: 'DONE-{id}',
      defaultBlockedPrefix: 'BLOCKED:',
      defaultProgressPrefix: 'PROGRESS:',
      defaultAutoStart: false,
      allowLan: false,
      accessPassword: '',
      defaultAgent: 'antigravity',
      agentCustomPaths: {},
      agentDefaults: JSON.parse(JSON.stringify(DEFAULT_AGENT_DEFAULTS)),
      allowAutoApprovalDefault: false,
      autoTriggerOnParentDone: false,
      maxConcurrentTasks: 5,
      taskMaxRetries: 0,
      taskRetryDelaySeconds: 5,
      chatTimeoutSeconds: 600,
      proxyEnabled: false,
      httpProxy: '',
      httpsProxy: '',
      allProxy: '',
      noProxy: 'localhost,127.0.0.1,::1'
    };

    try {
      if (fs.existsSync(this.filePath)) {
        let raw = fs.readFileSync(this.filePath, 'utf8');
        if (raw.charCodeAt(0) === 0xFEFF) {
          raw = raw.slice(1);
        }
        const parsed = JSON.parse(raw);
        const normalized = this.normalize({ ...defaults, ...parsed });
        if (!parsed.accessPassword) {
          try {
            fs.writeFileSync(this.filePath, JSON.stringify(normalized, null, 2), 'utf8');
          } catch {}
        }
        return normalized;
      }
    } catch {
      // Return defaults on read failure
    }

    if (!this._cachedPassword) {
      this._cachedPassword = crypto.randomBytes(16).toString('hex');
    }
    return { ...defaults, accessPassword: this._cachedPassword };
  }

  save(settings) {
    const current = this.load();
    const toMerge = { ...settings };
    if (toMerge.accessPassword === '********' || (typeof toMerge.accessPassword === 'string' && toMerge.accessPassword.includes('****'))) {
      toMerge.accessPassword = current.accessPassword;
    }
    if (!Array.isArray(toMerge.workspaceDirectories) && Array.isArray(current.workspaceDirectories)) {
      toMerge.workspaceDirectories = current.workspaceDirectories;
    }
    const normalized = this.normalize({ ...current, ...toMerge });
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.filePath, JSON.stringify(normalized, null, 2), 'utf8');
    return normalized;
  }

  resetAccessPassword() {
    const newPass = crypto.randomBytes(16).toString('hex');
    this._cachedPassword = newPass;
    this.save({ accessPassword: newPass });
    return newPass;
  }

  normalize(raw) {
    const rawWork = (raw.workDirectory || '').trim();
    if (!rawWork) {
      throw new Error('工作目录必须为绝对路径');
    }
    const workDirectory = stripDocAgent(rawWork);
    if (!path.isAbsolute(workDirectory)) {
      throw new Error('工作目录必须为绝对路径');
    }

    const pollInterval = Number(raw.pollIntervalSeconds);
    if (!Number.isFinite(pollInterval) || pollInterval < 10 || pollInterval > 600) {
      throw new Error('轮询间隔应为 10 到 600 秒');
    }

    const maxWatch = Number(raw.defaultMaxWatchHours);
    if (!Number.isFinite(maxWatch) || maxWatch <= 0) {
      throw new Error('最长监视时长必须大于零');
    }

    const staleAfter = Number(raw.defaultStaleAfterMinutes);
    if (!Number.isFinite(staleAfter) || staleAfter <= 0) {
      throw new Error('停滞阈值必须大于零');
    }

    const doneTemplate = (raw.defaultDoneMarkerTemplate || 'DONE-{id}').trim();
    if (doneTemplate.includes('\n') || doneTemplate.includes('\r')) {
      throw new Error('完成标记模板必须为单行');
    }

    const blockedPrefix = (raw.defaultBlockedPrefix || 'BLOCKED:').trim();
    if (blockedPrefix.includes('\n') || blockedPrefix.includes('\r')) {
      throw new Error('阻塞标记前缀必须为单行');
    }

    const progressPrefix = (raw.defaultProgressPrefix || 'PROGRESS:').trim();
    if (progressPrefix.includes('\n') || progressPrefix.includes('\r')) {
      throw new Error('进度标记前缀必须为单行');
    }

    let barkAddress = (raw.barkAddress || '').trim();
    let barkDeviceKey = (raw.barkDeviceKey || '').trim();
    const barkEnabled = Boolean(raw.barkEnabled);

    if (barkEnabled) {
      if (!barkAddress || !barkDeviceKey) {
        throw new Error('请配置推送地址和设备标识');
      }
    }

    if (barkAddress || barkDeviceKey) {
      if (!barkAddress || !barkDeviceKey || barkDeviceKey.includes('\n') || barkDeviceKey.includes('\r')) {
        throw new Error('推送配置不完整或格式无效');
      }
      let url;
      try {
        url = new URL(barkAddress);
      } catch {
        throw new Error('Bark 推送地址格式无效');
      }
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))) {
        throw new Error('Bark 推送地址必须使用 HTTPS（或本机 HTTP）');
      }
    }

    // Workspace directories list normalization & deduplication
    const resolvedWorkDir = path.resolve(workDirectory);
    let dirs = Array.isArray(raw.workspaceDirectories) ? raw.workspaceDirectories : [];
    const hasWorkDir = dirs.some(d => {
      const p = typeof d === 'string' ? d.trim() : (d?.path || '').trim();
      return p && isSamePath(stripDocAgent(p), resolvedWorkDir);
    });
    if (!hasWorkDir) {
      dirs = [{ path: resolvedWorkDir, alias: null }, ...dirs];
    }
    const uniqueDirs = [];
    const seenDirs = new Set();

    for (const d of dirs) {
      const p = typeof d === 'string' ? d.trim() : (d?.path || '').trim();
      const rawAlias = typeof d === 'object' && d?.alias ? String(d.alias).trim() : null;
      if (p) {
        const resolved = stripDocAgent(p);
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (!seenDirs.has(key)) {
          seenDirs.add(key);
          uniqueDirs.push({ path: resolved, alias: rawAlias || null });
        }
      }
    }

    let accessPassword = typeof raw.accessPassword === 'string' ? raw.accessPassword.trim() : '';
    if (!accessPassword || accessPassword === '********' || accessPassword.includes('****')) {
      if (this._cachedPassword) {
        accessPassword = this._cachedPassword;
      } else {
        accessPassword = crypto.randomBytes(16).toString('hex');
      }
    }
    this._cachedPassword = accessPassword;

    const allowLan = raw.allowLan === undefined ? false : Boolean(raw.allowLan);

    const agentCustomPaths = {};
    if (raw.agentCustomPaths && typeof raw.agentCustomPaths === 'object' && !Array.isArray(raw.agentCustomPaths)) {
      for (const [id, customPath] of Object.entries(raw.agentCustomPaths)) {
        if (typeof customPath === 'string' && customPath.trim()) {
          const trimmed = customPath.trim();
          if (!path.isAbsolute(trimmed)) {
            throw new Error(`Agent "${id}" 的自定义路径 "${trimmed}" 必须为绝对路径`);
          }
          if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isFile()) {
            throw new Error(`Agent "${id}" 的自定义路径 "${trimmed}" 不存在或不是文件`);
          }
          agentCustomPaths[id] = trimmed;
        }
      }
    }

    const allowAutoApprovalDefault = raw.allowAutoApprovalDefault === undefined
      ? false
      : Boolean(raw.allowAutoApprovalDefault);

    const agentDefaults = JSON.parse(JSON.stringify(DEFAULT_AGENT_DEFAULTS));
    if (raw.agentDefaults && typeof raw.agentDefaults === 'object' && !Array.isArray(raw.agentDefaults)) {
      for (const [id, def] of Object.entries(raw.agentDefaults)) {
        if (def && typeof def === 'object' && !Array.isArray(def)) {
          const perm = typeof def.permission === 'string' && def.permission.trim()
            ? def.permission.trim()
            : (def.permission === null ? null : (agentDefaults[id]?.permission ?? 'ask'));
          if (perm === 'auto' && !allowAutoApprovalDefault) {
            throw new Error(`未启用“允许把全部自动批准设为默认”时，Agent "${id}" 的默认权限不得设为 auto`);
          }
          agentDefaults[id] = {
            model: typeof def.model === 'string' && def.model.trim()
              ? def.model.trim()
              : (def.model === null ? null : (agentDefaults[id]?.model ?? null)),
            effort: typeof def.effort === 'string' && def.effort.trim()
              ? def.effort.trim()
              : (def.effort === null ? null : (agentDefaults[id]?.effort ?? null)),
            permission: perm
          };
        }
      }
    }

    const proxyEnabled = raw.proxyEnabled === undefined
      ? Boolean(raw.httpProxy || raw.httpsProxy || raw.allProxy)
      : Boolean(raw.proxyEnabled);

    const httpProxy = normalizeProxyUrl(raw.httpProxy);
    const httpsProxy = normalizeProxyUrl(raw.httpsProxy);
    const allProxy = normalizeProxyUrl(raw.allProxy);
    const rawNoProxy = typeof raw.noProxy === 'string' ? raw.noProxy.trim() : 'localhost,127.0.0.1,::1';
    if (rawNoProxy.includes('\n') || rawNoProxy.includes('\r')) {
      throw new Error('NO_PROXY 必须为单行');
    }

    for (const [key, min, max, fallback] of [['maxConcurrentTasks', 1, 32, 5], ['taskMaxRetries', 0, 10, 0], ['taskRetryDelaySeconds', 0, 3600, 5]]) {
      const value = raw[key] === undefined ? fallback : Number(raw[key]);
      if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} 必须为 ${min} 到 ${max} 的整数`);
      raw[key] = value;
    }
    return {
      workDirectory: resolvedWorkDir,
      workspaceDirectories: uniqueDirs,
      pollIntervalSeconds: Math.round(pollInterval),
      defaultMaxWatchHours: maxWatch,
      defaultStaleAfterMinutes: staleAfter,
      notifyCompleted: Boolean(raw.notifyCompleted),
      notifyBlocked: Boolean(raw.notifyBlocked),
      notifyStale: Boolean(raw.notifyStale),
      barkEnabled,
      barkAddress: barkAddress || null,
      barkDeviceKey: barkDeviceKey || null,
      darkMode: Boolean(raw.darkMode),
      taskSubdirectory: (raw.taskSubdirectory || 'tasks').trim(),
      defaultSource: (raw.defaultSource || 'custom-agent').trim(),
      customSources: (raw.customSources || 'codex, agy, claude').trim(),
      defaultDoneMarkerTemplate: doneTemplate,
      defaultBlockedPrefix: blockedPrefix,
      defaultProgressPrefix: progressPrefix,
      defaultAutoStart: raw.defaultAutoStart === undefined ? false : Boolean(raw.defaultAutoStart),
      defaultAgent: (raw.defaultAgent || 'antigravity').trim().toLowerCase(),
      allowLan,
      accessPassword,
      agentCustomPaths,
      agentDefaults,
      allowAutoApprovalDefault,
      autoTriggerOnParentDone: raw.autoTriggerOnParentDone === undefined ? false : Boolean(raw.autoTriggerOnParentDone),
      maxConcurrentTasks: raw.maxConcurrentTasks,
      taskMaxRetries: raw.taskMaxRetries,
      taskRetryDelaySeconds: raw.taskRetryDelaySeconds,
      chatTimeoutSeconds: raw.chatTimeoutSeconds !== undefined && Number.isFinite(Number(raw.chatTimeoutSeconds))
        ? Math.min(3600, Math.max(30, Math.round(Number(raw.chatTimeoutSeconds))))
        : 600,
      proxyEnabled,
      httpProxy,
      httpsProxy,
      allProxy,
      noProxy: rawNoProxy || 'localhost,127.0.0.1,::1'
    };
  }

  addDirectory(dirPath, alias = null) {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
      throw new Error('目录路径不能为空');
    }
    const resolved = stripDocAgent(dirPath.trim());
    if (!path.isAbsolute(resolved)) {
      throw new Error('目录路径必须为绝对路径');
    }

    const current = this.load();
    const isDuplicate = current.workspaceDirectories.some(d => isSamePath(d.path || d, resolved));
    if (isDuplicate) {
      throw new Error('该工作目录已在列表中，请勿重复添加');
    }

    const cleanAlias = alias && typeof alias === 'string' && alias.trim() ? alias.trim() : null;
    const nextDirs = [...current.workspaceDirectories, { path: resolved, alias: cleanAlias }];
    return this.save({
      ...current,
      workDirectory: resolved,
      workspaceDirectories: nextDirs
    });
  }

  removeDirectory(dirPath) {
    if (!dirPath || typeof dirPath !== 'string') {
      throw new Error('目录路径不能为空');
    }
    const resolved = stripDocAgent(dirPath.trim());
    const current = this.load();

    const nextDirs = current.workspaceDirectories.filter(d => !isSamePath(d.path || d, resolved));
    let nextWorkDir = current.workDirectory;

    if (isSamePath(current.workDirectory, resolved)) {
      const first = nextDirs.length > 0 ? (nextDirs[0].path || nextDirs[0]) : resolved;
      nextWorkDir = first;
    }

    return this.save({
      ...current,
      workDirectory: nextWorkDir,
      workspaceDirectories: nextDirs
    });
  }

  switchDirectory(dirPath, alias = null) {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
      throw new Error('目录路径不能为空');
    }
    const resolved = stripDocAgent(dirPath.trim());
    const current = this.load();

    const existsInList = current.workspaceDirectories.some(d => isSamePath(d.path || d, resolved));
    const cleanAlias = alias && typeof alias === 'string' && alias.trim() ? alias.trim() : null;
    const nextDirs = existsInList
      ? current.workspaceDirectories
      : [...current.workspaceDirectories, { path: resolved, alias: cleanAlias }];

    return this.save({
      ...current,
      workDirectory: resolved,
      workspaceDirectories: nextDirs
    });
  }

  getDirectoriesList(settings = null) {
    const s = settings || this.load();
    let dirs = Array.isArray(s.workspaceDirectories) ? [...s.workspaceDirectories] : [];
    if (s.workDirectory && !dirs.some(d => isSamePath(d.path || d, s.workDirectory))) {
      dirs = [{ path: s.workDirectory, alias: null }, ...dirs];
    }
    return dirs.map(item => {
      const dirPath = typeof item === 'string' ? item : item.path;
      const alias = typeof item === 'object' ? item.alias : null;
      let exists = false;
      try {
        exists = fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
      } catch {}

      return {
        path: dirPath,
        name: alias || path.basename(dirPath) || dirPath,
        alias: alias || null,
        exists,
        isCurrent: isSamePath(dirPath, s.workDirectory)
      };
    });
  }

  setAgentCustomPath(agentId, customPath) {
    if (!agentId || typeof agentId !== 'string' || !agentId.trim()) {
      throw new Error('Agent ID 不能为空');
    }
    const cleanId = agentId.trim();
    const current = this.load();
    const nextCustomPaths = { ...(current.agentCustomPaths || {}) };

    if (!customPath || typeof customPath !== 'string' || !customPath.trim()) {
      delete nextCustomPaths[cleanId];
    } else {
      const trimmed = customPath.trim();
      if (!path.isAbsolute(trimmed)) {
        throw new Error(`Agent "${cleanId}" 的自定义路径必须为绝对路径`);
      }
      if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isFile()) {
        throw new Error(`指定的自定义路径不存在或不是有效文件: "${trimmed}"`);
      }
      nextCustomPaths[cleanId] = trimmed;
    }

    return this.save({
      ...current,
      agentCustomPaths: nextCustomPaths
    });
  }

  getSourceList(settings) {
    const raw = settings.customSources || 'codex, agy, claude';
    const parts = raw.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    const seen = new Set();
    const result = [];
    for (const p of parts) {
      const lower = p.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        result.push(p);
      }
    }
    return result;
  }

  generateAgentPrompt(settings, workDir = null) {
    const rawDir = workDir || settings.workDirectory;
    const dir = stripDocAgent(rawDir);
    const subdir = settings.taskSubdirectory || 'tasks';
    const tasksPath = path.join(dir, subdir);
    const sampleMarker = (settings.defaultDoneMarkerTemplate || 'DONE-{id}').replace('{id}', '任务唯一标识');
    const autoStart = settings.defaultAutoStart === true;

    return `# 任务看板 Agent 统一协作协议

当你在本项目中派发任务、执行任务或接收命令时，请遵守以下标准协议规范，确保任务看板可统一识别。

## 1. 任务派发规范（创建卡片）
在任务目录 \`${tasksPath}\` 下创建 \`<id>.json\`（UTF-8 编码，无 BOM）。开始时间由看板读取卡片文件的创建时间，无需填写 createdAt（填了也不作为开始时间）：
\`\`\`json
{
  "schema": 1,
  "id": "任务唯一标识（如 feat-auth-20261105，仅限安全文件名字符）",
  "title": "简要任务标题",
  "source": "${settings.defaultSource || 'custom-agent'}",
  "agent": "可选，执行此任务的目标 Agent（如 codex / antigravity / gemini / claude；不写则自动使用看板配置的默认 Agent: ${settings.defaultAgent || 'antigravity'}）",
  "taskDoc": "${subdir}/任务单文件名.md",
  "feedbackDoc": "${subdir}/回馈文档文件名.md",
  "outputDoc": "${subdir}/任务唯一标识.output.json",
  "doneMarker": "${sampleMarker}",
  "blockedPrefix": "${settings.defaultBlockedPrefix || 'BLOCKED:'}",
  "progressPrefix": "${settings.defaultProgressPrefix || 'PROGRESS:'}",
  "autoStart": ${autoStart},
  "autoTrigger": false,
  "parentIds": [],
  "dependsOn": [],
  "inputSchema": null,
  "outputSchema": null,
  "parameterVersion": null,
  "inputVersions": {},
  "requireInputParameters": true,
  "maxRetries": ${settings.taskMaxRetries ?? 0},
  "retryDelaySeconds": ${settings.taskRetryDelaySeconds ?? 5},
  "totalStages": 4,
  "staleAfterMinutes": ${settings.defaultStaleAfterMinutes || 30},
  "maxWatchHours": ${settings.defaultMaxWatchHours || 30}
}
\`\`\`
- **执行参数继承说明**：
  - 卡片**无需填写** \`model\`、\`effort\`、\`permission\` 这 3 个字段，生成的执行命令（\`command.txt\`）也**无需书写**这 3 个参数。
  - 任务启动时，系统将直接读取看板与各 Agent 本地配置的默认配置（例如 Codex 会自动读取 \`~/.codex/config.toml\` 中配置的当前模型），避免硬编码导致后续在设置中切换模型时失效。
- **串联与自动触发（A模式）特别说明**：
  - 独立或初始任务：保持 \`"autoTrigger": false, "parentIds": [], "dependsOn": []\`。
  - 下游依赖任务（需在上游完成后自动执行）：必须显式声明 \`"autoTrigger": true\`，并在 \`"parentIds"\` 与 \`"dependsOn"\` 中填入直接前置任务的 ID 数组（如 \`["docs-reorg-20261116"]\`）。
  - 支持一对多和多对一；所有直接前置任务都完成且所需参数有效后，下游才允许执行。两种依赖字段会合并去重，页面连线与执行判断使用同一张依赖图。
  - \`inputSchema\` 校验按前置任务 ID 分组的输入对象，\`outputSchema\` 校验本任务输出的 parameters；留 null 表示不指定 Schema。支持 type、properties、required、additionalProperties、items、enum、const、数值范围和长度限制，不支持的规则会被拒绝。
  - \`parameterVersion\` 声明本任务输出版本；\`inputVersions\` 按前置任务 ID 声明期望版本，例如 \`{"上游任务ID":"v1"}\`。有连入任务时默认要求有效参数文档；缺失、类型错误、必填项缺失或版本不符都会阻止启动。
  - \`maxRetries\`（0–10 次）与 \`retryDelaySeconds\`（0–3600 秒）可覆盖看板默认值；0 次表示失败后不自动重试。不要通过复制任务或重新派发命令自行绕过重试限制。

## 2. 任务执行与状态回馈规范（写入 feedbackDoc）
执行 Agent 在 \`feedbackDoc\` 指定的 Markdown 文档中汇报进展：
- **推进阶段**：在行首写入 \`${settings.defaultProgressPrefix || 'PROGRESS:'} 阶段说明\`（每次推进追加一行）。
- **任务完成**：任务全部完成且验收通过后，在文档末尾独占一行写入完成标记（与 card 中 doneMarker 完全一致）：
  \`${sampleMarker}\`
- **遇到阻塞**：若遇到阻塞无法继续，在文档末尾独占一行写入阻塞原因：
  \`${settings.defaultBlockedPrefix || 'BLOCKED:'} 具体阻塞原因说明\`
- **安全约束**：不得将完成或阻塞标记包裹在 Markdown 代码块（\`\`\`）内部。看板对卡片及文档只读，不修改你的任务文档。
- **读取本次输入**：启动后先读取环境变量 \`AGENT_TASK_INPUT\` 指向的 UTF-8 JSON 文档，使用其中按前置任务 ID 分组的 \`inputParameters\`；\`inputParameterFiles\` 仅用于追溯来源。每次尝试有独立输入快照，不要沿用上次运行的输入。
- **完成参数**：完成后先在 \`outputDoc\` 写入 UTF-8 JSON 对象，格式为 \`{ "schema": 1, "taskId": "本任务ID", "runId": "AGENT_TASK_RUN_ID 的实际值", "version": "配置的 parameterVersion", "completedAt": "ISO 时间", "parameters": { ... } }\`。未配置版本时可省略 version。parameters 须符合 outputSchema；写完参数再追加本次完成标记，然后以退出码 0 正常结束进程。下游收到其中的 parameters，不要输出密钥或口令。
- **完成判定**：看板启动的任务必须同时满足本次进程成功退出和本次反馈中出现完成标记；旧标记或失败进程写出的完成标记不能放行下游。看板只读取卡片和反馈，运行记录与输入快照存入 .state，不会自动追加反馈进度。

## 3. 执行命令记录规范（预先生成与记录 command.txt）
在派发/生成任务卡片时，派发 Agent（如 Claude）**必须同时在卡片同目录下预先创建 \`<任务id>.command.txt\`**（即 \`${tasksPath}/<任务唯一标识>.command.txt\`，UTF-8 编码，无 BOM），提前写入执行此任务所使用的完整命令行与前置条件（返回值写“待执行结束后补充”）。这样任务看板在人工启动或上游依赖自动完成后，可直接读取并执行该命令！
- **【命令】必须为纯 CLI 单行命令行**：
  \`【命令】\` 块下方**必须且仅能写一行完整 CLI 命令行**（以可执行文件直接开头，如 \`codex exec ... "提示词..."\` 或 \`agy ... "提示词..."\`）。执行器直接传递参数，不通过 shell 执行；不要使用管道、重定向、命令串联或 shell 环境变量展开。
  ⚠️ **严禁**在此块内写入“工具：”、“参数：”、“提示词：”等分段中文标签或键值对，否则看板底层子进程执行器将无法解析命令并报错！
- **【前置条件】规范**：
  必须包含工作目录、依赖前置任务及自动触发模式（若为下游串联自动触发任务，务必写入 \`- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）\`）。
- **【返回值】占位**：
  派发生成时统一填“待执行结束后补充”；后续执行 Agent 在任务结束后再补写最终退出码与结果摘要。
- **安全提醒**：严禁将密钥、口令、Token 等敏感信息写入 \`command.txt\`。
- **自定义命令的参数约定**：命令提示词必须要求执行 Agent 读取 AGENT_TASK_INPUT 指向的文档，并在输出中写入 AGENT_TASK_RUN_ID 的实际值；由 Agent 或脚本读取环境变量，不要把 shell 展开表达式写进命令。没有 command.txt 时，看板会根据任务与默认 Agent 设置生成执行命令。

## 4. 启动与串联（全自动 A 模式串联规范）
- 新建卡片使用当前 \`autoStart\` 默认值 ${autoStart}；false 时等待用户点击“启动”，支持多选后一键启动。autoStart 控制反馈监控是否需要手动放行，本身不会立即创建执行进程。
- **A 模式（全自动串联执行流程）**：
  1. 初始任务启动后由执行 Agent 执行，并在回馈中持续追加 \`${settings.defaultProgressPrefix || 'PROGRESS:'}\`；
  2. 初始任务先写有效输出参数，再追加 \`${sampleMarker}\` 并正常退出；看板确认本次执行完成后将其标记为 \`Completed\`；
  3. 下游配置了 \`"autoTrigger": true\`（或开启看板的上游完成自动触发设置），且所有上游完成、参数校验通过后进入执行队列，按最大并发数调度；手动批量启动的依赖任务也会等待上述条件；
  4. 看板为每次尝试生成输入快照并启动子进程。停止任务会取消排队或终止进程；失败时按配置限次重试。服务重启后恢复排队任务，执行中断的任务保留记录并等待用户手动恢复，Agent 不应自行重复启动。

推荐内容格式示例：

示例 1（调用 Codex 命令）：
\`\`\`text
【命令】
codex exec -s workspace-write --skip-git-repo-check "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 ${subdir}/任务单文件名.md。回馈写入 ${subdir}/回馈文档文件名.md，每阶段追加 ${settings.defaultProgressPrefix || 'PROGRESS:'}。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 ${sampleMarker} 并以退出码 0 结束；阻塞时写 ${settings.defaultBlockedPrefix || 'BLOCKED:'} 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 上游任务ID（无前置任务则写“无”）
- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）
- 环境依赖: Node.js、Git、Codex CLI
- 备注说明: 必须写成上述单行 CLI 格式（不写 model/effort/permission 参数，直接读取默认配置；对应 MCP 工具 mcp__claude-device__lcl-codex-cli-ask-codex）

【返回值】
待执行结束后补充
\`\`\`

示例 2（调用 Agy 命令）：
\`\`\`text
【命令】
agy --print "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 ${subdir}/任务单文件名.md。回馈写入 ${subdir}/回馈文档文件名.md，每阶段追加 ${settings.defaultProgressPrefix || 'PROGRESS:'}。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 ${sampleMarker} 并以退出码 0 结束；阻塞时写 ${settings.defaultBlockedPrefix || 'BLOCKED:'} 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 无
- 自动触发模式: 未开启（需手动执行）
- 环境依赖: Node.js、Git、Agy 运行环境可用并已登录
- 备注说明: 必须写成上述单行 CLI 格式（不写 --effort 或 --model，直接读取默认配置；对应 MCP 工具 mcp__claude-device__lcl-agy-agy_run）

【返回值】
待执行结束后补充
\`\`\`
看板的“执行命令”标签页将读取并展示该文件中的内容；若未写入，看板将提示该任务尚未写入执行命令。
`;
  }

  generateProtocolJson(settings, workDir = null) {
    const rawDir = workDir || settings.workDirectory;
    const dir = stripDocAgent(rawDir);
    const subdir = settings.taskSubdirectory || 'tasks';
    const taskDirPath = path.join(dir, subdir);
    const protocol = {
      protocolVersion: 1,
      taskDirectory: taskDirPath,
      commandFilePattern: `${taskDirPath.replace(/\\/g, '/')}/{id}.command.txt`,
      commandSpec: {
        pattern: `${taskDirPath.replace(/\\/g, '/')}/{id}.command.txt`,
        description: '执行命令记录文件（UTF-8，无 BOM），记录执行命令、前置条件与返回值，严禁记录敏感密钥',
        sections: {
          command: '调用自身时使用的完整命令文本（如 Codex 或 Agy 调用命令与完整参数）',
          preconditions: '执行该命令前必须满足的条件（工作目录、环境变量、依赖或权限等；无则写“无”）',
          returnValue: '命令执行结束后的退出码及输出摘要（启动时写“待执行结束后补充”，结束后补写）'
        }
      },
      defaultSource: settings.defaultSource || 'custom-agent',
      supportedSources: this.getSourceList(settings),
      doneMarkerTemplate: settings.defaultDoneMarkerTemplate || 'DONE-{id}',
      blockedPrefix: settings.defaultBlockedPrefix || 'BLOCKED:',
      progressPrefix: settings.defaultProgressPrefix || 'PROGRESS:',
      defaultAutoStart: settings.defaultAutoStart === true,
      chainSpec: {
        storage: '.state/chains.json',
        rule: '所有连入前置任务完成且所需参数有效后才可启动，支持一对多和多对一；页面连线与执行判断使用同一依赖图，任务卡片保持只读'
      },
      parameterSpec: {
        outputDoc: '<id>.output.json',
        format: '{ schema: 1, taskId, runId, version, completedAt, parameters: { ... } }',
        input: '从 AGENT_TASK_INPUT 指向的本次输入快照读取，按前置任务 ID 聚合到 inputParameters',
        inputEnvironmentVariable: 'AGENT_TASK_INPUT',
        runEnvironmentVariable: 'AGENT_TASK_RUN_ID',
        inputSnapshotPattern: '.state/runs/<runId>.attempt-<attempt>.input.json',
        inputSchema: '校验按前置任务 ID 分组的 inputParameters，null 表示不指定',
        outputSchema: '校验本任务 parameters，null 表示不指定',
        parameterVersion: '配置后输出文档的 version 必须与此值一致；未配置可省略 version',
        inputVersions: '前置任务 ID 到期望 version 的对象',
        requireInputParameters: true,
        supportedSchemaKeywords: ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
          'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'description', 'title', '$schema'],
        validationFailure: '缺失必需参数、Schema 校验失败或版本不符时阻止启动下游',
        outputOrder: '先写本次输出参数，再追加完成标记，最后以退出码 0 结束；旧输出不能替代本次输出'
      },
      executionSpec: {
        maxConcurrentTasks: settings.maxConcurrentTasks ?? 5,
        maxRetries: settings.taskMaxRetries ?? 0,
        retryDelaySeconds: settings.taskRetryDelaySeconds ?? 5,
        taskOverrides: ['maxRetries', 'retryDelaySeconds'],
        completion: '本次进程成功退出且本次反馈包含完成标记',
        batchStart: '支持多选启动；依赖未完成或参数无效时等待条件满足',
        cancellation: '取消排队或终止正在执行的进程',
        restartRecovery: '恢复排队任务；执行中断的任务等待用户手动恢复',
        runRecords: '.state/runs/<runId>.run.json',
        feedbackWrites: '进度与终态标记由执行 Agent 追加，看板不会写入反馈文档'
      },
      defaultTimeouts: {
        staleAfterMinutes: settings.defaultStaleAfterMinutes || 30,
        maxWatchHours: settings.defaultMaxWatchHours || 30
      },
      notes: '任务看板使用本规范进行任务派发与状态监控。开始时间由看板直接读取卡片文件的创建时间，无需在卡片中填写 createdAt（填了也不作为开始时间）。执行命令保存在卡片同目录下的 <id>.command.txt（包含命令文本、前置条件与返回值说明，严禁包含密钥）。任务卡片和回馈文档保持只读。'
    };
    return JSON.stringify(protocol, null, 2);
  }
}

export function stripDocAgent(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return dirPath;
  const resolved = path.resolve(dirPath.trim());
  if (path.basename(resolved).toLowerCase() === 'doc-agent') {
    return path.dirname(resolved) || resolved;
  }
  return resolved;
}

function getDefaultSettingsPath() {
  if (process.env.AGENT_TASK_BOARD_SETTINGS) {
    return path.resolve(process.env.AGENT_TASK_BOARD_SETTINGS);
  }

  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'AgentTaskBoard', 'settings.json');
  }

  return path.join(os.homedir(), '.agent-task-board', 'settings.json');
}

export function isSamePath(p1, p2) {
  if (!p1 || !p2) return false;
  const n1 = path.resolve(p1);
  const n2 = path.resolve(p2);
  return process.platform === 'win32'
    ? n1.toLowerCase() === n2.toLowerCase()
    : n1 === n2;
}

/**
 * 校验并规范化代理地址（支持 http://、https://、socks5:// 等协议，或 host:port 简写）
 */
export function normalizeProxyUrl(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('代理地址不能包含换行符');
  }
  let toTest = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(toTest)) {
    toTest = `http://${toTest}`;
  }
  try {
    const u = new URL(toTest);
    if (!u.hostname) {
      throw new Error('代理地址主机名不能为空');
    }
  } catch (err) {
    throw new Error(`代理地址格式无效 (${trimmed}): ${err.message}`);
  }
  return toTest;
}

/**
 * 根据系统设置构建代理环境变量映射
 * 包含 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY 及其小写形式
 */
export function buildProxyEnv(settings = {}) {
  if (!settings || !settings.proxyEnabled) {
    return {};
  }
  const http = (settings.httpProxy || '').trim();
  const https = (settings.httpsProxy || '').trim() || http;
  const all = (settings.allProxy || '').trim();
  const no = (settings.noProxy || '').trim() || 'localhost,127.0.0.1,::1';

  if (!http && !https && !all) {
    return {};
  }

  const env = {};
  if (http) {
    env.HTTP_PROXY = http;
    env.http_proxy = http;
  }
  if (https) {
    env.HTTPS_PROXY = https;
    env.https_proxy = https;
  }
  if (all) {
    env.ALL_PROXY = all;
    env.all_proxy = all;
  }
  if (no) {
    env.NO_PROXY = no;
    env.no_proxy = no;
  }
  return env;
}

/**
 * 将命令行包装为带有代理环境变量前缀的完整命令文本（供终端手动执行参考）
 */
export function formatProxyCommandLine(commandLineText, settings = {}, shellType = 'cmd') {
  if (!commandLineText || typeof commandLineText !== 'string') return '';
  if (!settings || !settings.proxyEnabled) return commandLineText;

  const http = (settings.httpProxy || '').trim();
  const https = (settings.httpsProxy || '').trim() || http;
  const all = (settings.allProxy || '').trim();
  const no = (settings.noProxy || '').trim();

  if (!http && !https && !all) return commandLineText;

  if (shellType === 'powershell' || shellType === 'ps') {
    const parts = [];
    if (http) parts.push(`$env:HTTP_PROXY="${http}"`, `$env:http_proxy="${http}"`);
    if (https) parts.push(`$env:HTTPS_PROXY="${https}"`, `$env:https_proxy="${https}"`);
    if (all) parts.push(`$env:ALL_PROXY="${all}"`, `$env:all_proxy="${all}"`);
    if (no) parts.push(`$env:NO_PROXY="${no}"`, `$env:no_proxy="${no}"`);
    return `${parts.join('; ')}; ${commandLineText}`;
  }

  if (shellType === 'bash' || shellType === 'sh') {
    const parts = [];
    if (http) parts.push(`HTTP_PROXY="${http}"`, `http_proxy="${http}"`);
    if (https) parts.push(`HTTPS_PROXY="${https}"`, `https_proxy="${https}"`);
    if (all) parts.push(`ALL_PROXY="${all}"`, `all_proxy="${all}"`);
    if (no) parts.push(`NO_PROXY="${no}"`, `no_proxy="${no}"`);
    return `${parts.join(' ')} ${commandLineText}`;
  }

  // Windows CMD
  const parts = [];
  if (http) parts.push(`set HTTP_PROXY=${http}`, `set http_proxy=${http}`);
  if (https) parts.push(`set HTTPS_PROXY=${https}`, `set https_proxy=${https}`);
  if (all) parts.push(`set ALL_PROXY=${all}`, `set all_proxy=${all}`);
  if (no) parts.push(`set NO_PROXY=${no}`, `set no_proxy=${no}`);
  return `${parts.join(' && ')} && ${commandLineText}`;
}
