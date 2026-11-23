import path from 'node:path';
import fs from 'node:fs';
import { assertParameterSchema } from './parameter-contract.js';

const RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL']);
const RESERVED_REGEX = /^(COM|LPT)[1-9]$/i;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1F]/;

/**
 * Validates and parses a task card JSON string conforming to Schema 1.
 * Task cards and referenced documents remain read-only.
 *
 * @param {string} json
 * @param {string} cardPath
 * @param {string} workDirectory
 * @param {object} [defaults]
 * @returns {{ card: object|null, error: string|null, warnings: string[] }}
 */
export function parseCard(json, cardPath, workDirectory, defaults = {}) {
  const staleDefault = defaults.staleAfterMinutes ?? 30;
  const maxWatchDefault = defaults.maxWatchHours ?? 30;
  const blockedDefault = defaults.blockedPrefix ?? 'CODEX-BLOCKED';
  const progressDefault = defaults.progressPrefix ?? 'PROGRESS:';

  try {
    const trimmedJson = json.replace(/^\uFEFF/, '').trim();
    if (!trimmedJson) {
      return { card: null, error: '卡片内容为空', warnings: [] };
    }

    const root = JSON.parse(trimmedJson);
    if (typeof root !== 'object' || root === null || Array.isArray(root)) {
      return { card: null, error: '卡片必须是 JSON 对象', warnings: [] };
    }

    if (root.schema !== 1) {
      return { card: null, error: '缺少 schema 或不支持该版本（仅支持 1）', warnings: [] };
    }

    // Validate Required ID
    const id = requireString(root, 'id');
    const stem = id.split('.')[0].toUpperCase();
    if (
      id === '.' ||
      id === '..' ||
      id.endsWith('.') ||
      id.endsWith(' ') ||
      INVALID_FILENAME_CHARS.test(id) ||
      RESERVED_NAMES.has(stem) ||
      RESERVED_REGEX.test(stem)
    ) {
      return { card: null, error: 'id 必须可用作状态文件名', warnings: [] };
    }

    const title = requireString(root, 'title');
    const source = requireString(root, 'source');

    const statFn = defaults.statFn || fs.statSync;
    let fileStat = null;
    if (cardPath) {
      try {
        fileStat = statFn(cardPath);
      } catch {
        fileStat = null;
      }
    }

    let startTime = null;
    let startTimeSource = null;

    if (fileStat && isValidTime(fileStat.birthtime)) {
      startTime = (fileStat.birthtime instanceof Date ? fileStat.birthtime : new Date(fileStat.birthtime)).toISOString();
      startTimeSource = 'birthtime';
    }

    if (!startTime && 'createdAt' in root && root.createdAt !== null && root.createdAt !== undefined) {
      try {
        const parsedCardDate = new Date(root.createdAt);
        if (isValidTime(parsedCardDate)) {
          startTime = parsedCardDate.toISOString();
          startTimeSource = 'card';
        }
      } catch {}
    }

    if (!startTime && fileStat && isValidTime(fileStat.mtime)) {
      startTime = (fileStat.mtime instanceof Date ? fileStat.mtime : new Date(fileStat.mtime)).toISOString();
      startTimeSource = 'mtime';
    }

    if (!startTime) {
      startTime = new Date().toISOString();
      startTimeSource = 'birthtime';
    }

    const feedbackDoc = requireString(root, 'feedbackDoc');
    const doneMarker = requireString(root, 'doneMarker');
    if (doneMarker.includes('\n') || doneMarker.includes('\r')) {
      return { card: null, error: 'doneMarker 必须为单行', warnings: [] };
    }

    const normalizedWork = path.resolve(workDirectory);
    let defaultRepoRoot = normalizedWork;
    if (path.basename(normalizedWork).toLowerCase() === 'doc-agent') {
      defaultRepoRoot = path.dirname(normalizedWork) || normalizedWork;
    }
    const rawRepoRoot = optionalString(root, 'repoRoot');
    const repoRoot = rawRepoRoot
      ? path.resolve(normalizedWork, rawRepoRoot)
      : defaultRepoRoot;

    const taskDoc = optionalString(root, 'taskDoc');
    const outputDoc = optionalString(root, 'outputDoc');
    const totalStages = optionalPositiveInt(root, 'totalStages');
    const staleAfterMinutes = optionalPositiveNumber(root, 'staleAfterMinutes') ?? staleDefault;
    const maxWatchHours = optionalPositiveNumber(root, 'maxWatchHours') ?? maxWatchDefault;
    const blockedPrefix = optionalString(root, 'blockedPrefix') ?? blockedDefault;
    const progressPrefix = optionalString(root, 'progressPrefix') ?? progressDefault;
    // New protocol cards explicitly declare autoStart. Missing fields are exposed
    // as the safe default (false), while the monitor keeps legacy cards running.
    const autoStartConfigured = 'autoStart' in root;
    const autoStart = autoStartConfigured ? optionalBoolean(root, 'autoStart') : false;
    const autoTrigger = optionalBoolean(root, 'autoTrigger') ?? false;
    const dependsOn = optionalStringArray(root, 'dependsOn');
    const parentIds = optionalStringArray(root, 'parentIds');
    for (const key of ['inputSchema', 'outputSchema']) {
      if (root[key] !== undefined && root[key] !== null) {
        try { assertParameterSchema(root[key]); } catch (error) { throw new CardValidationError(error.message); }
      }
    }
    for (const [key, max] of [['maxRetries', 10], ['retryDelaySeconds', 3600]]) {
      if (root[key] !== undefined && (!Number.isInteger(root[key]) || root[key] < 0 || root[key] > max)) throw new CardValidationError(`${key} 必须为 0 到 ${max} 的整数`);
    }
    if (root.inputVersions !== undefined && (!root.inputVersions || typeof root.inputVersions !== 'object' || Array.isArray(root.inputVersions)
      || !Object.values(root.inputVersions).every(v => typeof v === 'string' && v.trim()))) throw new CardValidationError('inputVersions 必须为前置任务 ID 到版本字符串的对象');
    const tags = optionalStringArray(root, 'tags');

    if (
      blockedPrefix.includes('\n') ||
      blockedPrefix.includes('\r') ||
      progressPrefix.includes('\n') ||
      progressPrefix.includes('\r')
    ) {
      return { card: null, error: '标记前缀必须为单行', warnings: [] };
    }

    const warnings = [];
    const cardFileName = path.basename(cardPath, path.extname(cardPath));
    if (cardFileName !== id) {
      warnings.Add ? warnings.push('文件名与 id 不一致，以 id 为准') : warnings.push('文件名与 id 不一致，以 id 为准');
    }

    const standardSources = ['codex', 'agy', 'claude', 'other'];
    const sourceGroup = standardSources.includes(source) ? source : 'other';
    if (!standardSources.includes(source)) {
      warnings.push('未知来源按 other 分组，保留原文');
    }

    let feedbackPath = path.resolve(repoRoot, feedbackDoc);
    let taskPath = taskDoc ? path.resolve(repoRoot, taskDoc) : null;
    let outputPath = outputDoc
      ? path.resolve(repoRoot, outputDoc)
      : path.join(path.dirname(cardPath), `${id}.output.json`);

    // Fallback: If document does not exist relative to repoRoot but exists in card directory
    if (cardPath) {
      const cardDir = path.dirname(cardPath);
      if (!fs.existsSync(feedbackPath)) {
        const altFeedback = path.resolve(cardDir, feedbackDoc);
        if (fs.existsSync(altFeedback)) {
          feedbackPath = altFeedback;
        }
      }
      if (taskPath && !fs.existsSync(taskPath)) {
        const altTask = path.resolve(cardDir, taskDoc);
        if (fs.existsSync(altTask)) {
          taskPath = altTask;
        }
      }
      if (outputDoc && !fs.existsSync(outputPath)) {
        const altOutput = path.resolve(cardDir, outputDoc);
        if (fs.existsSync(altOutput)) outputPath = altOutput;
      }
    }

    if (hasAlternateStream(feedbackPath) || (taskPath && hasAlternateStream(taskPath)) || hasAlternateStream(outputPath)) {
      return { card: null, error: '文档路径不得使用备用数据流', warnings: [] };
    }

    if (isEnvironmentFile(feedbackPath) || (taskPath && isEnvironmentFile(taskPath)) || isEnvironmentFile(outputPath)) {
      return { card: null, error: '不得引用环境机密文件', warnings: [] };
    }

    const card = {
      schema: 1,
      id,
      title,
      source,
      sourceGroup,
      createdAt: startTime,
      startTimeSource,
      repoRoot,
      taskDoc: taskPath,
      feedbackDoc: feedbackPath,
      outputDoc: outputPath,
      outputDocConfigured: Boolean(outputDoc),
      doneMarker,
      blockedPrefix,
      progressPrefix,
      totalStages,
      staleAfterMinutes,
      maxWatchHours,
      autoStart,
      autoStartConfigured,
      autoTrigger,
      dependsOn,
      parentIds: parentIds || [],
      inputSchema: root.inputSchema || null,
      outputSchema: root.outputSchema || null,
      parameterVersion: optionalString(root, 'parameterVersion'),
      inputVersions: root.inputVersions || {},
      requireInputParameters: optionalBoolean(root, 'requireInputParameters') ?? true,
      maxRetries: root.maxRetries,
      retryDelaySeconds: root.retryDelaySeconds,
      tags: Array.isArray(tags) ? tags.map(t => typeof t === 'string' ? t.trim() : '').filter(Boolean).slice(0, 10) : [],
      agent: optionalString(root, 'agent'),
      mode: optionalString(root, 'mode'),
      model: optionalString(root, 'model'),
      effort: optionalString(root, 'effort'),
      permission: optionalString(root, 'permission'),
      conversationId: optionalString(root, 'conversationId'),
      note: optionalString(root, 'note')
    };

    return { card, error: null, warnings };
  } catch (err) {
    return {
      card: null,
      error: err.name === 'CardValidationError' ? err.message : '卡片 JSON 或字段格式无效',
      warnings: []
    };
  }
}

class CardValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CardValidationError';
  }
}

function hasAlternateStream(filePath) {
  // Checks for Windows alternate data streams (e.g. C:\path\file.txt:stream)
  const root = path.parse(filePath).root;
  const rel = filePath.slice(root.length);
  return rel.includes(':');
}

function isEnvironmentFile(filePath) {
  const base = path.basename(filePath).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
}

function requireString(obj, name) {
  const val = optionalString(obj, name);
  if (val === null || val === undefined) {
    throw new CardValidationError(`缺少必填字段 ${name}`);
  }
  return val;
}

function optionalString(obj, name) {
  if (!(name in obj) || obj[name] === null || obj[name] === undefined) {
    return null;
  }
  if (typeof obj[name] !== 'string' || !obj[name].trim()) {
    throw new CardValidationError(`字段 ${name} 必须为非空字符串`);
  }
  return obj[name].trim();
}

function optionalBoolean(obj, name) {
  if (!(name in obj) || obj[name] === null || obj[name] === undefined) return null;
  if (typeof obj[name] !== 'boolean') {
    throw new CardValidationError(`字段 ${name} 必须为布尔值`);
  }
  return obj[name];
}

function optionalStringArray(obj, name) {
  if (!(name in obj) || obj[name] === null || obj[name] === undefined) return [];
  if (!Array.isArray(obj[name])) {
    throw new CardValidationError(`字段 ${name} 必须为字符串数组`);
  }
  const values = [];
  for (const item of obj[name]) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new CardValidationError(`字段 ${name} 必须为字符串数组`);
    }
    const value = item.trim();
    if (!values.includes(value)) values.push(value);
  }
  return values.slice(0, 100);
}

function optionalPositiveInt(obj, name) {
  if (!(name in obj) || obj[name] === null || obj[name] === undefined) {
    return null;
  }
  const val = obj[name];
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    throw new CardValidationError(`字段 ${name} 必须为正整数`);
  }
  return val;
}

function optionalPositiveNumber(obj, name) {
  if (!(name in obj) || obj[name] === null || obj[name] === undefined) {
    return null;
  }
  const val = obj[name];
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    throw new CardValidationError(`字段 ${name} 必须为正数`);
  }
  return val;
}

export function isValidTime(val) {
  if (val === null || val === undefined || val === '') return false;
  const d = val instanceof Date ? val : new Date(val);
  const time = d.getTime();
  if (Number.isNaN(time) || time <= 0) return false;
  try {
    if (d.toISOString().startsWith('1970-01-01')) return false;
  } catch {
    return false;
  }
  return true;
}
