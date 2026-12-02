import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ChatStore } from '../lib/chat-store.js';
import { ChatService } from '../lib/chat-service.js';
import { ChatStreamParser, decodeCliReply } from '../lib/chat-stream-parser.js';
import { runCodexAppServer } from '../lib/codex-app-server.js';
import { parseCard } from '../lib/card-parser.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('ChatStore Unit Tests', () => {
  let tmpWorkDir;
  let chatStore;

  beforeEach(() => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-store-test-'));
    chatStore = new ChatStore();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {}
  });

  test('create: initializes chat file with metadata header in .state/chats', () => {
    const meta = chatStore.create(tmpWorkDir, {
      title: '测试对话',
      agent: 'antigravity',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permission: 'accept-edits'
    });

    assert.ok(meta.id.startsWith('chat-'));
    assert.equal(meta.title, '测试对话');
    assert.equal(meta.agent, 'antigravity');
    assert.equal(meta.model, 'claude-sonnet-4-6');
    assert.equal(meta.effort, 'high');
    assert.equal(meta.permission, 'accept-edits');
    assert.deepEqual(meta.cardIds, []);

    const filePath = path.join(tmpWorkDir, '.state', 'chats', `${meta.id}.jsonl`);
    assert.ok(fs.existsSync(filePath));

    // First line must be meta
    const raw = fs.readFileSync(filePath, 'utf8');
    const firstLine = JSON.parse(raw.trim().split('\n')[0]);
    assert.equal(firstLine.type, 'meta');
    assert.equal(firstLine.id, meta.id);
  });

  test('appendMessage, get and list: persists messages in order and updates timestamp', () => {
    const meta = chatStore.create(tmpWorkDir, { title: '多轮对话' });
    const chatId = meta.id;

    // Append user message
    const msg1 = chatStore.appendMessage(tmpWorkDir, chatId, {
      role: 'user',
      content: '你好，帮我写个脚本'
    });
    assert.equal(msg1.role, 'user');
    assert.equal(msg1.content, '你好，帮我写个脚本');

    // Append assistant message
    const msg2 = chatStore.appendMessage(tmpWorkDir, chatId, {
      role: 'assistant',
      content: '好的，请问需要什么脚本？',
      contextMode: 'native'
    });
    assert.equal(msg2.role, 'assistant');
    assert.equal(msg2.contextMode, 'native');

    // Retrieve chat
    const chat = chatStore.get(tmpWorkDir, chatId);
    assert.ok(chat);
    assert.equal(chat.meta.id, chatId);
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.messages[0].content, '你好，帮我写个脚本');
    assert.equal(chat.messages[1].content, '好的，请问需要什么脚本？');

    // List chats
    const list = chatStore.list(tmpWorkDir);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, chatId);
    assert.equal(list[0].title, '多轮对话');
  });

  test('updateMeta and delete: updates title/cliSessionId and removes file', () => {
    const meta = chatStore.create(tmpWorkDir, { title: '初始标题' });
    const chatId = meta.id;

    const updated = chatStore.updateMeta(tmpWorkDir, chatId, {
      title: '修改后的标题',
      cliSessionId: 'sess-123456',
      cardIds: ['card-01']
    });

    assert.equal(updated.title, '修改后的标题');
    assert.equal(updated.cliSessionId, 'sess-123456');
    assert.deepEqual(updated.cardIds, ['card-01']);

    const chatAfter = chatStore.get(tmpWorkDir, chatId);
    assert.equal(chatAfter.meta.title, '修改后的标题');
    assert.equal(chatAfter.meta.cliSessionId, 'sess-123456');

    // Delete
    const deleted = chatStore.delete(tmpWorkDir, chatId);
    assert.equal(deleted, true);
    assert.equal(chatStore.get(tmpWorkDir, chatId), null);
  });
});

describe('ChatService Mock Execution & Concurrency Unit Tests', () => {
  let tmpWorkDir;
  let chatStore;
  let mockExecCalls;
  let mockExecResult;
  let chatService;

  beforeEach(() => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-service-test-'));
    chatStore = new ChatStore();
    mockExecCalls = [];
    mockExecResult = {
      exitCode: 0,
      stdout: '你好！我是模拟的 Agent 回复。conversation_id: agy-sess-abcdef123',
      stderr: '',
      timedOut: false
    };

    const mockSafeExec = async (executable, args, options) => {
      mockExecCalls.push({ executable, args, options });
      if (options?.timeoutMs === 10) {
        // Simulating slow process for concurrency test
        await new Promise(r => setTimeout(r, 50));
      }
      return mockExecResult;
    };

    chatService = new ChatService({
      chatStore,
      safeExecFn: mockSafeExec
    });
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {}
  });

  test('sendMessage: builds CLI command, appends assistant message and captures session ID', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'antigravity',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permission: 'accept-edits'
    });

    const result = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '请解释下量子计算'
    });

    assert.equal(result.success, true);
    assert.equal(result.userMessage.content, '请解释下量子计算');
    assert.ok(result.assistantMessage.content.includes('我是模拟的 Agent 回复'));

    // Verify CLI call arguments
    assert.equal(mockExecCalls.length, 1);
    const call = mockExecCalls[0];
    assert.ok(call.args.includes('--model'));
    assert.ok(call.args.includes('claude-sonnet-4-6'));
    assert.ok(call.args.includes('--effort'));
    assert.ok(call.args.includes('medium'));

    // Verify session ID capture
    const chatAfter = chatStore.get(tmpWorkDir, meta.id);
    assert.equal(chatAfter.meta.cliSessionId, 'agy-sess-abcdef123');
  });

  test('sendMessage drops the previous Ultra effort when switching to a model with default effort', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'codex', model: 'gpt-6.2-sol', effort: 'ultra'
    });

    await chatService.sendMessage(tmpWorkDir, meta.id, { content: 'Keep the session effort' });
    assert.ok(mockExecCalls[0].args.includes('model_reasoning_effort=ultra'));

    const result = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: 'Use the new model default', model: 'o4-mini', effort: null,
      generateCard: true, autoTrigger: false
    });

    assert.ok(mockExecCalls[1].args.includes('o4-mini'));
    assert.equal(mockExecCalls[1].args.some(arg => arg.startsWith('model_reasoning_effort=')), false);
    assert.equal(chatStore.get(tmpWorkDir, meta.id).meta.effort, null);
    assert.equal(JSON.parse(fs.readFileSync(result.card.cardPath, 'utf8')).effort, undefined);
    assert.doesNotMatch(fs.readFileSync(result.card.commandPath, 'utf8'), /model_reasoning_effort/);
  });

  test('sendMessage: uses native resume when cliSessionId exists for agy', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'antigravity'
    });
    chatStore.updateMeta(tmpWorkDir, meta.id, { cliSessionId: 'existing-sess-789' });

    await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '继续之前的话题'
    });

    assert.equal(mockExecCalls.length, 1);
    const call = mockExecCalls[0];
    // Must contain --conversation existing-sess-789
    const convIdx = call.args.indexOf('--conversation');
    assert.ok(convIdx !== -1);
    assert.equal(call.args[convIdx + 1], 'existing-sess-789');
  });

  test('sendMessage: uses history context stitching for agents without native resume', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'codex' // codex does not support resume
    });

    // Add prior message
    chatStore.appendMessage(tmpWorkDir, meta.id, { role: 'user', content: '第一条消息' });
    chatStore.appendMessage(tmpWorkDir, meta.id, { role: 'assistant', content: '第一条回复' });

    const res = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '第二条提问'
    });

    assert.equal(res.contextMode, 'history');
    assert.equal(mockExecCalls.length, 1);
    const lastArg = mockExecCalls[0].args[mockExecCalls[0].args.length - 1];
    assert.ok(lastArg.includes('[对话历史上下文]'));
    assert.ok(lastArg.includes('第一条消息'));
    assert.ok(lastArg.includes('第二条提问'));
  });

  test('concurrency: rejects simultaneous execution on same chat with 409', async () => {
    const meta = chatStore.create(tmpWorkDir);

    // Mock a slow exec that waits for abort or delay
    chatService.safeExecFn = async (exec, args, opts) => {
      await new Promise(r => setTimeout(r, 60));
      return mockExecResult;
    };

    const p1 = chatService.sendMessage(tmpWorkDir, meta.id, { content: 'Query 1' });
    // Second concurrent call
    await assert.rejects(async () => {
      await chatService.sendMessage(tmpWorkDir, meta.id, { content: 'Query 2' });
    }, (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /已有对话在进行中/);
      return true;
    });

    await p1;
  });

  test('stopChat: successfully terminates active run', async () => {
    const meta = chatStore.create(tmpWorkDir);

    let aborted = false;
    chatService.safeExecFn = async (exec, args, opts) => {
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('用户中止了操作'));
        });
      });
    };

    const sendPromise = chatService.sendMessage(tmpWorkDir, meta.id, { content: 'Long task' });
    assert.equal(chatService.isChatActive(meta.id), true);

    const stopped = chatService.stopChat(meta.id);
    assert.equal(stopped, true);

    await assert.rejects(sendPromise, /用户中止了操作/);
    assert.equal(aborted, true);
    assert.equal(chatService.isChatActive(meta.id), false);
  });

  test('generateCard: creates valid card JSON, task doc, and feedback stub without DONE- marker', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'antigravity',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permission: 'plan'
    });

    const result = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '重构用户鉴权体系并添加单元测试',
      generateCard: true
    });

    assert.ok(result.card);
    const cardId = result.card.cardId;
    assert.ok(cardId.startsWith('chat-'));

    const tasksDir = path.join(tmpWorkDir, 'tasks');
    const cardFile = path.join(tasksDir, `${cardId}.json`);
    const taskDoc = path.join(tasksDir, `${cardId}-task.md`);
    const fbDoc = path.join(tasksDir, `${cardId}-feedback.md`);

    assert.ok(fs.existsSync(cardFile));
    assert.ok(fs.existsSync(taskDoc));
    assert.ok(fs.existsSync(fbDoc));

    // Verify feedback document contains NO done marker
    const fbContent = fs.readFileSync(fbDoc, 'utf8');
    assert.equal(fbContent.includes('DONE-'), false);

    // Verify task doc contains user prompt content
    const taskContent = fs.readFileSync(taskDoc, 'utf8');
    assert.ok(taskContent.includes('重构用户鉴权体系并添加单元测试'));
    assert.ok(taskContent.includes(meta.id));

    // Verify card JSON is valid Schema 1
    const rawCard = fs.readFileSync(cardFile, 'utf8');
    const parsed = parseCard(rawCard, cardFile, tmpWorkDir);
    assert.equal(parsed.error, null);
    assert.equal(parsed.card.id, cardId);
    assert.equal(parsed.card.agent, 'antigravity');
    assert.equal(parsed.card.model, 'claude-sonnet-4-6');
    assert.equal(parsed.card.effort, 'high');
    assert.equal(parsed.card.permission, 'plan');
    assert.equal(parsed.card.conversationId, meta.id);

    // Verify chat meta updated cardIds
    const chatAfter = chatStore.get(tmpWorkDir, meta.id);
    assert.ok(chatAfter.meta.cardIds.includes(cardId));
  });

  test('sendMessage passes valid non-undefined executable and whitelist to safeExecFn', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'antigravity',
      model: 'gpt-6.1-sol'
    });

    let passedExecutable = null;
    let passedOptions = null;
    chatService.safeExecFn = async (executable, args, options) => {
      passedExecutable = executable;
      passedOptions = options;
      return { exitCode: 0, stdout: 'OK', stderr: '' };
    };

    const res = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '测试一下 回复1'
    });

    assert.equal(res.success, true);
    assert.notEqual(passedExecutable, undefined);
    assert.notEqual(passedExecutable, 'undefined');
    assert.ok(passedExecutable.length > 0);
    assert.ok(Array.isArray(passedOptions.whitelist));
    assert.ok(passedOptions.whitelist.includes(passedExecutable));
    assert.equal(passedOptions.allowMultiline, true);
  });

  test('sendMessage handles multiline prompts and extracts session ID from stderr/stdout without newline interception', async () => {
    const meta = chatStore.create(tmpWorkDir, {
      agent: 'codex'
    });

    // Provide real-like safeExec that validates args using real validateArgs
    const { safeExec } = await import('../lib/safe-exec.js');
    chatService.safeExecFn = async (executable, args, options) => {
      // Simulate codex execution with multiline stdout/stderr
      return safeExec('node', ['-e', 'console.error("OpenAI Codex v0.167.1\\nsession id: 01a1dfa5-b237-7bd2-8434-c0f47f8b7f20"); console.log("1");'], {
        ...options,
        whitelist: ['node']
      });
    };

    // First message with multi-line content
    const res1 = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '第一行提问\n第二行提问代码'
    });

    assert.equal(res1.success, true);
    assert.equal(res1.assistantMessage.content, '1');

    // Verify session ID extracted from stderr
    const chatAfter1 = chatStore.get(tmpWorkDir, meta.id);
    assert.equal(chatAfter1.meta.cliSessionId, '01a1dfa5-b237-7bd2-8434-c0f47f8b7f20');

    // Second message: should resume natively or pass history without getting blocked by safe-exec
    let capturedArgs = null;
    chatService.safeExecFn = async (executable, args, options) => {
      capturedArgs = args;
      return safeExec('node', ['-e', 'console.log("2");'], {
        ...options,
        whitelist: ['node']
      });
    };

    const res2 = await chatService.sendMessage(tmpWorkDir, meta.id, {
      content: '第三条提问'
    });

    assert.equal(res2.success, true);
    assert.equal(res2.assistantMessage.content, '2');
    // Verify codex resume arguments were passed
    assert.ok(capturedArgs.includes('resume'));
    assert.ok(capturedArgs.includes('01a1dfa5-b237-7bd2-8434-c0f47f8b7f20'));
  });
});

describe('Chat HTTP Endpoints Integration Tests', () => {
  let tmpWorkDir;
  let tmpDataDir;
  let serverInstance;
  let baseUrl;
  let settingsStore;
  const testPassword = 'test-secret-password-123';

  beforeEach(async () => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-http-work-'));
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-http-data-'));

    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const settingsFilePath = path.join(tmpDataDir, 'settings.json');
    settingsStore = new SettingsStore(settingsFilePath);
    settingsStore.save({
      workDirectory: tmpWorkDir,
      refreshIntervalSeconds: 10,
      accessPassword: testPassword
    });

    const mockSafeExec = async () => ({
      exitCode: 0,
      stdout: 'HTTP Mock 响应',
      stderr: '',
      timedOut: false
    });

    serverInstance = createServer({
      port: 0,
      dataDir: tmpDataDir,
      workDir: tmpWorkDir,
      safeExecFn: mockSafeExec,
      silent: true
    });

    await serverInstance.startPromise;
    const testPort = serverInstance.server.address().port;
    baseUrl = `http://127.0.0.1:${testPort}`;
  });

  afterEach(async () => {
    if (serverInstance) {
      await serverInstance.close();
    }
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {}
  });

  test('GET /api/chats returns chat list publicly', async () => {
    const res = await fetch(`${baseUrl}/api/chats`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(Array.isArray(data.chats));
  });

  test('POST, PUT, DELETE /api/chats enforce requireAuth', async () => {
    // 1. Unauthenticated POST => 401
    const unauth = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '新会话' })
    });
    assert.equal(unauth.status, 401);

    // 2. Authenticated POST => 200
    const authRes = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ title: '认证新会话' })
    });
    assert.equal(authRes.status, 200);
    const created = await authRes.json();
    const chatId = created.chat.id;

    // 3. Authenticated PUT => 200
    const putRes = await fetch(`${baseUrl}/api/chats/${chatId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ title: '修改标题成功' })
    });
    assert.equal(putRes.status, 200);

    // 4. Authenticated DELETE => 200
    const delRes = await fetch(`${baseUrl}/api/chats/${chatId}`, {
      method: 'DELETE',
      headers: { 'x-access-token': testPassword }
    });
    assert.equal(delRes.status, 200);
  });

  test('POST /api/chats/:id/cards respects a cleared effort before sending the next message', async () => {
    const headers = { 'Content-Type': 'application/json', 'x-access-token': testPassword };
    const createRes = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST', headers,
      body: JSON.stringify({ agent: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' })
    });
    const { chat } = await createRes.json();
    assert.equal(chat.effort, 'ultra');

    const cardRes = await fetch(`${baseUrl}/api/chats/${chat.id}/cards`, {
      method: 'POST', headers,
      body: JSON.stringify({ content: 'Use the new model default', model: 'o4-mini', effort: null })
    });
    assert.equal(cardRes.status, 200);
    const { card } = await cardRes.json();
    const saved = JSON.parse(fs.readFileSync(card.cardPath, 'utf8'));
    assert.equal(saved.model, 'o4-mini');
    assert.equal(saved.effort, undefined);
    assert.equal(saved.autoTrigger, false);
    assert.doesNotMatch(fs.readFileSync(card.commandPath, 'utf8'), /model_reasoning_effort/);
  });

  test('POST /api/chats/:id/messages and /stop work with authentication', async () => {
    // 1. Create a chat
    const createRes = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ title: '测试消息接口' })
    });
    const { chat } = await createRes.json();

    // 2. Send message without auth => 401
    const unauthMsg = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Hello' })
    });
    assert.equal(unauthMsg.status, 401);

    // 3. Send message with auth => 200
    const authMsg = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({
        content: 'Hello Mock',
        generateCard: true
      })
    });
    assert.equal(authMsg.status, 200);
    const msgData = await authMsg.json();
    assert.equal(msgData.success, true);
    assert.equal(msgData.assistantMessage.content, 'HTTP Mock 响应');
    assert.ok(msgData.card.cardId);

    // 4. Test stop endpoint
    const stopRes = await fetch(`${baseUrl}/api/chats/${chat.id}/stop`, {
      method: 'POST',
      headers: { 'x-access-token': testPassword }
    });
    assert.equal(stopRes.status, 200);
    const stopData = await stopRes.json();
    assert.equal(stopData.success, true);
  });

  test('ChatStreamParser extracts normalized stream chunks and final reply from agy stream-json and codex json', () => {
    const agyLines = [
      JSON.stringify({ event: 'init', conversation_id: 'agy-conv-998877', init: { model: 'gemini-4-hydrogen-high', permission_mode: 'request-review' } }),
      JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-998877', step_index: 0, state: 'DONE', step_type: 'user_input' } }),
      JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-998877', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '第一部分' } }),
      JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-998877', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '第二部分' } }),
      JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-998877', status: 'SUCCESS', response: '第一部分第二部分' } })
    ];
    const parser = new ChatStreamParser('antigravity');
    const emitted = agyLines.flatMap(l => parser.feedLine(l, false));
    assert.ok(emitted.some(e => e.kind === 'status'));
    assert.ok(emitted.some(e => e.kind === 'delta' && e.text === '第一部分'));
    const agyFinal = parser.finalize(agyLines.join('\n'), '');
    assert.equal(agyFinal.text, '第一部分第二部分');
    assert.equal(agyFinal.sessionId, 'agy-conv-998877');

    const codexFinal = decodeCliReply('codex', [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1234' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 回复' } })
    ].join('\n'), '');
    assert.equal(codexFinal.text, 'Codex 回复');
    assert.equal(codexFinal.sessionId, 'codex-thread-1234');
  });

  test('POST /api/chats/:id/messages supports SSE streaming chunks and /confirm interactive approval flow', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      'x-access-token': testPassword
    };

    const createRes = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: '交互流式确认测试', agent: 'codex', permission: 'ask' })
    });
    const { chat } = await createRes.json();

    const { safeExec } = await import('../lib/safe-exec.js');
    const origSafeExec = serverInstance.chatService.safeExecFn;
    const origAppServerRunner = serverInstance.chatService.appServerRunner;
    serverInstance.chatService.safeExecFn = safeExec;
    serverInstance.chatService.appServerRunner = async (opts) => {
      opts.onChunk?.({ kind: 'status', text: 'Codex 交互会话已就绪' });
      opts.onChunk?.({ kind: 'tool', itemId: 'cmd-1', title: '执行命令: npm test', status: 'active' });
      const decision = await opts.onConfirm?.({
        kind: 'command',
        agent: 'codex',
        title: 'Codex 请求执行命令授权',
        command: 'npm test',
        cwd: tmpWorkDir,
        options: [{ id: 'accept', label: '允许本次' }]
      });
      assert.equal(decision?.decision, 'accept');
      opts.onChunk?.({ kind: 'tool', itemId: 'cmd-1', title: '执行命令: npm test', status: 'done', detail: 'all passed' });
      opts.onChunk?.({ kind: 'delta', itemId: 'msg-1', text: '已授权并执行完成' });
      return { staleSession: false, exitCode: 0, stdout: '已授权并执行完成', sessionId: 'codex-thread-live-1' };
    };

    try {
      const sseRes = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          Accept: 'text/event-stream'
        },
        body: JSON.stringify({ content: '运行测试并确认', agent: 'codex', permission: 'ask' })
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const events = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;
          let evName = 'message';
          let dataStr = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trimStart();
          }
          const payload = JSON.parse(dataStr);
          events.push({ event: evName, payload });
          if (evName === 'confirm') {
            const confirmRes = await fetch(`${baseUrl}/api/chats/${chat.id}/confirm`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ confirmId: payload.confirmId, decision: 'accept' })
            });
            assert.equal(confirmRes.status, 200);
          }
        }
      }

      assert.ok(events.some(e => e.event === 'chunk' && e.payload.kind === 'tool'));
      assert.ok(events.some(e => e.event === 'confirm' && e.payload.command === 'npm test'));
      assert.ok(events.some(e => e.event === 'chunk' && e.payload.kind === 'delta' && e.payload.text === '已授权并执行完成'));
      const finalEv = events.find(e => e.event === 'result');
      assert.ok(finalEv);
      assert.equal(finalEv.payload.assistantMessage.content, '已授权并执行完成');
    } finally {
      serverInstance.chatService.safeExecFn = origSafeExec;
      serverInstance.chatService.appServerRunner = origAppServerRunner;
    }
  });

  test('runCodexAppServer speaks real JSON-RPC stdio protocol over child process with approval', async () => {
    const binDir = fs.mkdtempSync(path.join(tmpWorkDir, 'fake-codex-'));
    const serverJs = path.join(binDir, 'fake-codex-server.js');
    fs.writeFileSync(serverJs, `
const readline = require('node:readline');
if (process.argv[2] !== 'app-server' || process.argv[3] !== '--listen' || process.argv[4] !== 'stdio://') {
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: 'fake-codex' } }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-rpc-001' } } }));
  } else if (msg.method === 'turn/start') {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } }));
    console.log(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 99, params: { command: 'echo hi', cwd: process.cwd(), reason: 'test cmd' } }));
  } else if (msg.id === 99) {
    console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Decision=' + msg.result.decision } }));
    console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed', items: [{ type: 'agentMessage', text: 'Decision=' + msg.result.decision }] } } }));
  }
});
`, 'utf8');

    let cmdPath;
    if (process.platform === 'win32') {
      cmdPath = path.join(binDir, 'fake-codex.cmd');
      fs.writeFileSync(cmdPath, `@ECHO off\r\nSET "CODEX_CLI_JS=%~dp0\\fake-codex-server.js"\r\n"%_prog%" "%CODEX_CLI_JS%" %*\r\n`, 'utf8');
    } else {
      cmdPath = path.join(binDir, 'fake-codex');
      fs.writeFileSync(cmdPath, `#!/usr/bin/env node\nrequire('./fake-codex-server.js');\n`, 'utf8');
      fs.chmodSync(cmdPath, 0o755);
    }

    const streamed = [];
    let confirmPrompt = null;
    const res = await runCodexAppServer({
      command: cmdPath,
      whitelist: [cmdPath],
      cwd: tmpWorkDir,
      prompt: 'Run test',
      permission: 'ask',
      timeoutMs: 10000,
      onChunk: (ev) => streamed.push(ev),
      onConfirm: async (payload) => {
        confirmPrompt = payload;
        return { decision: 'acceptForSession' };
      }
    });

    assert.equal(confirmPrompt?.kind, 'command');
    assert.equal(confirmPrompt?.command, 'echo hi');
    assert.equal(res.staleSession, false);
    assert.equal(res.sessionId, 'thread-rpc-001');
    assert.equal(res.stdout, 'Decision=acceptForSession');
    assert.ok(streamed.some(ev => ev.kind === 'delta' && ev.text === 'Decision=acceptForSession'));
  });

  test('sendMessage escalates agy headless ask-mode stalls via onConfirm and retries with accept-edits', async () => {
    const localChatStore = serverInstance.chatService.chatStore;
    const svc = serverInstance.chatService;
    const origSafeExec = svc.safeExecFn;
    const meta = localChatStore.create(tmpWorkDir, { agent: 'antigravity', permission: 'ask' });
    let seenArgs = [];
    let attempt = 0;
    const { safeExec } = await import('../lib/safe-exec.js');
    svc.safeExecFn = async (exec, args, opts) => {
      attempt += 1;
      seenArgs.push([...args]);
      if (attempt === 1) {
        return safeExec('node', ['-e', 'console.log(JSON.stringify({event:"init",conversation_id:"agy-stall-1",init:{permission_mode:"request-review"}})); setTimeout(()=>{}, 5000);'], {
          ...opts,
          whitelist: ['node']
        });
      }
      return safeExec('node', ['-e', 'console.log(JSON.stringify({event:"result",result:{conversation_id:"agy-stall-1",status:"SUCCESS",response:"权限升级后成功"}}));'], {
        ...opts,
        whitelist: ['node']
      });
    };

    try {
      const chunks = [];
      const confirms = [];
      const res = await svc.sendMessage(tmpWorkDir, meta.id, {
        content: '创建测试文件',
        stream: true,
        agyStallTimeoutMs: 80,
        onChunk: (ev) => chunks.push(ev),
        onConfirm: (payload) => {
          confirms.push(payload);
          setTimeout(() => svc.confirmAction(meta.id, { confirmId: payload.confirmId, decision: 'accept-edits' }), 15);
        }
      });

      assert.equal(res.success, true);
      assert.equal(res.assistantMessage.content, '权限升级后成功');
      assert.equal(confirms.length, 1);
      assert.equal(confirms[0].kind, 'escalation');
      assert.ok(seenArgs[0].includes('--output-format'));
      assert.ok(seenArgs[1].includes('accept-edits'));
    } finally {
      svc.safeExecFn = origSafeExec;
    }
  });

  test('POST /api/chats/:id/messages rejects unconfirmed auto permission and accepts riskConfirmed', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      'x-access-token': testPassword
    };
    const { chat } = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: '风控确认测试', agent: 'antigravity' })
    }).then(r => r.json());

    const blockedRes = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ content: '危险执行', permission: 'auto' })
    });
    assert.equal(blockedRes.status, 400);
    const blockedJson = await blockedRes.json();
    assert.match(blockedJson.error, /风险确认/);

    const okRes = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ content: '安全执行', permission: 'auto', riskConfirmed: true })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.assistantMessage.content, 'HTTP Mock 响应');
  });

  test('sendMessage catches mid-turn agy stall after thought and persists structured trace JSON in JSONL', async () => {
    const localChatStore = serverInstance.chatService.chatStore;
    const svc = serverInstance.chatService;
    const origSafeExec = svc.safeExecFn;
    const meta = localChatStore.create(tmpWorkDir, { agent: 'antigravity', permission: 'ask' });
    let attempt = 0;
    const { safeExec } = await import('../lib/safe-exec.js');
    svc.safeExecFn = async (exec, args, opts) => {
      attempt += 1;
      if (attempt === 1) {
        const script = [
          'console.log(JSON.stringify({event:"init",conversation_id:"agy-mid-stall",init:{permission_mode:"request-review"}}));',
          'console.log(JSON.stringify({event:"step_update",step_update:{step_index:1,state:"DONE",step_type:"thought",text_delta:"Thinking before tool"}}));',
          'setTimeout(()=>{}, 5000);'
        ].join(' ');
        return safeExec('node', ['-e', script], { ...opts, whitelist: ['node'] });
      }
      const okScript = [
        'console.log(JSON.stringify({event:"init",conversation_id:"agy-mid-stall",init:{permission_mode:"accept-edits"}}));',
        'console.log(JSON.stringify({event:"step_update",step_update:{step_index:1,state:"DONE",step_type:"thought",text_delta:"Analyzed repo"}}));',
        'console.log(JSON.stringify({event:"step_update",step_update:{step_index:2,state:"DONE",step_type:"command_execution",tool_name:"run_command",command:"npm test"}}));',
        'console.log(JSON.stringify({event:"result",result:{conversation_id:"agy-mid-stall",status:"SUCCESS",response:"已持久化过程与内容",usage:{input_tokens:120,output_tokens:30,total_tokens:150}}}));'
      ].join(' ');
      return safeExec('node', ['-e', okScript], { ...opts, whitelist: ['node'] });
    };

    try {
      const confirms = [];
      const res = await svc.sendMessage(tmpWorkDir, meta.id, {
        content: '执行测试并保留过程',
        stream: true,
        agyStallTimeoutMs: 80,
        onChunk: () => {},
        onConfirm: (payload) => {
          confirms.push(payload);
          setTimeout(() => svc.confirmAction(meta.id, { confirmId: payload.confirmId, decision: 'accept-edits' }), 15);
        }
      });

      assert.equal(res.success, true);
      assert.equal(confirms.length, 1);
      assert.equal(confirms[0].kind, 'escalation');
      assert.ok(res.assistantMessage.trace);
      assert.equal(res.assistantMessage.trace.agent, 'antigravity');
      assert.equal(res.assistantMessage.trace.usage.totalTokens, 150);
      assert.ok(res.assistantMessage.trace.steps.some(s => s.kind === 'thought' && s.text.includes('Analyzed repo')));
      assert.ok(res.assistantMessage.trace.steps.some(s => s.kind === 'tool' && s.title === 'run_command' && s.status === 'done'));

      const persisted = localChatStore.get(tmpWorkDir, meta.id);
      const savedAssistant = persisted.messages.at(-1);
      assert.equal(savedAssistant.content, '已持久化过程与内容');
      assert.equal(savedAssistant.trace.usage.totalTokens, 150);
      assert.equal(savedAssistant.trace.steps.length, res.assistantMessage.trace.steps.length);
    } finally {
      svc.safeExecFn = origSafeExec;
    }
  });
});
