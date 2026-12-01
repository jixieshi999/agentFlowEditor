import fs from 'node:fs';
import path from 'node:path';
import { parseCard } from './card-parser.js';
import { buildTaskPrompt, parseTaskCommand, replaceTaskCommand } from './command-writer.js';
import { tokenizeCommandLine, readPresetPrompt } from './task-command-line.js';
import { writeFileAtomic } from './state-files.js';
import {
  agentIdToSource, argsToCommandLineText, buildCommand, detectAgentFromCommand, EFFORT_LEVELS,
  getAgentCustomPath, getAgentParamMapping, getCardAgentId, isAgentSource, normalizeAgentId,
  PERMISSION_LEVELS, resolveEffectiveSettings, sanitizeSettingsForAgent
} from './agent-params.js';

const PARAMS = ['model', 'effort', 'permission'];
const LABELS = { card: '任务卡片', command: '预置命令', settings: '执行设置覆盖' };

export class ExecSyncError extends Error {
  constructor(message, status = 400, sync) {
    super(message);
    this.status = status;
    this.sync = sync;
  }
}

export function taskCommandPath(cardPath, id) {
  return path.join(path.dirname(cardPath), `${id}.command.txt`);
}

export function assertExecWritePath(workDirectory, filePath, { stateFile = false } = {}) {
  const root = path.resolve(workDirectory);
  const realRoot = fs.realpathSync.native(root);
  const target = path.resolve(filePath);
  const relative = path.relative(root, target);
  const forbidden = p => p.split(/[\\/]/).some(part => part.toLowerCase() === 'aiclass-online');
  if (!stateFile && (forbidden(target) || forbidden(realRoot))) {
    throw new ExecSyncError('aiclass-online 工作目录的任务卡片和预置命令为只读，未保存执行设置', 403);
  }
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new ExecSyncError('目标文件不在选中的工作目录内', 403);
  }

  // An alias for the selected root is allowed. Below it, reject links/junctions and non-files.
  const segments = relative.split(path.sep);
  let current = realRoot;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    const isFile = index === segments.length - 1;
    if (!stat && (isFile || (stateFile && index === 0 && segment === '.state'))) return null;
    if (!stat || stat.isSymbolicLink() || (isFile ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) {
      throw new ExecSyncError('目标路径包含链接或不是普通文件/目录，未保存执行设置', 403);
    }
    if (isFile) return stat;
  }
  return null;
}

function readTarget(workDirectory, filePath, key) {
  const stat = assertExecWritePath(workDirectory, filePath, { stateFile: key === 'settings' });
  return { key, filePath, mode: stat?.mode, before: stat ? fs.readFileSync(filePath) : null };
}

function effectiveFor(rawCard, previous, settings, request) {
  if (request.agent != null && typeof request.agent !== 'string') throw new Error('Agent 必须为字符串');
  const existingAgent = resolveEffectiveSettings({ card: rawCard, overrides: previous, defaults: settings }).agent.value;
  const agent = normalizeAgentId(request.agent) || existingAgent;
  if (!getAgentParamMapping(agent)) throw new Error('所选 Agent 不支持同步执行设置');
  const cardAgent = getCardAgentId(rawCard);
  const beforeAgent = normalizeAgentId(previous?.agent) || cardAgent || existingAgent;
  const selected = {};
  for (const field of PARAMS) {
    const input = request[field];
    if (input != null && typeof input !== 'string') throw new Error(`${field} 必须为字符串或 null`);
    // Omitted values keep the explicit settings for this agent. Blank/null removes the field
    // from both copies, so resolution goes to this agent's defaults after saving or resetting.
    const retained = (beforeAgent === agent ? previous?.[field] : null)
      ?? (!cardAgent || cardAgent === agent ? rawCard[field] : null);
    selected[field] = Object.hasOwn(request, field) ? input : retained;
  }
  for (const [key, allowed] of [['effort', EFFORT_LEVELS], ['permission', PERMISSION_LEVELS]]) {
    if (typeof selected[key] !== 'string' || !selected[key].trim()) continue;
    selected[key] = selected[key].trim().toLowerCase();
    if (!allowed.includes(selected[key])) throw new Error(`不支持的 ${key} 设置`);
  }
  return { agent, ...sanitizeSettingsForAgent(agent, selected) };
}

function runHandoff(card) {
  const input = '先读取环境变量 AGENT_TASK_INPUT 指向的 UTF-8 输入文档。';
  if (!card.outputDoc) return input;
  const envelope = { schema: 1, taskId: card.id, ...(card.parameterVersion ? { version: card.parameterVersion } : {}), parameters: {} };
  return `${input}完成后按 ${JSON.stringify(envelope)} 写入 ${card.outputDoc}，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，completedAt 使用实际 ISO 时间。${card.outputSchema ? `parameters 须符合 ${JSON.stringify(card.outputSchema)}。` : ''}最后独占一行写完成标记。`;
}

export function buildPresetCommand(agent, effective, prompt, settings) {
  // Build without the prompt first, so a custom prompt stays byte-for-byte unchanged.
  const built = buildCommand({ id: agent, customPath: getAgentCustomPath(settings, agent) }, effective);
  if (agent === 'codex' && prompt.startsWith('-')) built.args.push('--');
  built.args.push(prompt);
  const tokens = [built.command, ...built.args];
  if (!built.command.trim() || tokens.some(token => token.includes('\0') || token.length > 131072)
    || readPresetPrompt(agent, built.args) !== prompt) {
    throw new Error('生成的命令或任务提示词无法安全执行');
  }
  return { ...built, prompt, commandLineText: argsToCommandLineText(built.command, built.args) };
}

export function getPresetPrompt(stored, settings) {
  const [command, ...args] = tokenizeCommandLine(stored.commandLineText);
  const agent = detectAgentFromCommand(command, settings.agentCustomPaths);
  if (!agent) throw new Error('未识别到已知 Agent，无法安全改写自定义预置命令');
  return readPresetPrompt(agent, args);
}

function prepareCommand(raw, filePath, card, values, settings, prerequisites) {
  let stored;
  try { stored = parseTaskCommand(raw, filePath); }
  catch { throw new Error('command.txt 节或托管提示词解析失败'); }
  if (raw.trim() && !stored.hasCommandSection) throw new Error('command.txt 缺少可安全更新的【命令】节');
  let prompt;
  let managedPrompt = stored.managedPrompt;
  if (stored.commandLineText) {
    prompt = getPresetPrompt(stored, settings);
    if (managedPrompt && managedPrompt !== prompt) throw new Error('托管提示词与预置命令不一致，请核对 command.txt');
    if (managedPrompt && !stored.settingsSynced) prompt = managedPrompt = `${prompt}\n${runHandoff(card)}`;
  } else {
    const original = managedPrompt || buildTaskPrompt({
      taskId: card.id, taskDocRel: card.taskDoc, feedbackDocRel: card.feedbackDoc, doneMarker: card.doneMarker
    });
    prompt = managedPrompt = `${original}\n${runHandoff(card)}`;
  }
  const command = buildPresetCommand(values.agent, values, prompt, settings);
  const rawNext = stored.settingsSynced && stored.commandLineText === command.commandLineText
    ? raw
    : replaceTaskCommand(raw, command.commandLineText, { ...prerequisites, managedPrompt });
  const parsed = parseTaskCommand(rawNext, filePath);
  if (!parsed.settingsSynced || parsed.commandLineText !== command.commandLineText
    || getPresetPrompt(parsed, settings) !== prompt) {
    throw new Error('生成的预置命令校验失败');
  }
  return rawNext;
}

function writeChanges(workDirectory, changes) {
  const sync = Object.fromEntries(changes.map(({ key, before, after }) => [key, before?.equals(after) ? 'unchanged' : 'not-written']));
  const applied = [];
  let pending;
  try {
    for (const change of changes) {
      if (sync[change.key] === 'unchanged') continue;
      pending = change;
      const current = readTarget(workDirectory, change.filePath, change.key).before;
      if (current === null ? change.before !== null : !change.before?.equals(current)) {
        throw new Error('文件已在其他进程中被更改，请刷新后重试');
      }
      if (!current && change.key === 'settings') fs.mkdirSync(path.dirname(change.filePath), { recursive: true });
      writeFileAtomic(change.filePath, change.after, change.mode);
      sync[change.key] = 'updated';
      applied.push(change);
    }
  } catch (err) {
    sync[pending.key] = 'failed';
    for (const change of applied.reverse()) {
      try {
        const current = readTarget(workDirectory, change.filePath, change.key).before;
        if (!current?.equals(change.after)) throw new Error('文件已在其他进程中被更改');
        if (change.before) writeFileAtomic(change.filePath, change.before, change.mode);
        else fs.unlinkSync(change.filePath);
        sync[change.key] = 'rolled-back';
      } catch { sync[change.key] = 'rollback-failed'; }
    }
    const failed = Object.keys(sync).filter(key => sync[key] === 'rollback-failed').map(key => LABELS[key]);
    const outcome = failed.length ? `回滚失败（${failed.join('、')}），部分文件可能已更新` : '本次写入已撤销';
    throw new ExecSyncError(`${LABELS[pending.key]}写入失败（${err.code || err.message}），${outcome}`, 500, sync);
  }
  return sync;
}

export function saveTaskExecutionSettings({ task, settings, request, store }) {
  const workDirectory = settings.workDirectory;
  const cardFile = readTarget(workDirectory, task.cardPath, 'card');
  if (!cardFile.before) throw new ExecSyncError('任务卡片文件不存在，请刷新任务列表', 409);
  const commandFile = readTarget(workDirectory, taskCommandPath(task.cardPath, task.id), 'command');
  const stateFile = readTarget(workDirectory, store.getPath(workDirectory), 'settings');
  const cardBefore = cardFile.before.toString('utf8');
  let rawCard;
  try { rawCard = JSON.parse(cardBefore.replace(/^\uFEFF/, '')); }
  catch { throw new Error('任务卡片 JSON 解析失败'); }
  if (parseCard(cardBefore, task.cardPath, workDirectory).card?.id !== task.id) {
    throw new ExecSyncError('任务卡片无效或 ID 已变化，请刷新任务列表', 409);
  }
  const overrides = store.parse(stateFile.before);
  const previous = Object.hasOwn(overrides, task.id) ? overrides[task.id] : null;
  const explicit = effectiveFor(rawCard, previous, settings, request);
  const updated = { ...rawCard, agent: explicit.agent };
  // Non-agent sources are business labels and stay as authored.
  if (isAgentSource(rawCard.source)) updated.source = agentIdToSource(explicit.agent);
  for (const field of PARAMS) {
    if (explicit[field] === null) delete updated[field];
    else updated[field] = explicit[field];
  }
  const cardAfter = JSON.stringify(rawCard) === JSON.stringify(updated) ? cardBefore : JSON.stringify(updated, null, 2) + '\n';
  if (!parseCard(cardAfter, task.cardPath, workDirectory).card) throw new Error('更新后的任务卡片校验失败');
  const resolved = resolveEffectiveSettings({ card: updated, defaults: settings });
  const values = { agent: explicit.agent, ...sanitizeSettingsForAgent(explicit.agent, resolved.effectiveValues) };
  if (values.permission === 'auto' && request.riskConfirmed !== true) {
    throw new Error('选择全部自动批准 (auto) 属于高危操作，必须确认已了解安全风险');
  }
  const prepared = store.prepareSave(stateFile.before, task.id, {
    ...explicit, mode: request.mode ?? previous?.mode, riskConfirmed: request.riskConfirmed
  });
  const commandText = prepareCommand(commandFile.before?.toString('utf8') ?? '', commandFile.filePath,
    updated, values, settings, { workDirectory, parentIds: task.parentIds, autoTrigger: updated.autoTrigger === true });
  const sync = writeChanges(workDirectory, [
    { ...cardFile, after: Buffer.from(cardAfter) },
    { ...commandFile, after: Buffer.from(commandText) },
    { ...stateFile, after: prepared.bytes }
  ]);
  return { cardBefore, cardAfter, commandText, sync, saved: prepared.value };
}

// The separate command action writes the preset for the already effective settings.
export function syncTaskCommand(task, settings, effectiveValues) {
  const workDirectory = settings.workDirectory;
  const card = readTarget(workDirectory, task.cardPath, 'card');
  const parsed = card.before && JSON.parse(card.before.toString('utf8').replace(/^\uFEFF/, ''));
  if (parsed?.id !== task.id) throw new ExecSyncError('任务卡片已变化，请刷新任务列表', 409);
  const command = readTarget(workDirectory, taskCommandPath(task.cardPath, task.id), 'command');
  const commandText = prepareCommand(command.before?.toString('utf8') ?? '', command.filePath,
    parsed, effectiveValues, settings, { workDirectory, parentIds: task.parentIds, autoTrigger: parsed.autoTrigger === true });
  const sync = writeChanges(workDirectory, [{ ...command, after: Buffer.from(commandText) }]);
  return { sync, commandText };
}
