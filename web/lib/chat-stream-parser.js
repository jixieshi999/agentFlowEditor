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
      return [{ kind: 'raw', stderr: true, text: line }];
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
      return [{ kind: 'raw', stderr: false, text: line }];
    }

    return this._consumeEvent(obj);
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
        const res = (obj.result && typeof obj.result === 'object') ? obj.result : null;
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
      this.messages.push(generic);
      out.push({ kind: 'delta', text: generic, replace: true });
    }
    return out;
  }

  /**
   * 汇总最终持久化到聊天记录里的助手文本与 native session ID
   */
  finalize(fullStdout = '', fullStderr = '') {
    if (!this.structured && fullStdout && this.plainStdoutLines.length === 0) {
      for (const line of String(fullStdout).split(/\r?\n/)) {
        this.feedLine(line, false);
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
      errorMessage: this.errorMessage
    };
  }
}

export function decodeCliReply(agentId, stdout = '', stderr = '') {
  const parser = new ChatStreamParser(agentId);
  for (const line of String(stdout).split(/\r?\n/)) {
    parser.feedLine(line, false);
  }
  for (const line of String(stderr).split(/\r?\n/)) {
    parser.feedLine(line, true);
  }
  return parser.finalize(stdout, stderr);
}
