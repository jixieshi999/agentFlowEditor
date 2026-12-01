import fs from 'node:fs';
import path from 'node:path';
import { buildCommand, argsToCommandLineText, getAgentParamMapping } from './agent-params.js';
import { assertSafePathInside } from './template-store.js';

/**
 * 构造任务执行的默认提示词
 */
export function buildTaskPrompt({ taskId, taskDocRel, feedbackDocRel, doneMarker, inputFile, outputDoc, parameterVersion, outputSchema, runId }) {
  const marker = doneMarker || `DONE-${taskId}`;
  const tDoc = taskDocRel ? taskDocRel.replace(/\\/g, '/') : `tasks/${taskId}-task.md`;
  const fDoc = feedbackDocRel ? feedbackDocRel.replace(/\\/g, '/') : `tasks/${taskId}-feedback.md`;
  const handoff = inputFile ? `。先读取输入参数文档 ${inputFile}，其中 inputParameters 按前置任务 ID 分组` : '';
  const envelope = { schema: 1, taskId, ...(runId ? { runId } : {}), ...(parameterVersion ? { version: parameterVersion } : {}), parameters: {} };
  const output = outputDoc ? `。完成后将固定参数写入 ${outputDoc}，使用 ${JSON.stringify(envelope)} 格式${outputSchema ? `，parameters 必须符合 ${JSON.stringify(outputSchema)}` : ''}，再写入本次完成标记` : '';
  return `请根据 ${tDoc} 完成任务，回馈写入 ${fDoc}，全部通过后输出 ${marker}${handoff}${output}`;
}

/**
 * 组装并写入 <taskId>.command.txt 文件（UTF-8 编码，无 BOM）
 * 严格遵从项目约定：严禁记录敏感密钥、口令或 Token
 */
export function writeTaskCommandFile(workDirectory, taskId, options = {}) {
  if (!workDirectory || typeof workDirectory !== 'string') {
    throw new Error('工作目录不能为空');
  }
  if (!taskId || typeof taskId !== 'string') {
    throw new Error('任务 ID 不能为空');
  }

  const resolvedWorkDir = path.resolve(workDirectory);
  const taskSubdir = (options.taskSubdirectory || 'tasks').trim();
  const tasksDir = path.join(resolvedWorkDir, taskSubdir);

  if (!fs.existsSync(tasksDir)) {
    fs.mkdirSync(tasksDir, { recursive: true });
  }

  const commandFilePath = path.join(tasksDir, `${taskId}.command.txt`);
  assertSafePathInside(resolvedWorkDir, commandFilePath);

  // 1. 获取或组装 CLI 命令
  let commandLineText = options.commandLineText || '';
  let executable = options.executable || '';
  let args = Array.isArray(options.args) ? options.args : [];
  let managedPrompt = null;

  if (!commandLineText) {
    const rawAgent = options.agent || (['antigravity', 'agy', 'codex', 'gemini', 'claude'].includes(options.source) ? options.source : null) || options.defaultAgent || 'antigravity';
    const agentId = rawAgent === 'agy' ? 'antigravity' : rawAgent;
    const customPath = options.customPath || null;
    let model = options.model !== undefined && options.model !== null && options.model !== '' ? options.model : undefined;
    let effort = options.effort !== undefined && options.effort !== null && options.effort !== '' ? options.effort : undefined;
    let permission = options.permission !== undefined && options.permission !== null && options.permission !== '' ? options.permission : undefined;

    const mapping = getAgentParamMapping(agentId);
    if (mapping) {
      if (effort && mapping.effort?.[effort]?.mapped === false) {
        effort = undefined;
      }
      if (permission && mapping.permission?.[permission]?.mapped === false) {
        permission = undefined;
      }
      if (model && typeof mapping.model !== 'function' && !mapping.model) {
        model = undefined;
      }
    }
    const prompt = options.prompt || buildTaskPrompt({
      taskId,
      taskDocRel: options.taskDocRel,
      feedbackDocRel: options.feedbackDocRel,
      doneMarker: options.doneMarker
    });
    if (!options.prompt) managedPrompt = prompt;

    try {
      const built = buildCommand(
        { id: agentId, customPath },
        { model, effort, permission },
        prompt
      );
      executable = built.command;
      args = built.args;
      commandLineText = argsToCommandLineText(built.command, built.args);
    } catch (err) {
      // 容错兜底：若暂无法根据映射构建，则生成基础 CLI 占位命令
      commandLineText = `${agentId} "${prompt}"`;
      executable = agentId;
      args = [prompt];
    }
  }

  const parentIds = Array.isArray(options.parentIds)
    ? options.parentIds.map(x => String(x || '').trim()).filter(Boolean)
    : [];
  const autoTrigger = options.autoTrigger !== false;

  const proxyText = options.proxyEnabled
    ? `已启用 (HTTP_PROXY=${options.httpProxy || ''}${options.httpsProxy ? ', HTTPS_PROXY=' + options.httpsProxy : ''})`
    : (options.httpProxy ? `已配置但未启用 (${options.httpProxy})` : '未配置');

  const content = [
    '【命令】',
    commandLineText.trim(),
    '',
    '【前置条件】',
    `- 工作目录: ${resolvedWorkDir}`,
    `- 依赖前置任务: ${parentIds.length > 0 ? parentIds.join(', ') : '无'}`,
    `- 自动触发模式: ${autoTrigger ? '开启（上游依赖任务全部完成时自动执行）' : '未开启（需手动执行）'}`,
    `- 网络代理: ${proxyText}`,
    '',
    '【返回值】',
    options.returnValue || '等待执行完成',
    '',
    ...(managedPrompt ? ['【任务提示词】', JSON.stringify(managedPrompt)] : []),
    ''
  ].join('\n');

  fs.writeFileSync(commandFilePath, content, 'utf8');

  return {
    filePath: commandFilePath,
    commandLineText: commandLineText.trim(),
    executable,
    args,
    autoTrigger
  };
}

const COMMAND_HEADINGS = new Map([
  ['命令', 'command'], ['command', 'command'],
  ['前置条件', 'conditions'], ['prerequisites', 'conditions'],
  ['返回值', 'result'], ['return value', 'result'],
  ['任务提示词', 'prompt'], ['managed prompt', 'prompt'],
  ['执行设置同步', 'sync'], ['execution settings sync', 'sync']
]);

function commandSections(raw) {
  const headings = [...raw.matchAll(/^(?:\uFEFF)?(?:【([^】\r\n]+)】|\[([^\]\r\n]+)\])[\t ]*(?:\r?\n|$)/gm)]
    .map(match => ({ name: COMMAND_HEADINGS.get((match[1] || match[2]).toLowerCase()), index: match.index,
      start: match.index + match[0].length }));
  const sections = new Map();
  for (const [index, header] of headings.entries()) {
    if (!header.name) continue;
    if (sections.has(header.name)) throw new Error('command.txt 含有重复节标题');
    sections.set(header.name, { start: header.start, end: headings[index + 1]?.index ?? raw.length });
  }
  return sections;
}

export function parseTaskCommand(raw, filePath) {
  const sections = commandSections(raw);
  const body = (name) => {
    const range = sections.get(name);
    return range ? raw.slice(range.start, range.end).trim() : '';
  };
  const conditionsText = body('conditions');
  const managedPrompt = sections.has('prompt') ? JSON.parse(body('prompt')) : null;
  if (sections.has('prompt') && (typeof managedPrompt !== 'string' || !managedPrompt.trim())) {
    throw new Error('command.txt 的托管提示词无效');
  }
  return {
    filePath,
    commandLineText: body('command'),
    conditionsText,
    returnValue: body('result'),
    managedPrompt,
    settingsSynced: body('sync') === 'v1',
    hasCommandSection: sections.has('command'),
    autoTrigger: conditionsText.includes('自动触发模式: 开启') || /auto-?trigger\s*:\s*(?:enabled|true|on)/i.test(conditionsText),
    raw
  };
}

// Keep prerequisites, return values, headings and any extra sections verbatim.
export function replaceTaskCommand(raw, commandLineText, { managedPrompt, workDirectory, parentIds, autoTrigger }) {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const sections = commandSections(raw);
  const range = sections.get('command');
  let next;
  if (range) {
    next = raw.slice(0, range.start) + (range.start > 0 && raw[range.start - 1] !== '\n' ? newline : '')
      + commandLineText + newline + newline + raw.slice(range.end);
    const promptRange = commandSections(next).get('prompt');
    if (promptRange) {
      const value = managedPrompt ? JSON.stringify(managedPrompt) + newline + newline : '';
      if (!managedPrompt) throw new Error('托管提示词与预置命令不一致，请核对 command.txt');
      next = next.slice(0, promptRange.start) + value + next.slice(promptRange.end);
    } else if (managedPrompt) {
      next = next.trimEnd() + newline + newline + '【任务提示词】' + newline + JSON.stringify(managedPrompt) + newline;
    }
    if (sections.has('sync')) return next;
  } else {
    if (raw.trim()) throw new Error('command.txt 缺少可安全更新的【命令】节');
    next = [
      '【命令】', commandLineText, '', '【前置条件】',
      `- 工作目录: ${workDirectory}`,
      `- 依赖前置任务: ${parentIds?.length ? parentIds.join(', ') : '无'}`,
      `- 自动触发模式: ${autoTrigger ? '开启（上游依赖任务全部完成时自动执行）' : '未开启（需手动执行）'}`,
      '', '【返回值】', '等待执行完成', '', '【任务提示词】', JSON.stringify(managedPrompt), ''
    ].join(newline);
  }
  return next.trimEnd() + newline + newline + '【执行设置同步】' + newline + 'v1' + newline;
}

export function readTaskCommandAt(filePath) {
  try { return parseTaskCommand(fs.readFileSync(filePath, 'utf8'), filePath); }
  catch { return null; }
}

export function readTaskCommandFile(workDirectory, taskId, taskSubdir = 'tasks') {
  if (!workDirectory || !taskId) return null;
  return readTaskCommandAt(path.join(path.resolve(workDirectory), taskSubdir, `${taskId}.command.txt`));
}
