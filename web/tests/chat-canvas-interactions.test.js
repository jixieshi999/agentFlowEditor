import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const store = new SettingsStore(path.join(os.tmpdir(), `afe-unused-settings-${process.pid}.json`));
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

test('canvas edges route horizontally (LTR, RTL) and draw U-turn arcs at serpentine row wraps', () => {
  let paths;
  const svg = { innerHTML: '', style: {}, querySelector: () => null, insertAdjacentHTML: (_position, html) => { paths = html; }, querySelectorAll: () => [] };
  const stage = { getBoundingClientRect: () => ({ left: 0, top: 0 }), scrollWidth: 800, scrollHeight: 400 };
  const cards = {
    '.canvas-node-card[data-id="T1"]': { dataset: { band: '0', dir: 'ltr' }, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 100, width: 200, height: 100 }) },
    '.canvas-node-card[data-id="T2"]': { dataset: { band: '0', dir: 'ltr' }, getBoundingClientRect: () => ({ left: 240, top: 0, bottom: 100, width: 200, height: 100 }) },
    '.canvas-node-card[data-id="T3"]': { dataset: { band: '1', dir: 'rtl' }, getBoundingClientRect: () => ({ left: 240, top: 150, bottom: 250, width: 200, height: 100 }) },
    '.canvas-node-card[data-id="T4"]': { dataset: { band: '1', dir: 'rtl' }, getBoundingClientRect: () => ({ left: 0, top: 150, bottom: 250, width: 200, height: 100 }) }
  };
  const { app } = fixture(null, new Map([['canvas-svg-layer', svg], ['canvas-stage', stage]]), { querySelector: selector => cards[selector] });
  app.canvasLayout = { parentsMap: { T2: ['T1'], T3: ['T2'], T4: ['T3'] } };
  app.canvasZoom = 1.0;
  app.renderCanvasEdges();

  // T1 -> T2: left-to-right horizontal (right-mid 200,50 -> left-mid 240,50)
  assert.match(paths, /d="M 200 50 C 224 50, 216 50, 240 50" data-parent="T1" data-child="T2"/);
  // T2 -> T3: right-side S-turn U-arc (right-mid 440,50 -> right-mid 440,200 with +32 swing)
  assert.match(paths, /d="M 440 50 C 472 50, 472 200, 440 200" data-parent="T2" data-child="T3"/);
  // T3 -> T4: right-to-left horizontal (left-mid 240,200 -> right-mid 200,200)
  assert.match(paths, /d="M 240 200 C 216 200, 224 200, 200 200" data-parent="T3" data-child="T4"/);
});

test('serpentine and fan-out layout compute separate clusters and isolated pool on filtered tasks', () => {
  const { app } = fixture(null);
  const tasks = [
    { id: 'A', title: 'A', status: 'Waiting' },
    { id: 'B', title: 'B', status: 'Running' },
    { id: 'C', title: 'C', status: 'Waiting' },
    { id: 'D', title: 'D', status: 'Waiting' },
    { id: 'E', title: 'E', status: 'Waiting' },
    { id: 'ISO', title: 'Iso', status: 'Waiting' }
  ];
  const parentsMap = { B: ['A'], C: ['B'], D: ['C'], E: ['D'] };
  const graph = app.computeCanvasGraphLayout(tasks, parentsMap, ['A', 'B', 'C', 'D', 'E', 'ISO']);
  assert.equal(graph.clusters.length, 1);
  assert.equal(graph.isolatedTasks.length, 1);
  assert.equal(graph.isolatedTasks[0].id, 'ISO');

  const serp = app.computeSerpentineCoords(graph.clusters[0], graph.validParents, { columnsPerRow: 3, cardWidth: 200, cardHeight: 100, gapX: 40, gapY: 40 });
  const byId = Object.fromEntries(serp.nodes.map(n => [n.task.id, n]));
  assert.equal(byId.C.dir, 'ltr');
  assert.equal(byId.D.dir, 'rtl');
  assert.equal(byId.D.colIndex, byId.C.colIndex);
  assert.equal(byId.E.colIndex, 1);
});

test('initTheme syncs data-theme on both documentElement and body, and syncCanvasRenderedBounds prevents card bottom overflow', () => {
  const rootAttrs = {};
  const bodyAttrs = {};
  const fakeCards = [
    { dataset: { band: '0' }, style: { top: '0px', left: '0px' }, offsetTop: 0, offsetLeft: 0, offsetHeight: 152, offsetWidth: 256 },
    { dataset: { band: '1' }, style: { top: '160px', left: '0px' }, offsetTop: 160, offsetLeft: 0, offsetHeight: 150, offsetWidth: 256 }
  ];
  const fakeBoard = {
    style: { width: '256px', height: '128px' },
    querySelectorAll: () => fakeCards
  };
  const { app } = fixture(null, new Map(), {
    documentElement: { setAttribute: (k, v) => { rootAttrs[k] = v; } },
    body: { setAttribute: (k, v) => { bodyAttrs[k] = v; } },
    querySelectorAll: selector => selector === '#canvas-nodes-container .canvas-cluster-board' ? [fakeBoard] : [],
    querySelector: () => null
  });
  app.darkMode = true;
  app.initTheme();
  assert.equal(rootAttrs['data-theme'], 'dark');
  assert.equal(bodyAttrs['data-theme'], 'dark');

  app.syncCanvasRenderedBounds();
  // Band 1 pushed down to >= 152 + 42 = 194, plus its offsetHeight 150 => board height >= 344
  assert.equal(fakeCards[1].style.top, '194px');
  assert.equal(fakeBoard.style.height, '344px');
});

test('loadChatSession renders immediately before model refresh, resists out-of-order responses, and binds delegated click', async () => {
  const listeners = {};
  const historyNode = {
    ...node(),
    addEventListener(type, fn) { listeners[type] = fn; }
  };
  const nodes = new Map([
    ['chat-history-container', historyNode],
    ['chat-current-title', node()],
    ['chat-meta-info', node()],
    ['chat-param-agent', node()],
    ['chat-param-effort', node()],
    ['chat-param-permission', node()],
    ['chat-param-model', node()],
    ['chat-status-indicator', node()],
    ['btn-chat-new', node()]
  ]);
  let resolveSlowA;
  let resolveModelsB;
  const { app } = fixture(async (url) => {
    if (url === '/api/chats/a') {
      return await new Promise(r => { resolveSlowA = r; });
    }
    return {
      ok: true,
      json: async () => ({
        meta: { id: 'b', title: 'Session B', agent: 'codex', model: 'm-b', updatedAt: '2026-12-02T00:00:00Z' },
        messages: [{ role: 'assistant', content: 'from B' }]
      })
    };
  }, nodes);

  app.chatSessions = [
    { id: 'a', title: 'A', agent: 'codex', updatedAt: '2026-12-01T00:00:00Z' },
    { id: 'b', title: 'B', agent: 'codex', updatedAt: '2026-12-02T00:00:00Z' }
  ];
  let renderedMessages = null;
  app.renderChatMessages = (msgs) => { renderedMessages = msgs; };
  app.updateChatModelOptions = () => new Promise(r => { resolveModelsB = r; });

  app.renderChatHistory();
  assert.equal(typeof listeners.click, 'function');

  // Click outer .chat-history-item container for 'a', then quickly switch to 'b' before 'a' resolves
  listeners.click({
    target: {
      closest: (sel) => sel === '.btn-chat-select, .chat-history-item'
        ? { getAttribute: () => 'a', dataset: { id: 'a' } }
        : null
    }
  });
  const loadB = app.loadChatSession('b');
  await new Promise(r => setTimeout(r, 15));
  // Messages from B must already be rendered before slow model discovery resolves
  assert.equal(app.activeChatId, 'b');
  assert.equal(renderedMessages?.[0]?.content, 'from B');

  // Resolving stale 'a' must NOT overwrite 'b'
  resolveSlowA({
    ok: true,
    json: async () => ({
      meta: { id: 'a', title: 'Session A', agent: 'antigravity', updatedAt: '2026-12-01T00:00:00Z' },
      messages: [{ role: 'assistant', content: 'stale A' }]
    })
  });
  resolveModelsB();
  await loadB;
  assert.equal(app.activeChatId, 'b');
  assert.equal(renderedMessages?.[0]?.content, 'from B');
});

test('bindCanvasNodeEvents links cards on HTML5 dragover/drop via dataTransfer fallback and skips button dragstart', async () => {
  const makeCard = (id) => {
    const classes = new Set();
    const handlers = {};
    return {
      dataset: { id },
      handlers,
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, f) => { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c)
      },
      addEventListener: (type, fn) => { handlers[type] = fn; }
    };
  };
  const cardA = makeCard('task-a');
  const cardB = makeCard('task-b');
  const { app } = fixture(null, new Map(), {
    querySelectorAll: (sel) => sel === '.canvas-node-card' ? [cardA, cardB] : []
  });
  app.canvasLayoutMode = 'serpentine';
  const linked = [];
  app.linkCanvasTasks = async (from, to) => { linked.push([from, to]); };

  app.bindCanvasNodeEvents();

  // Dragging starting on an inner button should be prevented
  let buttonDragPrevented = false;
  cardA.handlers.dragstart({
    target: { closest: (s) => s.includes('button') ? {} : null },
    preventDefault: () => { buttonDragPrevented = true; }
  });
  assert.equal(buttonDragPrevented, true);

  // Valid dragstart sets dataTransfer, dragover prevents default, drop connects B <- A (A becomes child of B)
  const dtStore = {};
  const dataTransfer = {
    setData: (k, v) => { dtStore[k] = v; },
    getData: (k) => dtStore[k] || '',
    effectAllowed: '',
    dropEffect: ''
  };
  cardA.handlers.dragstart({ target: { closest: () => null }, dataTransfer });
  assert.equal(dtStore['text/plain'], 'task-a');
  assert.equal(cardA.classList.contains('dragging'), true);

  let overPrevented = false;
  cardB.handlers.dragover({ preventDefault: () => { overPrevented = true; }, dataTransfer });
  assert.equal(overPrevented, true);
  assert.equal(cardB.classList.contains('drag-over'), true);

  cardA.handlers.dragend();
  assert.equal(cardA.classList.contains('dragging'), false);

  let dropPrevented = false;
  await cardB.handlers.drop({ preventDefault: () => { dropPrevented = true; }, dataTransfer, altKey: false, shiftKey: false });
  assert.equal(dropPrevented, true);
  assert.deepEqual(linked, [['task-b', 'task-a']]);
});
