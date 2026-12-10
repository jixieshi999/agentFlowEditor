import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pickDirectoryDialog } from '../lib/folder-picker.js';
import { createServer } from '../server.js';
import { SettingsStore } from '../lib/settings-store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), `afe-entry-flows-${process.pid}-`));

test('Windows picker preserves Chinese paths and distinguishes cancellation from broken startup', async () => {
  const invoke = (error, stdout) => pickDirectoryDialog({ platform: 'win32', execFileFn: (_command, _args, options, callback) => {
    assert.equal(options.windowsHide, true);
    queueMicrotask(() => callback(error, stdout));
  } });
  const selected = path.resolve(root, '中文目录');
  const success = await invoke(null, JSON.stringify({ success: true, path: selected }));
  assert.equal(success.path, selected);
  assert.equal(success.name, '中文目录');
  assert.deepEqual(await invoke(null, '{"success":false,"canceled":true}'), { success: false, canceled: true });
  const missing = await invoke(Object.assign(new Error('not found'), { code: 'ENOENT' }), '');
  assert.equal(missing.canceled, false); assert.ok(missing.error);
  const empty = await invoke(null, '');
  assert.equal(empty.canceled, false); assert.match(empty.error, /未返回有效结果/);
});

test('repeated browse requests share one native dialog and release it after cancellation', async () => {
  let callback, calls = 0;
  const options = { platform: 'win32', execFileFn: (_command, _args, _options, done) => { callback = done; calls++; } };
  const first = pickDirectoryDialog(options), second = pickDirectoryDialog(options);
  assert.equal(calls, 1);
  callback(null, '{"canceled":true}');
  assert.deepEqual(await first, await second);
  const third = pickDirectoryDialog(options); assert.equal(calls, 2);
  callback(null, '{"canceled":true}'); await third;
});

test('picker timeout and missing Linux tools report failures rather than user cancellation', async () => {
  for (const error of [Object.assign(new Error('timeout'), { killed: true, code: null }), Object.assign(new Error('missing'), { code: 'ENOENT' })]) {
    const result = await pickDirectoryDialog({ platform: 'linux', execFileFn: (_command, _args, _options, callback) => callback(error, '', '') });
    assert.equal(result.canceled, false); assert.ok(result.error);
  }
});

test('card creation succeeds without a Codex response, stays manual, and survives an empty CLI reply', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const dataDir = path.join(dir, '.state/data');
  fs.mkdirSync(path.join(dir, 'tasks'));
  new SettingsStore(path.join(dataDir, 'settings.json')).save({ workDirectory: dir, accessPassword: 'entry-fixture', autoTriggerOnParentDone: true });
  let executions = 0;
  const app = createServer({ port: 0, workDir: dir, dataDir,
    agentService: { list: async () => [{ id: 'codex', command: 'codex', installed: true }], checkWinget: async () => ({ available: false }) },
    safeExecFn: async () => { executions++; return { exitCode: 0, stdout: '', stderr: 'startup diagnostics' }; },
    pickDirectoryFn: async () => ({ success: true, path: dir, name: path.basename(dir) })
  });
  await app.startPromise;
  t.after(async () => { await app.close(); try { fs.rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'x-access-token': 'entry-fixture' };
  const created = await fetch(`${base}/api/chats`, { method: 'POST', headers, body: JSON.stringify({ agent: 'codex' }) }).then(res => res.json());
  const endpoint = `${base}/api/chats/${created.chat.id}/cards`;
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'test' }) })).status, 401);
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ content: '生成一个等待手动启动的任务', agent: 'codex' }) });
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(executions, 0);
  const task = saved.snapshot.tasks.find(task => task.id === saved.card.cardId);
  assert.equal(task.status, 'Waiting'); assert.equal(task.startRequired, true);
  const cardFile = saved.card.cardPath;
  assert.ok(fs.existsSync(cardFile));
  const original = fs.readFileSync(cardFile, 'utf8');
  const message = await fetch(`${base}/api/chats/${created.chat.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: 'hello', agent: 'codex' }) });
  assert.equal(message.status, 400); assert.match((await message.json()).error, /没有返回回复内容/);
  assert.equal(fs.readFileSync(cardFile, 'utf8'), original);
  assert.equal(app.chatService.isChatActive(created.chat.id), false);
  const browse = await fetch(`${base}/api/directories/browse`, { method: 'POST' }).then(res => res.json());
  assert.equal(browse.path, dir);
});

test('directory browser requires authentication and lists only folders with usable parent navigation', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'folders-'));
  const child = path.join(dir, '中文子目录');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(dir, 'ordinary-file.txt'), 'not a folder');
  const dataDir = path.join(dir, '.state/data');
  new SettingsStore(path.join(dataDir, 'settings.json')).save({ workDirectory: dir, accessPassword: 'folder-fixture' });
  const app = createServer({ port: 0, workDir: dir, dataDir });
  await app.startPromise;
  t.after(async () => { await app.close(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  const endpoint = `http://127.0.0.1:${app.server.address().port}/api/directories/folders`;
  assert.equal((await fetch(endpoint)).status, 401);
  const headers = { 'x-access-token': 'folder-fixture' };
  const listing = await fetch(endpoint, { headers }).then(res => res.json());
  assert.equal(listing.path, dir);
  assert.ok(listing.folders.some(folder => folder.path === child));
  assert.ok(listing.folders.every(folder => folder.name !== 'ordinary-file.txt'));
  const nested = await fetch(`${endpoint}?path=${encodeURIComponent(child)}`, { headers }).then(res => res.json());
  assert.equal(nested.parent, dir);
  assert.deepEqual(nested.folders, []);
  const invalid = await fetch(`${endpoint}?path=relative`, { headers });
  assert.equal(invalid.status, 400);
  const missing = await fetch(`${endpoint}?path=${encodeURIComponent(path.join(dir, 'missing'))}`, { headers });
  assert.equal(missing.status, 400);
});

test('chat login retry retains the original message and creates a checked task only once', async () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../public/js/app.js'), 'utf8');
  const begin = source.indexOf('  async sendChatMessage(pending = null) {');
  const end = source.indexOf('  async stopChatExecution()', begin);
  const nodes = new Map();
  const element = () => ({ value: '', style: {}, children: [], focus() {}, appendChild(child) { this.children.push(child); } });
  for (const id of ['input-chat-content', 'chat-param-agent', 'chat-param-model', 'chat-param-effort', 'chat-param-permission', 'check-chat-gen-card',
    'chat-status-indicator', 'btn-chat-stop', 'btn-chat-send', 'chat-messages-container', 'chat-current-title', 'chat-meta-info']) nodes.set(id, element());
  nodes.get('input-chat-content').value = 'original message';
  nodes.get('chat-param-agent').value = 'codex'; nodes.get('check-chat-gen-card').checked = true;
  const calls = [];
  let messages = 0, callback;
  const response = (status, data) => ({ status, ok: status === 200, json: async () => data });
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url === '/api/chats') return response(200, { chat: { id: 'chat-fixture', title: 'fixture' } });
    if (url.endsWith('/cards')) return response(200, { card: { cardId: 'task-fixture' }, snapshot: { tasks: [] } });
    return ++messages === 1 ? response(401, {}) : response(200, { assistantMessage: { content: 'OK' } });
  };
  const method = vm.runInNewContext('({' + source.slice(begin, end).trim() + '}).sendChatMessage', {
    document: { getElementById: id => nodes.get(id), createElement: element }, fetch, AbortController, setTimeout, clearTimeout,
    escapeHtml: String, renderMarkdown: String, showToast() {}
  });
  const app = { sendChatMessage: method, handleSnapshot() {}, showAuthModal: fn => { callback = fn; } };
  await app.sendChatMessage();
  assert.equal(nodes.get('input-chat-content').value, 'original message');
  assert.equal(typeof callback, 'function');
  nodes.get('input-chat-content').value = 'new draft';
  await callback();
  assert.equal(calls.filter(call => call.url.endsWith('/cards')).length, 1);
  assert.equal(calls.filter(call => call.url === '/api/chats').length, 1);
  for (const call of calls.filter(call => call.url.endsWith('/messages'))) assert.equal(call.body.content, 'original message');
  assert.equal(nodes.get('input-chat-content').value, 'new draft');
  assert.equal(app._chatSending, false);
});
