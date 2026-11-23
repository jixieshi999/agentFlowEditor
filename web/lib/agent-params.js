import path from 'node:path';

/**
 * 统一抽象档位定义
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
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
    effort: {
      low: { mapped: false, reason: 'Codex CLI 未提供原生命令行 --effort 参数' },
      medium: { mapped: false, reason: 'Codex CLI 未提供原生命令行 --effort 参数' },
      high: { mapped: false, reason: 'Codex CLI 未提供原生命令行 --effort 参数' },
      xhigh: { mapped: false, reason: 'Codex CLI 未提供原生命令行 --effort 参数' },
      max: { mapped: false, reason: 'Codex CLI 未提供原生命令行 --effort 参数' }
    },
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
  }
};

/**
 * 根据 ID 或别名获取 Agent 映射配置
 */
export function getAgentParamMapping(agentId) {
  if (!agentId || typeof agentId !== 'string') return null;
  const lower = agentId.trim().toLowerCase();
  if (AGENT_PARAM_MAPPINGS[lower]) return AGENT_PARAM_MAPPINGS[lower];

  for (const mapping of Object.values(AGENT_PARAM_MAPPINGS)) {
    if (mapping.aliases && mapping.aliases.includes(lower)) {
      return mapping;
    }
  }
  return null;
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
  // 1. 解析 Agent
  let agentVal = null;
  let agentSource = 'none';

  if (overrides?.agent) {
    agentVal = overrides.agent;
    agentSource = 'override';
  } else if (card?.agent) {
    agentVal = card.agent;
    agentSource = 'card';
  } else if (card?.source && ['antigravity', 'agy', 'codex', 'gemini', 'claude'].includes(card.source)) {
    agentVal = card.source === 'agy' ? 'antigravity' : card.source;
    agentSource = 'card';
  } else if (agentId) {
    agentVal = agentId === 'agy' ? 'antigravity' : agentId;
    agentSource = 'default';
  } else {
    agentVal = defaults?.defaultAgent || 'antigravity';
    agentSource = 'default';
  }

  if (agentVal === 'agy') agentVal = 'antigravity';

  // 2. 查找 Agent 默认配置
  const agentDefs = defaults?.agentDefaults?.[agentVal] || {};

  function resolveField(fieldName) {
    if (overrides && overrides[fieldName] !== undefined && overrides[fieldName] !== null && overrides[fieldName] !== '') {
      return { value: overrides[fieldName], source: 'override' };
    }
    if (card && card[fieldName] !== undefined && card[fieldName] !== null && card[fieldName] !== '') {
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
