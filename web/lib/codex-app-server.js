import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  buildSafeEnv,
  isCommandWhitelisted,
  killProcessTree,
  resolveWindowsCommand
} from './safe-exec.js';
import { TraceCollector } from './chat-stream-parser.js';

function mapPermissionToAppServer(permission) {
  switch (permission) {
    case 'plan':
      return { approvalPolicy: 'never', sandbox: 'read-only' };
    case 'accept-edits':
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
    case 'auto':
      return { approvalPolicy: 'never', sandbox: 'workspace-write' };
    case 'ask':
    default:
      return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
  }
}

function summarizeApprovalOptions() {
  return [
    { id: 'accept', label: '允许本次', style: 'primary' },
    { id: 'acceptForSession', label: '本会话始终允许', style: 'secondary' },
    { id: 'decline', label: '拒绝并让 AI 调整', style: 'secondary' },
    { id: 'cancel', label: '中止本轮', style: 'danger' }
  ];
}

function buildServerConfirmPayload(method, params = {}) {
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const cmd = Array.isArray(params.command) ? params.command.join(' ') : (params.command || '');
    return {
      kind: 'command',
      agent: 'codex',
      title: 'Codex 请求执行命令授权',
      command: String(cmd),
      cwd: params.cwd || '',
      detail: params.reason || 'Codex 希望运行以上命令，是否允许？',
      options: summarizeApprovalOptions()
    };
  }
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    const files = params.fileChanges && typeof params.fileChanges === 'object'
      ? Object.keys(params.fileChanges)
      : [];
    const details = [params.reason, params.grantRoot ? `申请根目录写入权限: ${params.grantRoot}` : '']
      .filter(Boolean)
      .join('\n');
    return {
      kind: 'fileChange',
      agent: 'codex',
      title: 'Codex 请求文件修改授权',
      files,
      detail: details || 'Codex 希望修改或写入文件，是否允许？',
      options: summarizeApprovalOptions()
    };
  }
  if (method === 'item/permissions/requestApproval') {
    return {
      kind: 'permissions',
      agent: 'codex',
      title: 'Codex 请求额外权限',
      cwd: params.cwd || '',
      detail: [params.reason, JSON.stringify(params.permissions || {}, null, 2)].filter(Boolean).join('\n'),
      options: [
        { id: 'accept', label: '仅本轮授予', style: 'primary' },
        { id: 'acceptForSession', label: '本会话授予', style: 'secondary' },
        { id: 'decline', label: '拒绝', style: 'danger' }
      ]
    };
  }
  if (method === 'item/tool/requestUserInput') {
    return {
      kind: 'userInput',
      agent: 'codex',
      title: 'Codex 需要你的确认或输入',
      detail: '请确认以下问题：',
      questions: Array.isArray(params.questions) ? params.questions : []
    };
  }
  return null;
}

function formatServerConfirmResult(method, params = {}, userResp = {}) {
  const decision = ['accept', 'acceptForSession', 'decline', 'cancel'].includes(userResp?.decision)
    ? userResp.decision
    : 'decline';
  if (method === 'item/permissions/requestApproval') {
    if (decision === 'accept' || decision === 'acceptForSession') {
      return {
        permissions: params.permissions || {},
        scope: decision === 'acceptForSession' ? 'session' : 'turn'
      };
    }
    return { permissions: {} };
  }
  if (method === 'item/tool/requestUserInput') {
    return { answers: userResp?.answers && typeof userResp.answers === 'object' ? userResp.answers : {} };
  }
  return { decision };
}

/**
 * 通过 `codex app-server --listen stdio://` 双向 JSON-RPC 执行交互式流式对话：
 * - 实时输出思考摘要、工具执行和逐字文本增量
 * - 当 Codex 请求命令/文件/权限或用户输入确认时，通过 onConfirm 等待界面授权并回写 stdin
 */
export async function runCodexAppServer({
  command,
  whitelist = [],
  cwd,
  env = {},
  model = null,
  effort = null,
  permission = null,
  prompt,
  sessionId = null,
  timeoutMs = 300000,
  signal = null,
  onChunk = null,
  onConfirm = null
}) {
  if (!isCommandWhitelisted(command, whitelist)) {
    throw new Error(`命令未在白名单中被允许: ${command}`);
  }
  if (signal?.aborted) {
    throw new Error('本次对话已停止');
  }

  const safeEnv = buildSafeEnv(env);
  const resolved = resolveWindowsCommand(command, ['app-server', '--listen', 'stdio://'], safeEnv);
  const { approvalPolicy, sandbox } = mapPermissionToAppServer(permission);

  return new Promise((resolve, reject) => {
    const spawnOpts = {
      cwd: cwd || process.cwd(),
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false
    };
    if (process.platform !== 'win32') spawnOpts.detached = true;

    const child = spawn(resolved.executable, resolved.finalArgs, spawnOpts);

    let nextRequestId = 1;
    let initReqId = null;
    let threadReqId = null;
    let turnReqId = null;
    let activeThreadId = sessionId || null;
    let settled = false;
    let pausedForConfirm = false;
    let staleSession = false;
    const startedAt = Date.now();
    const trace = new TraceCollector('codex');
    let lastError = null;
    let deltas = '';
    const completedMessages = [];
    const stderrLines = [];

    const emit = (chunk) => {
      trace.recordChunk(chunk);
      if (typeof onChunk === 'function') {
        try { onChunk(chunk); } catch {}
      }
    };

    const writeJsonLine = (payload) => {
      if (settled || child.killed || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {}
    };

    const sendRpcRequest = (method, params) => {
      const id = nextRequestId++;
      writeJsonLine({ jsonrpc: '2.0', id, method, params });
      return id;
    };

    const sendRpcNotification = (method, params = {}) => {
      writeJsonLine({ jsonrpc: '2.0', method, params });
    };

    let timer = null;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (pausedForConfirm || settled || !(timeoutMs > 0)) return;
      timer = setTimeout(() => {
        finishWithError(Object.assign(new Error(`Agent 调用超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`), { timedOut: true }));
      }, timeoutMs);
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.stdin?.end(); } catch {}
      if (child.pid && child.exitCode === null) {
        try { killProcessTree(child.pid); } catch { try { child.kill('SIGKILL'); } catch {} }
      }
    };

    const finishWithSuccess = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishWithError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finishWithError(new Error('本次对话已停止'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    armTimer();

    const handleServerRequest = async (msg) => {
      const payload = buildServerConfirmPayload(msg.method, msg.params);
      if (!payload) {
        writeJsonLine({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported server request: ${msg.method}` } });
        return;
      }
      if (typeof onConfirm !== 'function') {
        writeJsonLine({
          jsonrpc: '2.0',
          id: msg.id,
          result: formatServerConfirmResult(msg.method, msg.params, { decision: 'decline' })
        });
        return;
      }
      pausedForConfirm = true;
      if (timer) clearTimeout(timer);
      try {
        emit({ kind: 'status', text: `等待确认: ${payload.title}` });
        const userResp = await onConfirm(payload);
        if (settled) return;
        const rpcResult = formatServerConfirmResult(msg.method, msg.params, userResp);
        writeJsonLine({ jsonrpc: '2.0', id: msg.id, result: rpcResult });
        const decisionLabel = userResp?.decision === 'acceptForSession'
          ? '已批准（本会话生效）'
          : (userResp?.decision === 'accept' ? '已允许本次' : (userResp?.decision === 'cancel' ? '已中止' : '已拒绝'));
        emit({ kind: 'status', text: `${payload.title}: ${decisionLabel}` });
      } catch {
        if (!settled) {
          writeJsonLine({
            jsonrpc: '2.0',
            id: msg.id,
            result: formatServerConfirmResult(msg.method, msg.params, { decision: 'cancel' })
          });
        }
      } finally {
        pausedForConfirm = false;
        armTimer();
      }
    };

    const handleRpcMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      armTimer();

      // Response to one of our JSON-RPC requests
      if (msg.id !== undefined && msg.method === undefined) {
        if (msg.error) {
          const errText = msg.error.message || JSON.stringify(msg.error);
          if (msg.id === threadReqId && sessionId) {
            staleSession = true;
            finishWithSuccess({
              staleSession: true,
              exitCode: 1,
              stdout: '',
              stderr: errText
            });
            return;
          }
          finishWithError(new Error(`Codex 执行失败: ${errText}`));
          return;
        }

        if (msg.id === initReqId) {
          sendRpcNotification('initialized', {});
          const threadParams = {
            cwd: cwd || process.cwd(),
            approvalPolicy,
            sandbox
          };
          if (model) threadParams.model = model;
          if (sessionId) {
            threadReqId = sendRpcRequest('thread/resume', { ...threadParams, threadId: sessionId });
          } else {
            threadReqId = sendRpcRequest('thread/start', threadParams);
          }
          return;
        }

        if (msg.id === threadReqId) {
          activeThreadId = msg.result?.thread?.id || activeThreadId;
          emit({ kind: 'status', text: 'Codex 交互会话已就绪' });
          const turnParams = {
            threadId: activeThreadId,
            input: [{ type: 'text', text: prompt }]
          };
          if (effort) turnParams.effort = effort;
          turnReqId = sendRpcRequest('turn/start', turnParams);
          return;
        }

        if (msg.id === turnReqId) {
          return;
        }
      }

      // Server-initiated request requiring user response
      if (msg.id !== undefined && typeof msg.method === 'string') {
        void handleServerRequest(msg);
        return;
      }

      // Server notifications
      const method = msg.method;
      const params = msg.params || {};
      if (method === 'thread/started' && params.thread?.id) {
        activeThreadId = params.thread.id;
        return;
      }
      if (method === 'turn/started') {
        emit({ kind: 'status', text: 'Codex 正在分析处理...' });
        return;
      }
      if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
        deltas += params.delta;
        emit({ kind: 'delta', itemId: params.itemId, text: params.delta });
        return;
      }
      if ((method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') && typeof params.delta === 'string') {
        emit({ kind: 'thought', itemId: params.itemId, text: params.delta });
        return;
      }
      if (method === 'item/commandExecution/outputDelta' && typeof params.delta === 'string') {
        emit({ kind: 'tool_output', itemId: params.itemId, text: params.delta });
        return;
      }
      if ((method === 'item/started' || method === 'item/completed') && params.item) {
        const item = params.item;
        const done = method === 'item/completed';
        const status = item.status === 'failed' ? 'error' : (done ? 'done' : 'active');
        if (item.type === 'commandExecution') {
          const cmdText = Array.isArray(item.command) ? item.command.join(' ') : (item.command || '');
          emit({
            kind: 'tool',
            itemId: item.id,
            title: cmdText ? `执行命令: ${cmdText}` : '执行命令',
            status,
            detail: item.aggregatedOutput || ''
          });
        } else if (item.type === 'fileChange') {
          const changes = Array.isArray(item.changes)
            ? item.changes.map(c => `${c.kind || 'edit'} ${c.path || ''}`).join('\n')
            : '';
          emit({ kind: 'tool', itemId: item.id, title: '修改工作区文件', status, detail: changes });
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          emit({
            kind: 'tool',
            itemId: item.id,
            title: `工具调用: ${item.server ? `${item.server}/` : ''}${item.tool || 'tool'}`,
            status
          });
        } else if (item.type === 'reasoning' && done) {
          const summary = [...(item.summary || []), ...(item.content || [])].filter(Boolean).join('\n');
          if (summary) emit({ kind: 'thought', itemId: item.id, text: summary, status: 'done', replace: true });
        } else if (item.type === 'agentMessage' && done && typeof item.text === 'string' && item.text) {
          completedMessages.push(item.text);
          if (!deltas) emit({ kind: 'delta', itemId: item.id, text: item.text, replace: true });
        }
        return;
      }
      if (method === 'thread/tokenUsage/updated' && params.tokenUsage?.total) {
        trace.setUsage(params.tokenUsage.total);
        return;
      }
      if (method === 'error' && params.error?.message) {
        lastError = params.error.message;
        emit({ kind: 'status', stderr: true, text: lastError });
        return;
      }
      if (method === 'turn/completed') {
        const turn = params.turn || {};
        if (turn.status === 'interrupted') {
          finishWithError(new Error('本次对话已停止'));
          return;
        }
        if (turn.status === 'failed') {
          const detail = turn.error?.message || lastError || 'Codex 执行失败';
          finishWithError(new Error(detail));
          return;
        }
        const fromTurnItems = Array.isArray(turn.items)
          ? turn.items.filter(it => it?.type === 'agentMessage' && typeof it.text === 'string' && it.text).map(it => it.text)
          : [];
        const finalText = (fromTurnItems.length > 0 ? fromTurnItems.join('\n\n')
          : (completedMessages.length > 0 ? completedMessages.join('\n\n') : deltas)).trim();
        const durationMs = typeof turn.durationMs === 'number' ? turn.durationMs : (Date.now() - startedAt);
        finishWithSuccess({
          staleSession: false,
          exitCode: 0,
          stdout: finalText,
          stderr: stderrLines.join('\n'),
          sessionId: activeThreadId,
          trace: trace.toJson(durationMs)
        });
      }
    };

    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutPartial = '';
    child.stdout?.on('data', (chunk) => {
      stdoutPartial += stdoutDecoder.write(chunk);
      const lines = stdoutPartial.split('\n');
      stdoutPartial = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          handleRpcMessage(JSON.parse(line));
        } catch {
          emit({ kind: 'raw', stderr: false, text: line });
        }
      }
    });

    const stderrDecoder = new StringDecoder('utf8');
    let stderrPartial = '';
    child.stderr?.on('data', (chunk) => {
      stderrPartial += stderrDecoder.write(chunk);
      const lines = stderrPartial.split('\n');
      stderrPartial = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        stderrLines.push(line);
        emit({ kind: 'raw', stderr: true, text: line });
      }
    });

    child.on('error', (err) => {
      finishWithError(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      stdoutPartial += stdoutDecoder.end();
      if (stdoutPartial.trim()) {
        try { handleRpcMessage(JSON.parse(stdoutPartial.trim())); } catch {}
      }
      stderrPartial += stderrDecoder.end();
      if (stderrPartial.trim()) stderrLines.push(stderrPartial.trim());
      if (settled) return;
      if (staleSession) {
        finishWithSuccess({ staleSession: true, exitCode: code ?? 1, stdout: '', stderr: stderrLines.join('\n') });
        return;
      }
      const errDetail = lastError || stderrLines.filter(l => !l.toLowerCase().startsWith('warning:')).slice(-3).join('; ');
      finishWithError(new Error(errDetail ? `codex 执行失败（退出码 ${code ?? '未知'}）: ${errDetail}` : `codex 交互进程意外退出（退出码 ${code ?? '未知'}）`));
    });

    initReqId = sendRpcRequest('initialize', {
      clientInfo: {
        name: 'agent-flow-editor',
        title: 'Agent Flow Editor',
        version: '1.0.2'
      },
      capabilities: null
    });
  });
}
