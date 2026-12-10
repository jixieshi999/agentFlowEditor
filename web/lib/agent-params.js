import path from 'node:path';
import { supportsCodexModelEffort } from './codex-models.js';

/**
 * 统一抽象档位定义
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const PERMISSION_LEVELS = ['ask', 'accept-edits', 'plan', 'auto'];

/**
 * 预设 Agent 参数映射表
 * 真实参数来源于实际 --help 校验或官方规格；未确认或不支持的档位标记 mapped: false
 */
export const AGENT_PARAM_MAPPINGS = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity (agy)',
    aliases: ['agy'],
    defaultExecutable: 'agy',
    model: (m) => ['--model', m],
    effort: {
      low: { mapped: true, args: ['--effort', 'low'] },
      medium: { mapped: true, args: ['--effort', 'medium'] },
      high: { mapped: true, args: ['--effort', 'high'] },
      xhigh: { mapped: true, args: ['--effort', 'xhigh'] },
      max: { mapped: true, args: ['--effort', 'max'] }
    },
    permission: {
      ask: { mapped: true, args: [], description: '每步操作均向用户确认' },
      'accept-edits': { mapped: true, args: ['--mode', 'accept-edits'], description: '自动批准文件编辑与常规操作' },
      plan: { mapped: true, args: ['--mode', 'plan'], description: '只读规划模式，不修改任何文件' },
      auto: {
        mapped: true,
        args: ['--dangerously-skip-permissions'],
        danger: true,
        description: '全部自动批准（高危），跳过所有安全提示'
      }
    },
    nonInteractive: ['--print']
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    aliases: [],
    defaultExecutable: 'codex',
    subcommand: ['exec'],
    model: (m) => ['-m', m],
    effort: Object.fromEntries(EFFORT_LEVELS.map(level => [level, {
      mapped: true,
      args: ['-c', `model_reasoning_effort=${level}`]
    }])),
    permission: {
      ask: { mapped: true, args: [], description: '标准受控执行' },
      'accept-edits': { mapped: true, args: ['-s', 'workspace-write'], description: '允许在当前工作区安全读写' },
      plan: { mapped: true, args: ['-s', 'read-only'], description: '只读沙箱模式，禁止文件写入' },
      auto: {
        mapped: true,
        args: ['-s', 'workspace-write'],
        danger: true,
        description: '工作区自动写入模式'
      }
    },
    nonInteractive: ['--skip-git-repo-check']
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    aliases: [],
    defaultExecutable: 'gemini',
    model: (m) => ['-m', m],
    effort: {
      low: { mapped: false, reason: 'gemini CLI 暂无原生 effort 强度参数' },
      medium: { mapped: false, reason: 'gemini CLI 暂无原生 effort 强度参数' },
      high: { mapped: false, reason: 'gemini CLI 暂无原生 effort 强度参数' },
      xhigh: { mapped: false, reason: 'gemini CLI 暂无原生 effort 强度参数' },
      max: { mapped: false, reason: 'gemini CLI 暂无原生 effort 强度参数' }
    },
    permission: {
      ask: { mapped: true, args: ['--approval-mode', 'default'], description: '默认询问确认' },
      'accept-edits': { mapped: true, args: ['--approval-mode', 'auto_edit'], description: '自动批准文件编辑' },
      plan: { mapped: true, args: ['--approval-mode', 'plan'], description: '只读规划模式' },
      auto: {
        mapped: true,
        args: ['--approval-mode', 'yolo'],
        danger: true,
        description: '自动执行所有操作（高危 YOLO 模式）'
      }
    },
    nonInteractive: ['--skip-trust', '-p']
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    aliases: [],
    defaultExecutable: 'claude',
    model: { mapped: false, reason: '系统未检测到 claude CLI 二进制或未确认 --help' },
    effort: {
      low: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      medium: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      high: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      xhigh: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      max: { mapped: false, reason: '系统未检测到 claude CLI 二进制' }
    },
    permission: {
      ask: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      'accept-edits': { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      plan: { mapped: false, reason: '系统未检测到 claude CLI 二进制' },
      auto: { mapped: false, reason: '系统未检测到 claude CLI 二进制' }
    },
    nonInteractive: []
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    aliases: [],
    defaultExecutable: null,
    model: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
    effort: {
      low: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      medium: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      high: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      xhigh: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      max: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' }
    },
    permission: {
      ask: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      'accept-edits': { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      plan: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' },
      auto: { mapped: false, reason: 'DeepSeek 暂无统一官方 CLI' }
    },
    nonInteractive: []
  },
  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy',
    aliases: [],
    defaultExecutable: null,
    model: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
    effort: {
      low: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      medium: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      high: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      xhigh: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      max: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' }
    },
    permission: {
      ask: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      'accept-edits': { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      plan: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' },
      auto: { mapped: false, reason: 'WorkBuddy 暂无统一官方 CLI' }
    },
    nonInteractive: []
  },
  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy CLI',
    aliases: ['cbc'],
    defaultExecutable: 'codebuddy',
    subcommand: [],
    model: (m) => ['--model', m],
    effort: {
      low: { mapped: true, args: ['--effort', 'low'] },
      medium: { mapped: true, args: ['--effort', 'medium'] },
      high: { mapped: true, args: ['--effort', 'high'] },
      xhigh: { mapped: true, args: ['--effort', 'xhigh'] },
      max: { mapped: true, args: ['--effort', 'max'] }
    },
    permission: {
      ask: { mapped: true, args: ['--permission-mode', 'default'], description: '默认询问确认' },
      'accept-edits': { mapped: true, args: ['--permission-mode', 'acceptEdits'], description: '自动批准文件编辑与常规操作' },
      plan: { mapped: true, args: ['--permission-mode', 'plan'], description: '只读规划模式，不修改任何文件' },
      auto: {
        mapped: true,
        args: ['--permission-mode', 'bypassPermissions'],
        danger: true,
        description: '全部自动批准（高危），跳过所有安全提示'
      }
    },
    nonInteractive: ['-p', '--port', '0']
  }
};

/**
 * 根据 ID 或别名获取 Agent 映射配置
 */
export function getAgentParamMapping(agentId) {
  if (!agentId || typeof agentId !== 'string') return null;
  const lower = agentId.trim().toLowerCase();
  if (Object.hasOwn(AGENT_PARAM_MAPPINGS, lower)) return AGENT_PARAM_MAPPINGS[lower];

  for (const mapping of Object.values(AGENT_PARAM_MAPPINGS)) {
    if (mapping.aliases && mapping.aliases.includes(lower)) {
      return mapping;
    }
  }
  return null;
}

const KNOWN_AGENT_IDS = new Set(['antigravity', 'agy', 'codex', 'gemini', 'claude', 'deepseek', 'workbuddy', 'codebuddy', 'cbc']);

export function normalizeAgentId(agentId) {
  if (!agentId || typeof agentId !== 'string') return null;
  const lower = agentId.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'agy') return 'antigravity';
  return KNOWN_AGENT_IDS.has(lower) ? lower : agentId.trim();
}

export function agentIdToSource(agentId) {
  const norm = normalizeAgentId(agentId);
  if (!norm) return null;
  if (norm === 'antigravity') return 'agy';
  return norm.toLowerCase();
}

export function isAgentSource(source) {
  return typeof source === 'string' && KNOWN_AGENT_IDS.has(source.trim().toLowerCase());
}

export function getCardAgentId(card) {
  return normalizeAgentId(card?.agent) || (isAgentSource(card?.source) ? normalizeAgentId(card.source) : null);
}

export function isValidCliSessionId(sessionId) {
  return typeof sessionId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(sessionId.trim());
}

/**
 * 为已构建的参数列表追加/改写原生 CLI 会话续跑参数（就地修改并返回 args）。
 */
export function appendSessionResumeArgs(agentId, args, sessionId) {
  const lower = normalizeAgentId(agentId) || String(agentId || '').trim().toLowerCase();
  const cleanSession = String(sessionId || '').trim();
  if (!isValidCliSessionId(cleanSession) || !Array.isArray(args)) return false;

  if (lower === 'antigravity') {
    if (args.includes('--conversation')) return true;
    const printIdx = args.indexOf('--print');
    if (printIdx !== -1) args.splice(printIdx, 0, '--conversation', cleanSession);
    else args.splice(Math.max(0, args.length - 1), 0, '--conversation', cleanSession);
    return true;
  }
  if (lower === 'gemini' || lower === 'claude') {
    if (args.includes('--resume')) return true;
    const anchor = lower === 'gemini' ? args.indexOf('--skip-trust') : args.indexOf('--print');
    const alt = anchor !== -1 ? anchor : args.indexOf('-p');
    if (alt !== -1) args.splice(alt, 0, '--resume', cleanSession);
    else args.splice(Math.max(0, args.length - 1), 0, '--resume', cleanSession);
    return true;
  }
  if (lower === 'codex') {
    const execIdx = args.indexOf('exec');
    if (execIdx !== -1) {
      if (args[execIdx + 1] !== 'resume') {
        args.splice(execIdx + 1, 0, 'resume', cleanSession);
      }
    } else if (args[0] !== 'resume') {
      args.unshift('resume', cleanSession);
    }
    for (const flag of ['-s', '--sandbox']) {
      let idx;
      while ((idx = args.indexOf(flag)) !== -1) {
        const count = (idx + 1 < args.length && !String(args[idx + 1]).startsWith('-')) ? 2 : 1;
        args.splice(idx, count);
      }
    }
    return true;
  }
  return false;
}

export function getAgentCustomPath(settings, agentId) {
  const paths = settings?.agentCustomPaths;
  return paths?.[agentId] || (agentId === 'antigravity' ? paths?.agy : null) || null;
}

export function detectAgentFromCommand(command, customPaths = {}) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const token = command.trim();
  if (/[\\/]/.test(token) && !path.posix.isAbsolute(token) && !path.win32.isAbsolute(token)) return null;
  const identity = (value) => process.platform === 'win32' ? path.win32.normalize(value).toLowerCase() : value;
  for (const [id, configuredPath] of Object.entries(customPaths || {})) {
    if (typeof configuredPath === 'string' && identity(configuredPath) === identity(token)
      && getAgentParamMapping(id)) return normalizeAgentId(id);
  }
  const base = path.win32.basename(token).toLowerCase().replace(/\.(?:cmd|exe|ps1)$/, '');
  for (const mapping of Object.values(AGENT_PARAM_MAPPINGS)) {
    if (mapping.defaultExecutable && [mapping.defaultExecutable, mapping.id, ...mapping.aliases].includes(base)) return mapping.id;
  }
  return null;
}

export function sanitizeSettingsForAgent(agentId, settings = {}) {
  const mapping = getAgentParamMapping(agentId);
  let model = typeof settings.model === 'string' && settings.model.trim() ? settings.model.trim() : null;
  let effort = typeof settings.effort === 'string' && settings.effort.trim() ? settings.effort.trim() : null;
  let permission = typeof settings.permission === 'string' && settings.permission.trim() ? settings.permission.trim() : null;

  if (mapping) {
    if (effort && mapping.effort?.[effort]?.mapped !== true) {
      effort = null;
    }
    if (mapping.id === 'codex' && !supportsCodexModelEffort(model, effort)) {
      effort = null;
    }
    if (permission && mapping.permission?.[permission]?.mapped !== true) {
      permission = null;
    }
    if (model && typeof mapping.model !== 'function') {
      model = null;
    }
  }

  return { model, effort, permission };
}

/**
 * 格式化命令行为可安全复制或预览的文本（针对带空格的参数添加外层引号）
 */
export function argsToCommandLineText(command, args = []) {
  const parts = [command, ...args].map((item) => {
    const s = String(item ?? '');
    if (s.length === 0) return '""';
    if (/[\s"']/.test(s)) {
      return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    }
    return s;
  });
  return parts.join(' ');
}

/**
 * 纯函数：根据 Agent 规范、参数设置与 Prompt 构建执行命令与参数数组
 *
 * @param {string|object} agent Agent 标识或对象 { id, command, customPath }
 * @param {object} settings 执行设置 { model, effort, permission }
 * @param {string} [prompt] 任务提示词
 * @returns {{ command: string, args: string[] }}
 */
export function buildCommand(agent, settings = {}, prompt = null) {
  const agentId = typeof agent === 'object' && agent !== null ? agent.id : agent;
  const mapping = getAgentParamMapping(agentId);

  if (!mapping) {
    throw new Error(`未知或未配置参数映射的 Agent: "${agentId}"`);
  }

  const customPath = typeof agent === 'object' && agent !== null ? (agent.customPath || agent.path) : null;
  const command = customPath || (typeof agent === 'object' && agent !== null && agent.command ? agent.command : mapping.defaultExecutable);

  if (!command) {
    throw new Error(`Agent "${agentId}" 未配置可执行文件路径`);
  }

  const args = [];

  // 1. 追加子命令（如 codex exec）
  if (Array.isArray(mapping.subcommand)) {
    args.push(...mapping.subcommand);
  }

  // 2. 追加模型参数
  if (settings.model) {
    if (typeof mapping.model === 'function') {
      const modelArgs = mapping.model(settings.model);
      if (Array.isArray(modelArgs)) {
        args.push(...modelArgs);
      }
    } else {
      const reason = mapping.model?.reason || '该 Agent 不支持配置模型参数';
      throw new Error(`Agent "${agentId}" 不支持模型设置: ${reason}`);
    }
  }

  // 3. 追加强度参数
  if (settings.effort) {
    const isAgy = ['antigravity', 'agy'].includes(agentId.toLowerCase());
    let effectiveEffort = settings.effort;
    if (isAgy && settings.model) {
      const modelLower = settings.model.toLowerCase();
      if (modelLower.endsWith('-high') && (effectiveEffort === 'max' || effectiveEffort === 'xhigh')) {
        effectiveEffort = 'high';
      } else if (modelLower.endsWith('-medium') && ['max', 'xhigh', 'high'].includes(effectiveEffort)) {
        effectiveEffort = 'medium';
      } else if (modelLower.endsWith('-low') && ['max', 'xhigh', 'high', 'medium'].includes(effectiveEffort)) {
        effectiveEffort = 'low';
      }
    }
    const effortDef = mapping.effort?.[effectiveEffort];
    if (effortDef && effortDef.mapped === true) {
      if (Array.isArray(effortDef.args)) {
        args.push(...effortDef.args);
      }
    } else {
      const reason = effortDef?.reason || '该 Agent 未映射或不支持此强度档位';
      throw new Error(`Agent "${agentId}" 强度档位 "${settings.effort}" 无效: ${reason}`);
    }
  }

  // 4. 追加权限参数
  if (settings.permission) {
    const permDef = mapping.permission?.[settings.permission];
    if (permDef && permDef.mapped === true) {
      if (Array.isArray(permDef.args)) {
        args.push(...permDef.args);
      }
    } else {
      const reason = permDef?.reason || '该 Agent 未映射或不支持此权限档位';
      throw new Error(`Agent "${agentId}" 权限档位 "${settings.permission}" 无效: ${reason}`);
    }
  } else if (agentId === 'codex' && !args.includes('-s')) {
    args.push('-s', 'workspace-write');
  }

  // 5. 追加非交互参数
  if (Array.isArray(mapping.nonInteractive)) {
    args.push(...mapping.nonInteractive);
  }

  // 6. 追加 Prompt
  if (prompt && typeof prompt === 'string' && prompt.trim()) {
    args.push(prompt.trim());
  }

  return { command, executable: command, args };
}

/**
 * 优先级合并：界面单次覆盖 > 卡片配置 > Agent 默认值
 *
 * @param {object} params
 * @param {string} [params.agentId]
 * @param {object} [params.card]
 * @param {object} [params.overrides]
 * @param {object} [params.defaults]
 * @returns {{
 *   agent: { value: string, source: 'override'|'card'|'default'|'none' },
 *   model: { value: string|null, source: 'override'|'card'|'default'|'none' },
 *   effort: { value: string|null, source: 'override'|'card'|'default'|'none' },
 *   permission: { value: string|null, source: 'override'|'card'|'default'|'none' },
 *   effectiveValues: { agent: string, model: string|null, effort: string|null, permission: string|null }
 * }}
 */
export function resolveEffectiveSettings({ agentId = null, card = {}, overrides = {}, defaults = {} } = {}) {
  const overrideAgent = normalizeAgentId(overrides?.agent);
  const cardAgent = getCardAgentId(card);
  const agentVal = overrideAgent || cardAgent || normalizeAgentId(agentId) || normalizeAgentId(defaults?.defaultAgent) || 'antigravity';
  const agentSource = overrideAgent ? 'override' : cardAgent ? 'card' : 'default';
  const agentDefs = defaults?.agentDefaults?.[agentVal] || (agentVal === 'antigravity' ? defaults?.agentDefaults?.agy : null) || {};

  function resolveField(fieldName) {
    if (overrides && overrides[fieldName] !== undefined && overrides[fieldName] !== null && overrides[fieldName] !== '') {
      return { value: overrides[fieldName], source: 'override' };
    }
    if (card && (!overrideAgent || !cardAgent || overrideAgent === cardAgent) && card[fieldName] !== undefined && card[fieldName] !== null && card[fieldName] !== '') {
      return { value: card[fieldName], source: 'card' };
    }
    if (agentDefs && agentDefs[fieldName] !== undefined && agentDefs[fieldName] !== null && agentDefs[fieldName] !== '') {
      return { value: agentDefs[fieldName], source: 'default' };
    }
    return { value: null, source: 'none' };
  }

  const modelRes = resolveField('model');
  const effortRes = resolveField('effort');
  const permissionRes = resolveField('permission');

  return {
    agent: { value: agentVal, source: agentSource },
    model: modelRes,
    effort: effortRes,
    permission: permissionRes,
    effectiveValues: {
      agent: agentVal,
      model: modelRes.value,
      effort: effortRes.value,
      permission: permissionRes.value
    }
  };
}
