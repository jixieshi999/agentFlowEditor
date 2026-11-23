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

/**
 * 从 <taskId>.command.txt 中解析提取命令及元信息
 */
export function readTaskCommandFile(workDirectory, taskId, taskSubdir = 'tasks') {
  if (!workDirectory || !taskId) return null;
  const resolvedWorkDir = path.resolve(workDirectory);
  const commandFilePath = path.join(resolvedWorkDir, taskSubdir, `${taskId}.command.txt`);

  if (!fs.existsSync(commandFilePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(commandFilePath, 'utf8');
    const cmdMatch = raw.match(/(?:【命令】|\[Command\])\s*\r?\n([\s\S]*?)(?=\r?\n(?:【|\[)|$)/i);
    const condMatch = raw.match(/(?:【前置条件】|\[Prerequisites\])\s*\r?\n([\s\S]*?)(?=\r?\n(?:【|\[)|$)/i);
    const retMatch = raw.match(/(?:【返回值】|\[Return Value\])\s*\r?\n([\s\S]*?)(?=\r?\n(?:【|\[)|$)/i);
    const promptMatch = raw.match(/(?:【任务提示词】|\[Managed Prompt\])\s*\r?\n([^\r\n]+)/i);

    const commandLineText = cmdMatch ? cmdMatch[1].trim() : '';
    const conditionsText = condMatch ? condMatch[1].trim() : '';
    const returnValue = retMatch ? retMatch[1].trim() : '';

    const autoTrigger = conditionsText.includes('自动触发模式: 开启') || /auto-?trigger\s*:\s*(?:enabled|true|on)/i.test(conditionsText);

    return {
      filePath: commandFilePath,
      commandLineText,
      conditionsText,
      returnValue,
      managedPrompt: promptMatch ? JSON.parse(promptMatch[1]) : null,
      autoTrigger,
      raw
    };
  } catch {
    return null;
  }
}
