const SESSION_ID_PATTERN = /\b(?:conversation|session|thread)(?:[\s_-]*id)?\s*[:=_-]\s*([a-zA-Z0-9][a-zA-Z0-9_-]{7,159})\b/i;

function firstValidSessionId(...candidates) {
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,159}$/.test(trimmed)) return trimmed;
  }
  return null;
}

function summarizeToolTitle(stepType, toolName) {
  if (toolName) return String(toolName);
  switch (stepType) {
    case 'command_execution': return '执行终端命令';
    case 'file_edit':
    case 'file_change':
    case 'write_to_file':
    case 'edit_file': return '编辑文件';
    case 'read_file': return '读取文件';
    case 'search':
    case 'grep_search':
    case 'find_by_name': return '检索工作区';
    default: return stepType ? String(stepType) : '工具调用';
  }
}

function clampChars(value, max) {
  const str = String(value ?? '');
  if (str.length <= max) return str;
  const chars = Array.from(str);
  return chars.length <= max ? str : chars.slice(0, max).join('');
}

function tailChars(value, max) {
  const str = String(value ?? '');
  if (str.length <= max) return str;
  const chars = Array.from(str);
  return chars.length <= max ? str : chars.slice(chars.length - max).join('');
}

function optNum(raw, keys) {
  if (!raw || typeof raw !== 'object') return null;
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
  }
  return null;
}

/**
 * 收集结构化执行过程步骤、耗时与 token 用量，供前端展示与 JSONL 持久化。
 */
export class TraceCollector {
  constructor(agentId = 'antigravity') {
    this.agent = String(agentId || 'antigravity').toLowerCase();
    this.steps = [];
    this.indexByKey = new Map();
    this.usage = null;
  }

  setUsage(raw) {
    if (!raw || typeof raw !== 'object') return;
    const input = optNum(raw, ['inputTokens', 'input_tokens']);
    const output = optNum(raw, ['outputTokens', 'output_tokens']);
    const cached = optNum(raw, ['cachedTokens', 'cachedInputTokens', 'cache_read_tokens']);
    const thinking = optNum(raw, ['thinkingTokens', 'reasoningOutputTokens', 'thinking_tokens']);
    let total = optNum(raw, ['totalTokens', 'total_tokens']);
    if (total === null && input !== null && output !== null) total = input + output;
    if (input === null && output === null && total === null) return;
    const next = {};
    if (input !== null) next.inputTokens = input;
    if (output !== null) next.outputTokens = output;
    if (cached !== null) next.cachedTokens = cached;
    if (thinking !== null) next.thinkingTokens = thinking;
    if (total !== null) next.totalTokens = total;
    this.usage = next;
  }

  recordChunk(ev) {
    if (!ev || typeof ev !== 'object') return;
    const kind = typeof ev.kind === 'string' && ev.kind ? ev.kind : 'raw';
    if (kind === 'delta') return;

    if (kind === 'tool_output') {
      if (typeof ev.itemId === 'string' && ev.itemId && typeof ev.text === 'string' && ev.text) {
        const idx = this.indexByKey.get(`tool:${ev.itemId}`);
        if (idx !== undefined && this.steps[idx]) {
          const prev = typeof this.steps[idx].detail === 'string' ? this.steps[idx].detail : '';
          this.steps[idx].detail = tailChars(`${prev}${ev.text}`, 2000);
        }
      }
      return;
    }

    if (kind === 'thought' || kind === 'tool') {
      const itemId = typeof ev.itemId === 'string' && ev.itemId ? ev.itemId : null;
      const key = itemId ? `${kind}:${itemId}` : null;
      if (key && this.indexByKey.has(key)) {
        const step = this.steps[this.indexByKey.get(key)];
        if (step) {
          if (typeof ev.title === 'string' && ev.title) step.title = clampChars(ev.title, 200);
          if (typeof ev.status === 'string' && ev.status) step.status = ev.status;
          if (kind === 'thought' && typeof ev.text === 'string' && ev.text) {
            const nextText = ev.replace ? ev.text : `${typeof step.text === 'string' ? step.text : ''}${ev.text}`;
            step.text = clampChars(nextText, 2000);
          }
          if (typeof ev.detail === 'string' && ev.detail) step.detail = clampChars(ev.detail, 2000);
          return;
        }
      }
      if (this.steps.length >= 40) return;
      const step = { kind };
      if (itemId) step.id = itemId;
      if (typeof ev.title === 'string' && ev.title) step.title = clampChars(ev.title, 200);
      if (typeof ev.status === 'string' && ev.status) step.status = ev.status;
      if (typeof ev.text === 'string' && ev.text) step.text = clampChars(ev.text, 2000);
      if (typeof ev.detail === 'string' && ev.detail) step.detail = clampChars(ev.detail, 2000);
      const idx = this.steps.length;
      this.steps.push(step);
      if (key) this.indexByKey.set(key, idx);
      return;
    }

    if (kind === 'status' || kind === 'raw') {
      if (typeof ev.text !== 'string') return;
      const trimmed = ev.text.trim();
      if (!trimmed || this.steps.length >= 40) return;
      const stderr = Boolean(ev.stderr);
      if (kind === 'raw' && !stderr && trimmed.startsWith('{')) return;
      const step = { kind, text: clampChars(trimmed, 500) };
      if (stderr) step.stderr = true;
      this.steps.push(step);
    }
  }

  toJson(durationMs = null) {
    if (this.steps.length === 0 && !this.usage) return null;
    const out = {
      agent: this.agent,
      steps: this.steps
    };
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
      out.durationMs = Math.round(durationMs);
    }
    if (this.usage) out.usage = this.usage;
    return out;
  }
}

/**
 * 状态化 CLI 流式输出解码器：
 * - 实时解析 antigravity (`stream-json`), codex (`--json`), gemini (`stream-json`) NDJSON 事件
 * - 为前端 SSE 输出统一格式的进度/思考/工具/文本片段
 * - 最终聚合出干净可读的 assistant 回复正文与 native sessionId
 */
export class ChatStreamParser {
  constructor(agentId = 'antigravity') {
    this.agent = String(agentId || 'antigravity').toLowerCase();
    this.structured = false;
    this.sessionId = null;
    this.deltas = '';
    this.messages = [];
    this.plainStdoutLines = [];
    this.stderrLines = [];
    this.errorMessage = null;
    this.sawInit = false;
    this.permissionMode = null;
    this.sawResponseActivity = false;
    this.sawResult = false;
    this.trace = new TraceCollector(this.agent);
  }

  /**
   * 消费单行 stdout 或 stderr，返回归一化后的实时前端事件列表
   */
  feedLine(rawLine, stderr = false) {
    const line = String(rawLine ?? '').replace(/\r$/, '');
    if (!line.trim()) return [];

    if (stderr) {
      this.stderrLines.push(line);
      const sess = line.match(SESSION_ID_PATTERN);
      if (sess) this.sessionId = sess[1];
      const ev = { kind: 'raw', stderr: true, text: line };
      this.trace.recordChunk(ev);
      return [ev];
    }

    let obj = null;
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
      } catch {}
    }

    if (!obj) {
      this.plainStdoutLines.push(line);
      const sess = line.match(SESSION_ID_PATTERN);
      if (sess) this.sessionId = sess[1];
      const ev = { kind: 'raw', stderr: false, text: line };
      this.trace.recordChunk(ev);
      return [ev];
    }

    const events = this._consumeEvent(obj);
    for (const ev of events) {
      this.trace.recordChunk(ev);
    }
    return events;
  }

  _consumeEvent(obj) {
    this.structured = true;
    const out = [];

    const foundSession = firstValidSessionId(
      obj.thread_id,
      obj.threadId,
      obj.session_id,
      obj.sessionId,
      obj.conversation_id,
      obj.conversationId,
      obj.init?.conversation_id,
      obj.step_update?.conversation_id,
      obj.result?.conversation_id
    );
    if (foundSession) this.sessionId = foundSession;

    // 1. Antigravity (`agy --output-format stream-json --print`)
    if (typeof obj.event === 'string') {
      if (obj.event === 'init') {
        this.sawInit = true;
        this.permissionMode = obj.init?.permission_mode || obj.permission_mode || null;
        const modelInfo = obj.init?.model ? `（模型: ${obj.init.model}）` : '';
        out.push({ kind: 'status', text: `Antigravity 会话已初始化${modelInfo}` });
        return out;
      }

      if (obj.event === 'step_update') {
        const su = (obj.step_update && typeof obj.step_update === 'object') ? obj.step_update : obj;
        if (su.usage) this.trace.setUsage(su.usage);
        const stepType = String(su.step_type || '').toLowerCase();
        const itemId = su.step_index !== undefined ? `agy-step-${su.step_index}` : undefined;
        const state = su.state === 'DONE' ? 'done' : (su.state === 'ERROR' ? 'error' : 'active');

        if (stepType === 'user_input') {
          if (state === 'done') out.push({ kind: 'status', text: '正在等待模型思考...' });
          return out;
        }

        if (stepType === 'agent_response') {
          this.sawResponseActivity = true;
          const delta = typeof su.text_delta === 'string'
            ? su.text_delta
            : (typeof su.text === 'string' ? su.text : '');
          if (delta) {
            this.deltas += delta;
            out.push({ kind: 'delta', itemId, text: delta });
          }
          return out;
        }

        if (stepType === 'thought' || stepType === 'thinking' || stepType === 'reasoning') {
          this.sawResponseActivity = true;
          const thought = su.text_delta ?? su.thought_delta ?? su.delta ?? su.text ?? su.content ?? '';
          if (thought) {
            out.push({ kind: 'thought', itemId, text: String(thought), status: state });
          }
          return out;
        }

        // Tool call / command execution / unknown non-echo steps
        this.sawResponseActivity = true;
        const detail = su.command || su.text_delta || su.output || su.summary || (su.tool_input ? JSON.stringify(su.tool_input) : '') || '';
        const title = summarizeToolTitle(stepType, su.tool_name || su.name);
        out.push({ kind: 'tool', itemId, title, status: state, detail: String(detail) });
        return out;
      }

      if (obj.event === 'result') {
        this.sawResponseActivity = true;
        this.sawResult = true;
        const res = (obj.result && typeof obj.result === 'object') ? obj.result : null;
        if (res?.usage || obj.usage) this.trace.setUsage(res?.usage || obj.usage);
        const status = res?.status || obj.status;
        const reply = typeof obj.result === 'string'
          ? obj.result
          : (res?.response ?? obj.response ?? res?.text ?? '');
        if (status === 'ERROR') {
          this.errorMessage = String(res?.error || res?.message || reply || obj.error || 'CLI 返回错误状态');
          out.push({ kind: 'status', stderr: true, text: `执行出错: ${this.errorMessage}` });
        } else if (typeof reply === 'string' && reply) {
          this.messages.push(reply);
          if (!this.deltas) {
            out.push({ kind: 'delta', text: reply, replace: true });
          }
        }
        return out;
      }
    }

    // 2. Gemini CLI (`gemini --output-format stream-json`)
    if (obj.type === 'init') {
      this.sawInit = true;
      out.push({ kind: 'status', text: 'Gemini 会话已初始化' });
      return out;
    }

    if (obj.type === 'message' && obj.role === 'assistant') {
      this.sawResponseActivity = true;
      if (typeof obj.content === 'string' && obj.content) {
        this.deltas += obj.content;
        out.push({ kind: 'delta', text: obj.content });
      }
      return out;
    }

    if (obj.type === 'tool_use') {
      this.sawResponseActivity = true;
      const detail = obj.parameters ? JSON.stringify(obj.parameters) : '';
      out.push({
        kind: 'tool',
        itemId: obj.tool_id || undefined,
        title: `调用工具: ${obj.tool_name || 'tool'}`,
        status: 'active',
        detail
      });
      return out;
    }

    if (obj.type === 'tool_result') {
      this.sawResponseActivity = true;
      const failed = obj.status === 'error';
      out.push({
        kind: 'tool',
        itemId: obj.tool_id || undefined,
        title: `工具结果: ${obj.tool_name || obj.status || 'done'}`,
        status: failed ? 'error' : 'done',
        detail: typeof obj.output === 'string' ? obj.output : ''
      });
      return out;
    }

    // 3. Codex CLI (`codex exec --json`)
    if (obj.type === 'thread.started') {
      this.sawInit = true;
      out.push({ kind: 'status', text: 'Codex 会话已连接' });
      return out;
    }

    if (obj.type === 'turn.started') {
      out.push({ kind: 'status', text: 'Codex 开始推理...' });
      return out;
    }

    if ((obj.type === 'item.started' || obj.type === 'item.updated' || obj.type === 'item.completed') && obj.item) {
      const item = obj.item;
      const done = obj.type === 'item.completed';
      const status = item.status === 'failed' ? 'error' : (done ? 'done' : 'active');
      this.sawResponseActivity = true;

      if (item.type === 'reasoning') {
        if (item.text) out.push({ kind: 'thought', itemId: item.id, text: item.text, status, replace: true });
        return out;
      }

      if (item.type === 'command_execution') {
        const title = item.command ? `执行命令: ${item.command}` : '执行命令';
        out.push({
          kind: 'tool',
          itemId: item.id,
          title,
          status,
          detail: item.aggregated_output || ''
        });
        return out;
      }

      if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes)
          ? item.changes.map(c => `${c.kind || 'edit'} ${c.path}`).join('\n')
          : '';
        out.push({ kind: 'tool', itemId: item.id, title: '修改工作区文件', status, detail: changes });
        return out;
      }

      if (item.type === 'mcp_tool_call') {
        out.push({
          kind: 'tool',
          itemId: item.id,
          title: `MCP 工具: ${item.server || ''}/${item.tool || ''}`,
          status
        });
        return out;
      }

      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
        if (done) this.messages.push(item.text);
        out.push({ kind: 'delta', itemId: item.id, text: item.text, replace: true });
        return out;
      }

      if (item.type === 'error' && item.message) {
        this.errorMessage = item.message;
        out.push({ kind: 'status', stderr: true, text: item.message });
        return out;
      }
      return out;
    }

    if (obj.type === 'result' || obj.type === 'turn.completed') {
      this.sawResponseActivity = true;
      this.sawResult = true;
      if (obj.usage || obj.stats) this.trace.setUsage(obj.usage || obj.stats);
      const reply = typeof obj.response === 'string'
        ? obj.response
        : (typeof obj.result === 'string' ? obj.result : null);
      if (reply && this.messages.length === 0 && !this.deltas) {
        this.messages.push(reply);
        out.push({ kind: 'delta', text: reply, replace: true });
      }
      return out;
    }

    if (obj.type === 'error') {
      const msg = obj.message || obj.error?.message;
      if (msg) {
        this.errorMessage = msg;
        out.push({ kind: 'status', stderr: true, text: msg });
      }
      return out;
    }

    // 4. Generic single JSON result object (`{ response: "..." }` / `{ result: "..." }`)
    const generic = typeof obj.response === 'string'
      ? obj.response
      : (typeof obj.result === 'string' ? obj.result : null);
    if (generic) {
      this.sawResponseActivity = true;
      this.sawResult = true;
      this.messages.push(generic);
      out.push({ kind: 'delta', text: generic, replace: true });
    }
    return out;
  }

  /**
   * 汇总最终持久化到聊天记录里的助手文本、native session ID 与过程 trace
   */
  finalize(fullStdout = '', fullStderr = '', durationMs = null) {
    if (!this.structured && fullStdout && this.plainStdoutLines.length === 0) {
      let consumedWhole = false;
      const trimmed = String(fullStdout).trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const ev of this._consumeEvent(parsed)) {
              this.trace.recordChunk(ev);
            }
            consumedWhole = true;
          }
        } catch {}
      }
      if (!consumedWhole) {
        for (const line of String(fullStdout).split(/\r?\n/)) {
          this.feedLine(line, false);
        }
      }
    }
    if (!this.sessionId) {
      const combined = `${fullStderr || ''}\n${fullStdout || ''}`;
      const match = combined.match(SESSION_ID_PATTERN);
      if (match) this.sessionId = match[1];
    }
    const text = this.messages.length > 0
      ? this.messages.join('\n\n').trim()
      : (this.deltas.trim() || (!this.structured ? this.plainStdoutLines.join('\n').trim() : ''));
    return {
      text,
      sessionId: this.sessionId,
      structured: this.structured,
      errorMessage: this.errorMessage,
      trace: this.trace.toJson(durationMs)
    };
  }
}

export function decodeCliReply(agentId, stdout = '', stderr = '', durationMs = null) {
  const parser = new ChatStreamParser(agentId);
  const trimmed = String(stdout).trim();
  let consumedWhole = false;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const ev of parser._consumeEvent(parsed)) {
          parser.trace.recordChunk(ev);
        }
        consumedWhole = true;
      }
    } catch {}
  }
  if (!consumedWhole) {
    for (const line of String(stdout).split(/\r?\n/)) {
      parser.feedLine(line, false);
    }
  }
  for (const line of String(stderr).split(/\r?\n/)) {
    parser.feedLine(line, true);
  }
  return parser.finalize(stdout, stderr, durationMs);
}

function boundedSlice(text) {
  const s = String(text ?? '');
  if (s.length <= 65536) return s;
  return `${s.slice(0, 32768)}\n${s.slice(-32768)}`;
}

/**
 * 从单次或流式 CLI 的 stdout/stderr 提取可续跑的原生会话/线程 ID。
 */
export function extractCliSessionId(agentId, stdout = '', stderr = '') {
  const boundedOut = boundedSlice(stdout);
  const boundedErr = boundedSlice(stderr);
  return decodeCliReply(agentId, boundedOut, boundedErr).sessionId || null;
}

/**
 * 识别「CLI 未登录 / 登录失效」这一类错误。
 *
 * 为什么单独拎出来：codebuddy 未登录时执行 `-p` 仍然以**退出码 0** 结束，
 * 只在 stderr 打一行 `Authentication required. Please use /login command...`。
 * 只看 exitCode 会把「一个字都没输出、文件一个没改」记成运行成功，
 * 任务随后卡在「可能停滞」，人却以为是 agent 不干活。
 *
 * 只匹配窄特征，且调用方只用 stderr 文本，避免把 agent 输出里正常出现的
 * "unauthorized" 之类业务词误判成失败。
 */
const AGENT_AUTH_ERROR_HINTS = [
  'authentication required',
  'please use /login',
  'not logged in',
  'login required',
  'invalid api key',
  'please run `codebuddy login`'
];

export function detectAgentAuthError(raw = '') {
  const text = String(raw || '');
  if (!text.trim()) return null;
  for (const line of text.split(/[\r\n]+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (AGENT_AUTH_ERROR_HINTS.some(hint => lower.includes(hint))) return trimmed;
  }
  return null;
}

/**
 * 判断 CLI 退出错误是否因原生会话过期、不存在或拒绝 resume 参数引起。
 */
export function isStaleCliSessionError(raw = '') {
  const lower = String(raw || '').toLowerCase();
  if (!lower) return false;
  if (
    lower.includes('no rollout found') ||
    lower.includes('thread/resume failed') ||
    lower.includes('conversation not found') ||
    lower.includes('session not found') ||
    lower.includes('failed to resume') ||
    lower.includes('unexpected argument')
  ) {
    return true;
  }
  return (lower.includes('session') || lower.includes('conversation') || lower.includes('thread'))
    && ['not found', 'no such', 'expired', 'invalid', 'unknown', 'unrecognized'].some(k => lower.includes(k));
}
