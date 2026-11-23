import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml } from '../public/js/utils.js';
import { SettingsStore } from '../lib/settings-store.js';
import { buildCommand } from '../lib/agent-params.js';
import { tokenizeCommandLine } from '../lib/task-monitor.js';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
function node() {
  return {
    value: '', textContent: '', innerHTML: '', style: {}, attributes: {},
    classList: { toggle() {} },
    setAttribute(key, value) { this.attributes[key] = value; },
    querySelectorAll: () => []
  };
}
function fixture(fetch, nodes = new Map(), documentExtra = {}) {
  const notices = [];
  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, {
    document: { getElementById: id => nodes.get(id), addEventListener() {}, querySelectorAll: () => [], ...documentExtra },
    localStorage: { getItem: () => null },
    SSEClient: class {}, formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml, fetch,
    showToast: text => notices.push(text)
  });
  App.prototype.init = () => {};
  return { app: new App(), notices };
}

test('Agy protocol example passes the actual prompt immediately after --print', () => {
  const store = new SettingsStore(new URL('../../.verification/unused-settings.json', import.meta.url).pathname);
  const prompt = store.generateAgentPrompt({ workDirectory: process.cwd(), taskSubdirectory: 'tasks' });
  const command = prompt.split(/\r?\n/).find(line => line.startsWith('agy '));
  const tokens = tokenizeCommandLine(command);
  assert.deepEqual(tokens.slice(0, 2), ['agy', '--print']);
  assert.ok(tokens[2].includes('AGENT_TASK_RUN_ID'));
  assert.equal(tokens.length, 3);
  const built = buildCommand('antigravity', {}, 'actual prompt');
  assert.equal(built.args[built.args.indexOf('--print') + 1], 'actual prompt');
});

test('chat sidebar sorts by latest activity, escapes titles, and marks the active tab', async () => {
  const nodes = new Map(['chat-history-container', 'btn-chat-new', 'chat-list-loading', 'chat-list-empty'].map(id => [id, node()]));
  const { app } = fixture(async () => ({ ok: true, json: async () => ({ chats: [
    { id: 'old', title: '<old>', agent: 'agy', updatedAt: '2026-11-15T00:00:00Z' },
    { id: 'new', title: 'latest', agent: 'codex', updatedAt: '2026-11-16T00:00:00Z' }
  ] }) }), nodes);
  app.activeChatId = 'new';
  await app.loadChatHistory();
  assert.deepEqual(Array.from(app.chatSessions, chat => chat.id), ['new', 'old']);
  const html = nodes.get('chat-history-container').innerHTML;
  assert.ok(html.indexOf('data-id="new"') < html.indexOf('data-id="old"'));
  assert.match(html, /class="chat-history-item active" data-id="new"/);
  assert.ok(html.includes('&lt;old&gt;'));
  assert.equal(nodes.get('btn-chat-new').attributes['aria-selected'], 'false');
  assert.equal(nodes.get('chat-list-loading').style.display, 'none');
  app.resetNewChat();
  assert.equal(app.activeChatId, null);
  assert.equal(nodes.get('btn-chat-new').attributes['aria-selected'], 'true');
});

test('loading a history tab restores messages and clears stale per-conversation settings', async () => {
  const nodes = new Map(['chat-history-container', 'chat-current-title', 'chat-meta-info', 'chat-param-agent',
    'chat-param-effort', 'chat-param-permission', 'chat-param-model'].map(id => [id, node()]));
  nodes.get('chat-param-effort').value = 'high';
  nodes.get('chat-param-permission').value = 'auto';
  const { app } = fixture(async () => ({ ok: true, json: async () => ({
    meta: { id: 'history', title: 'Saved chat', agent: 'codex', model: 'saved-model', effort: null, permission: null },
    messages: [{ role: 'user', content: 'saved message' }]
  }) }), nodes);
  let rendered;
  app.renderChatMessages = messages => { rendered = messages; };
  app.updateChatModelOptions = async () => { nodes.get('chat-param-model').value = ''; };
  await app.loadChatSession('history');
  assert.equal(app.activeChatId, 'history');
  assert.equal(nodes.get('chat-param-agent').value, 'codex');
  assert.equal(nodes.get('chat-param-model').value, 'saved-model');
  assert.equal(nodes.get('chat-param-effort').value, '');
  assert.equal(nodes.get('chat-param-permission').value, '');
  assert.equal(rendered[0].content, 'saved message');
});

test('switching tabs while awaiting an answer cannot mix conversation messages', async () => {
  let calls = 0;
  const { app, notices } = fixture(async () => { calls++; });
  app.activeChatId = 'current';
  app._chatSending = true;
  await app.loadChatSession('other');
  app.resetNewChat();
  assert.equal(app.activeChatId, 'current');
  assert.equal(calls, 0);
  assert.equal(notices.length, 2);
});

test('canvas edges leave the parent bottom and enter the child top, including zoom offsets', () => {
  let paths;
  const svg = { innerHTML: '', querySelector: () => null, insertAdjacentHTML: (_position, html) => { paths = html; }, querySelectorAll: () => [] };
  const stage = { getBoundingClientRect: () => ({ left: 100, top: 50 }) };
  const cards = {
    '.canvas-node-card[data-id="parent"]': { getBoundingClientRect: () => ({ left: 120, top: 60, bottom: 110, width: 100 }) },
    '.canvas-node-card[data-id="child"]': { getBoundingClientRect: () => ({ left: 220, top: 210, bottom: 260, width: 100 }) }
  };
  const { app } = fixture(null, new Map([['canvas-svg-layer', svg], ['canvas-stage', stage]]), { querySelector: selector => cards[selector] });
  app.canvasLayout = { parentsMap: { child: ['parent'] } };
  app.canvasZoom = 0.5;
  app.renderCanvasEdges();
  assert.match(paths, /d="M 140 120 C 140 220, 340 220, 340 320"/);
  assert.match(paths, /data-parent="parent" data-child="child"/);
});
