import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml } from '../public/js/utils.js';
import { t, initLanguage, getLanguage, setLanguage, onLanguageChange, applyTranslations } from '../public/js/i18n.js';
import { SettingsStore } from '../lib/settings-store.js';
import { ChatStore } from '../lib/chat-store.js';
import { createServer } from '../server.js';

const htmlPath = new URL('../public/index.html', import.meta.url);
const cssPath = new URL('../public/css/style.css', import.meta.url);
const appJsPath = new URL('../public/js/app.js', import.meta.url);

function makeNode(id = '') {
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    hidden: false,
    scrollTop: 0,
    style: {},
    dataset: {},
    attributes: {},
    classList: {
      add(...names) { names.forEach(n => classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
          return classes.has(name);
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
      contains(name) { return classes.has(name); }
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key]; },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    async click() {
      if (typeof this.onclick === 'function') await this.onclick({ target: this, currentTarget: this });
      for (const fn of listeners.get('click') || []) {
        await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
}

function createAppFixture({ fetchFn = async () => ({ ok: true, json: async () => ({}) }), storage = {}, extraDoc = {} } = {}) {
  const source = fs.readFileSync(appJsPath, 'utf8');
  const nodes = new Map([
    'panel-tasks',
    'panel-chat',
    'tab-workspace-tasks',
    'tab-workspace-chat',
    'tab-tasks-badge',
    'tab-chat-status',
    'chat-workdir-badge',
    'chat-current-title',
    'chat-meta-info',
    'chat-messages-container',
    'chat-history-container',
    'chat-list-loading',
    'chat-list-empty',
    'chat-status-indicator',
    'btn-chat-new',
    'btn-chat-stop',
    'input-chat-content',
    'chat-param-agent',
    'chat-param-model',
    'chat-param-effort',
    'chat-param-permission',
    'task-drawer',
    'drawer-backdrop',
    'drawer-body',
    'sidebar-dir-list',
    'sidebar-dir-count',
    'sidebar-current-path',
    'app-sidebar',
    'sidebar-backdrop',
    'tasks-grid',
    'tasks-grid-wrap',
    'tasks-table-container',
    'tasks-table-body',
    'tasks-canvas-container',
    'canvas-viewport',
    'canvas-toolbar-hint',
    'btn-canvas-compact',
    'btn-canvas-auto-arrange',
    'empty-state'
  ].map(id => [id, makeNode(id)]));

  nodes.get('tab-workspace-tasks').dataset.workspaceTab = 'tasks';
  nodes.get('tab-workspace-chat').dataset.workspaceTab = 'chat';

  const sidebarScroll = makeNode('chat-sidebar-scroll');
  const store = { ...storage };
  const notices = [];

  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, {
    document: {
      getElementById: id => nodes.get(id) || null,
      querySelector: selector => (selector === '.chat-sidebar-scroll' ? sidebarScroll : null),
      querySelectorAll: selector => {
        if (selector === '.workspace-tab-btn') return [nodes.get('tab-workspace-tasks'), nodes.get('tab-workspace-chat')];
        return [];
      },
      addEventListener() {},
      documentElement: { setAttribute() {} },
      body: { setAttribute() {} },
      ...extraDoc
    },
    window: { addEventListener() {} },
    localStorage: {
      getItem: key => (key in store ? store[key] : null),
      setItem: (key, val) => { store[key] = String(val); }
    },
    SSEClient: class { connect() {} },
    formatLocalDate,
    formatRelativeTime,
    formatDateTime,
    escapeHtml,
    renderMarkdown: s => s,
    copyToClipboard: async () => true,
    showToast: msg => notices.push(msg),
    debounce: fn => fn,
    t,
    initLanguage,
    getLanguage,
    setLanguage,
    onLanguageChange,
    applyTranslations,
    fetch: fetchFn,
    confirm: () => true,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout
  });

  App.prototype.init = () => {};
  const app = new App();
  return { app, nodes, sidebarScroll, store, notices };
}

describe('Bottom Dual-Tab Workspace Layout & Sync Tests', () => {
  test('HTML embeds #panel-tasks and #panel-chat in .app-main with bottom tablist and removes chat-drawer', () => {
    const html = fs.readFileSync(htmlPath, 'utf8');

    // Top header no longer has btn-open-chat and chat-drawer overlay is gone
    assert.doesNotMatch(html, /id="btn-open-chat"/);
    assert.doesNotMatch(html, /id="chat-drawer"/);
    assert.doesNotMatch(html, /id="chat-drawer-close-btn"/);

    // Left sidebar remains intact
    assert.match(html, /<aside id="app-sidebar" class="app-sidebar">/);

    // Main workspace contains panels + bottom fixed tab bar
    assert.match(html, /<main class="app-main">/);
    assert.match(html, /class="workspace-panels"/);
    assert.match(html, /<section id="panel-tasks" class="workspace-panel workspace-panel-tasks active" role="tabpanel" aria-labelledby="tab-workspace-tasks">/);
    assert.match(html, /<section id="panel-chat" class="workspace-panel workspace-panel-chat" role="tabpanel" aria-labelledby="tab-workspace-chat"/);
    assert.match(html, /class="bottom-workspace-tabs" role="tablist"/);
    assert.match(html, /id="tab-workspace-tasks"[^>]*role="tab"[^>]*aria-controls="panel-tasks"[^>]*data-workspace-tab="tasks"/);
    assert.match(html, /id="tab-workspace-chat"[^>]*role="tab"[^>]*aria-controls="panel-chat"[^>]*data-workspace-tab="chat"/);
    assert.match(html, /id="tab-tasks-badge"/);
    assert.match(html, /id="tab-chat-status"/);
    assert.match(html, /id="chat-workdir-badge"/);
  });

  test('CSS configures vertical flex .app-main, fixed bottom tabs, embedded chat workspace, and mobile rules', () => {
    const css = fs.readFileSync(cssPath, 'utf8');

    assert.doesNotMatch(css, /\.chat-drawer\b/);
    assert.match(css, /\.app-main\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;/s);
    assert.match(css, /\.workspace-panels\s*\{[^}]*flex:\s*1;/s);
    assert.match(css, /\.workspace-panel\.active\s*\{[^}]*display:\s*flex;/s);
    assert.match(css, /\.bottom-workspace-tabs\s*\{[^}]*border-top:\s*1px solid var\(--border-color\);/s);
    assert.match(css, /\.workspace-tab-btn\.active\s*\{/);
    assert.match(css, /\.workspace-tab-badge\.is-running::before\s*\{/);
    assert.match(css, /\.chat-panel-header\s*\{/);
    assert.match(css, /\.canvas-container\s*\{[^}]*flex:\s*1 1 0%;/s);
  });

  test('bottom tab switching persists selection, preserves draft/canvas/scroll state, and defers hidden canvas layout', async () => {
    let agentCalls = 0;
    let chatCalls = 0;
    const { app, nodes, sidebarScroll, store } = createAppFixture({
      storage: { afe_workspace_tab: 'tasks' },
      fetchFn: async (url) => {
        if (url === '/api/agents') {
          agentCalls++;
          return { ok: true, json: async () => ({ agents: [{ id: 'codex', name: 'Codex', status: 'installed' }] }) };
        }
        if (String(url).startsWith('/api/agents/')) {
          return { ok: true, json: async () => ({ models: ['gpt-6.1-sol'] }) };
        }
        if (url === '/api/chats') {
          chatCalls++;
          return { ok: true, json: async () => ({ chats: [{ id: 'chat-1', title: 'Session 1', agent: 'codex', updatedAt: '2026-11-27T00:00:00Z' }] }) };
        }
        return { ok: true, json: async () => ({}) };
      }
    });

    app.viewMode = 'canvas';
    app.canvasZoom = 1.35;
    app.canvasPan = { x: 42, y: -18 };
    let canvasRenders = 0;
    app.renderCanvasView = () => { canvasRenders++; };
    app.renderCanvasEdges = () => {};
    app.applyCanvasTransform = () => {};

    app.setupWorkspaceTabs();
    assert.equal(app.activeWorkspaceTab, 'tasks');
    assert.equal(nodes.get('panel-tasks').hidden, false);
    assert.equal(nodes.get('panel-chat').hidden, true);

    // Simulate user scrolling tasks panel and typing a chat draft later
    nodes.get('panel-tasks').scrollTop = 260;

    await nodes.get('tab-workspace-chat').click();
    assert.equal(app.activeWorkspaceTab, 'chat');
    assert.equal(store.afe_workspace_tab, 'chat');
    assert.equal(nodes.get('panel-tasks').hidden, true);
    assert.equal(nodes.get('panel-tasks').style.display, 'none');
    assert.equal(nodes.get('panel-chat').hidden, false);
    assert.equal(nodes.get('panel-chat').style.display, 'flex');
    assert.equal(nodes.get('tab-workspace-chat').getAttribute('aria-selected'), 'true');
    assert.equal(nodes.get('tab-workspace-tasks').getAttribute('aria-selected'), 'false');
    assert.equal(agentCalls, 1);
    assert.equal(chatCalls, 1);

    // User types draft and scrolls chat while on chat tab
    nodes.get('input-chat-content').value = '保留中的草稿消息';
    nodes.get('chat-messages-container').scrollTop = 410;
    sidebarScroll.scrollTop = 55;

    // A snapshot arrives while tasks panel is hidden -> layout refresh is deferred without running canvas on 0px container
    app.snapshot = { workDirectory: 'C:/repo', tasks: [{ id: 'T1', title: 'T1', status: 'Running', createdAt: new Date().toISOString() }] };
    app.filterDateStart = '';
    app.filterDateEnd = '';
    app.renderTasks();
    assert.equal(canvasRenders, 0);
    assert.equal(app._needsTaskLayoutRefresh, true);

    // Switch back to tasks: restores scrollTop, preserves chat draft, and runs deferred canvas render
    await app.switchWorkspaceTab('tasks');
    assert.equal(store.afe_workspace_tab, 'tasks');
    assert.equal(nodes.get('panel-tasks').scrollTop, 260);
    assert.equal(nodes.get('input-chat-content').value, '保留中的草稿消息');
    assert.equal(app.canvasZoom, 1.35);
    assert.deepEqual(app.canvasPan, { x: 42, y: -18 });
    assert.equal(canvasRenders, 1);
    assert.equal(app._needsTaskLayoutRefresh, false);

    // Switch back to chat: restores message & sidebar scroll positions without wiping draft
    await app.switchWorkspaceTab('chat');
    assert.equal(nodes.get('input-chat-content').value, '保留中的草稿消息');
    assert.equal(nodes.get('chat-messages-container').scrollTop, 410);
    assert.equal(sidebarScroll.scrollTop, 55);
  });

  test('bottom tab badges reflect running tasks count and chat sending indicator', () => {
    const { app, nodes } = createAppFixture();

    app.snapshot = {
      tasks: [
        { id: '1', status: 'Running', archived: false },
        { id: '2', status: 'Running', archived: false },
        { id: '3', status: 'Waiting', archived: false },
        { id: '4', status: 'Running', archived: true }
      ]
    };
    app._chatSending = true;
    app.updateWorkspaceTabStatus();

    assert.equal(nodes.get('tab-tasks-badge').textContent, '2');
    assert.equal(nodes.get('tab-tasks-badge').classList.contains('is-running'), true);
    assert.equal(nodes.get('tab-tasks-badge').style.display, 'inline-flex');
    assert.equal(nodes.get('tab-chat-status').style.display, 'inline-flex');

    app.snapshot.tasks = [{ id: '3', status: 'Completed', archived: false }];
    app._chatSending = false;
    app.updateWorkspaceTabStatus();

    assert.equal(nodes.get('tab-tasks-badge').textContent, '1');
    assert.equal(nodes.get('tab-tasks-badge').classList.contains('is-running'), false);
    assert.equal(nodes.get('tab-chat-status').style.display, 'none');
  });

  test('switching directory in left sidebar resets active chat and refreshes loadChatHistory()', async () => {
    const chatsByDir = {
      'C:\\ws\\alpha': [{ id: 'chat-a1', title: 'Alpha Chat', agent: 'codex', updatedAt: '2026-11-27T01:00:00Z' }],
      'C:\\ws\\beta': [{ id: 'chat-b1', title: 'Beta Chat', agent: 'antigravity', updatedAt: '2026-11-27T02:00:00Z' }]
    };
    let activeDir = 'C:\\ws\\alpha';
    const fetchedUrls = [];

    const { app, nodes } = createAppFixture({
      fetchFn: async (url, options = {}) => {
        fetchedUrls.push(url);
        if (url === '/api/directories/switch') {
          const body = JSON.parse(options.body);
          activeDir = body.directory;
          return {
            ok: true,
            json: async () => ({
              current: activeDir,
              directories: [
                { path: 'C:\\ws\\alpha', name: 'Alpha', alias: 'Alpha', exists: true },
                { path: 'C:\\ws\\beta', name: 'Beta', alias: 'BetaProj', exists: true }
              ],
              snapshot: { workDirectory: activeDir, tasks: [] }
            })
          };
        }
        if (url === '/api/chains') return { ok: true, json: async () => ({ chains: [] }) };
        if (url === '/api/tags') return { ok: true, json: async () => ({ tags: [] }) };
        if (url === '/api/chats') return { ok: true, json: async () => ({ chats: chatsByDir[activeDir] || [] }) };
        return { ok: true, json: async () => ({}) };
      }
    });

    app.currentDirectory = 'C:\\ws\\alpha';
    app.directories = [
      { path: 'C:\\ws\\alpha', name: 'Alpha', alias: 'Alpha', exists: true },
      { path: 'C:\\ws\\beta', name: 'Beta', alias: 'BetaProj', exists: true }
    ];
    app.activeChatId = 'chat-a1';
    app.activeChatMeta = { id: 'chat-a1', title: 'Alpha Chat' };
    app.chatSessions = chatsByDir['C:\\ws\\alpha'];

    await app.switchDirectory('C:\\ws\\beta');

    assert.equal(app.currentDirectory, 'C:\\ws\\beta');
    assert.equal(app.activeChatId, null);
    assert.equal(app.activeChatMeta, null);
    assert.deepEqual(Array.from(app.chatSessions, c => c.id), ['chat-b1']);
    assert.ok(nodes.get('chat-history-container').innerHTML.includes('Beta Chat'));
    assert.ok(!nodes.get('chat-history-container').innerHTML.includes('Alpha Chat'));
    assert.equal(nodes.get('chat-workdir-badge').textContent, '📁 BetaProj');
    assert.ok(fetchedUrls.includes('/api/chats'));
  });

  test('task detail source conversation button closes task drawer and opens chat tab with session', async () => {
    const loadedSessions = [];
    const { app, nodes } = createAppFixture({
      fetchFn: async (url) => {
        if (url === '/api/agents') return { ok: true, json: async () => ({ agents: [{ id: 'codex', name: 'Codex', status: 'installed' }] }) };
        if (String(url).startsWith('/api/agents/')) return { ok: true, json: async () => ({ models: [] }) };
        if (url === '/api/chats') return { ok: true, json: async () => ({ chats: [{ id: 'chat-src-1', title: 'Origin', agent: 'codex', updatedAt: '2026-11-27T00:00:00Z' }] }) };
        if (url === '/api/chats/chat-src-1') {
          loadedSessions.push('chat-src-1');
          return { ok: true, json: async () => ({ meta: { id: 'chat-src-1', title: 'Origin', agent: 'codex', updatedAt: '2026-11-27T00:00:00Z' }, messages: [{ role: 'user', content: 'hi' }] }) };
        }
        return { ok: true, json: async () => ({}) };
      }
    });

    const btn = makeNode('btn-open-task-chat');
    btn.dataset.chatId = 'chat-src-1';
    nodes.get('drawer-body').querySelectorAll = sel => (sel === '.btn-open-task-chat' ? [btn] : []);
    nodes.get('task-drawer').classList.add('open');
    nodes.get('drawer-backdrop').classList.add('open');

    app.activeTask = {
      task: {
        id: 'task-01',
        title: 'Task 01',
        status: 'Waiting',
        source: 'codex',
        conversationId: 'chat-src-1',
        createdAt: '2026-11-27T00:00:00Z'
      }
    };
    app.renderDrawerContent('overview');
    await btn.click();

    assert.equal(app.activeTask, null);
    assert.equal(nodes.get('task-drawer').classList.contains('open'), false);
    assert.equal(nodes.get('drawer-backdrop').classList.contains('open'), false);
    assert.equal(app.activeWorkspaceTab, 'chat');
    assert.equal(nodes.get('panel-chat').hidden, false);
    assert.deepEqual(loadedSessions, ['chat-src-1']);
    assert.equal(app.activeChatId, 'chat-src-1');
  });

  test('i18n exposes bilingual labels for bottom tabs and embedded chat panel', () => {
    setLanguage('zh');
    assert.equal(t('workspace.tabTasks'), '任务卡片');
    assert.equal(t('workspace.tabChat'), '聊天');
    assert.equal(t('workspace.chatRunning'), '进行中');

    setLanguage('en');
    assert.equal(t('workspace.tabTasks'), 'Task Cards');
    assert.equal(t('workspace.tabChat'), 'Chat');
    assert.equal(t('workspace.chatRunning'), 'Running');

    setLanguage('zh');
  });

  test('HTTP backend isolates chat history per active work directory when switching via API', async (tObj) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bottom-tabs-dir-sync-'));
    const dirA = path.join(root, 'proj-a');
    const dirB = path.join(root, 'proj-b');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(path.join(dirA, 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'tasks'), { recursive: true });

    const settingsStore = new SettingsStore(path.join(dataDir, 'settings.json'));
    settingsStore.save({ workDirectory: dirA, accessPassword: 'pw' });

    const chatStore = new ChatStore();
    chatStore.create(dirA, { title: 'Dir A Session' });
    chatStore.create(dirB, { title: 'Dir B Session' });

    const server = createServer({ port: 0, workDir: dirA, dataDir, silent: true });
    await server.startPromise;
    tObj.after(async () => {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${server.server.address().port}`;
    const listA = await fetch(`${base}/api/chats`).then(r => r.json());
    assert.deepEqual(listA.chats.map(c => c.title), ['Dir A Session']);

    const switched = await fetch(`${base}/api/directories/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: dirB })
    }).then(r => r.json());
    assert.equal(switched.current, dirB);

    const listB = await fetch(`${base}/api/chats`).then(r => r.json());
    assert.deepEqual(listB.chats.map(c => c.title), ['Dir B Session']);
  });

  test('saved chat tab restores on startup and addDirectory/removeDirectory sync chat state', async () => {
    let currentDir = 'C:\\ws\\one';
    let chatLoads = 0;
    const { app, nodes } = createAppFixture({
      storage: { afe_workspace_tab: 'chat' },
      fetchFn: async (url, options = {}) => {
        if (url === '/api/directories/add') {
          currentDir = JSON.parse(options.body).directory;
          return {
            ok: true,
            json: async () => ({
              current: currentDir,
              directories: [
                { path: 'C:\\ws\\one', name: 'one', exists: true },
                { path: currentDir, name: 'two', alias: 'Two', exists: true }
              ],
              snapshot: { workDirectory: currentDir, tasks: [] }
            })
          };
        }
        if (url === '/api/directories/remove') {
          currentDir = 'C:\\ws\\one';
          return {
            ok: true,
            json: async () => ({
              current: currentDir,
              directories: [{ path: 'C:\\ws\\one', name: 'one', exists: true }],
              snapshot: { workDirectory: currentDir, tasks: [] }
            })
          };
        }
        if (url === '/api/chains') return { ok: true, json: async () => ({ chains: [] }) };
        if (url === '/api/tags') return { ok: true, json: async () => ({ tags: [] }) };
        if (url === '/api/chats') {
          chatLoads++;
          return { ok: true, json: async () => ({ chats: [] }) };
        }
        return { ok: true, json: async () => ({}) };
      }
    });

    app.setupWorkspaceTabs();
    assert.equal(app.activeWorkspaceTab, 'chat');
    assert.equal(nodes.get('panel-chat').hidden, false);
    assert.equal(nodes.get('panel-tasks').hidden, true);

    app.currentDirectory = 'C:\\ws\\one';
    app.directories = [{ path: 'C:\\ws\\one', name: 'one', exists: true }];
    app.activeChatId = 'stale-chat';

    await app.addDirectory('C:\\ws\\two', 'Two');
    assert.equal(app.activeChatId, null);
    assert.equal(nodes.get('chat-workdir-badge').textContent, '📁 Two');
    assert.equal(chatLoads, 1);

    app.activeChatId = 'two-chat';
    await app.removeDirectory('C:\\ws\\two');
    assert.equal(app.currentDirectory, 'C:\\ws\\one');
    assert.equal(app.activeChatId, null);
    assert.equal(chatLoads, 2);
  });

  test('pull-to-refresh only activates on tasks tab at scrollTop 0 and ignores chat/scrolled states', async () => {
    const winListeners = new Map();
    const pullBar = makeNode('pull-refresh-bar');
    const source = fs.readFileSync(appJsPath, 'utf8');
    const panelTasks = makeNode('panel-tasks');
    const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, {
      document: {
        getElementById: id => (id === 'pull-refresh-bar' ? pullBar : (id === 'panel-tasks' ? panelTasks : null)),
        querySelectorAll: () => [],
        addEventListener() {}
      },
      window: {
        scrollY: 0,
        addEventListener(type, fn) {
          winListeners.set(type, fn);
        }
      },
      localStorage: { getItem: () => null },
      SSEClient: class { connect() {} },
      formatLocalDate,
      formatRelativeTime,
      formatDateTime,
      escapeHtml,
      t,
      initLanguage,
      getLanguage,
      setLanguage,
      onLanguageChange,
      applyTranslations,
      debounce: fn => fn,
      setTimeout: fn => { fn(); return 0; }
    });
    App.prototype.init = () => {};
    const app = new App();
    let refreshes = 0;
    app.triggerManualRefresh = async () => { refreshes++; };
    app.setupPullToRefresh();

    const swipe = async (target = { closest: () => null }) => {
      winListeners.get('touchstart')({ touches: [{ pageY: 100 }], target });
      winListeners.get('touchmove')({ touches: [{ pageY: 200 }] });
      await winListeners.get('touchend')();
    };

    // Blocked when on chat tab
    app.activeWorkspaceTab = 'chat';
    await swipe();
    assert.equal(refreshes, 0);

    // Blocked when tasks panel is scrolled down
    app.activeWorkspaceTab = 'tasks';
    panelTasks.scrollTop = 120;
    await swipe();
    assert.equal(refreshes, 0);

    // Allowed when on tasks tab at top
    panelTasks.scrollTop = 0;
    await swipe();
    assert.equal(refreshes, 1);
  });

  test('merged canvas mode toolbar switches between table (left of serpentine) and flow layouts', () => {
    const modeButtons = ['table', 'serpentine', 'fan', 'layered', 'freeform'].map(m => {
      const btn = makeNode(`mode-${m}`);
      btn.dataset.layoutMode = m;
      return btn;
    });
    const { app, nodes, store } = createAppFixture({
      storage: { atb_view_mode: 'grid' },
      extraDoc: {
        querySelectorAll: selector => {
          if (selector === '.canvas-mode-btn') return modeButtons;
          return [];
        }
      }
    });

    // Legacy 'grid' maps cleanly to 'canvas'
    assert.equal(app.viewMode, 'canvas');

    let canvasRenderCount = 0;
    app.renderCanvasView = () => {
      canvasRenderCount++;
      app.syncCanvasToolbarUI();
    };
    app.snapshot = {
      workDirectory: 'C:/repo',
      tasks: [{ id: 'T-1', title: 'Task 1', status: 'Waiting', source: 'codex', createdAt: new Date().toISOString() }]
    };
    app.filterDateStart = '';
    app.filterDateEnd = '';

    // Switch to merged 'table' mode
    app.setCanvasLayoutMode('table');
    assert.equal(app.viewMode, 'table');
    assert.equal(store.atb_view_mode, 'table');
    assert.equal(nodes.get('tasks-canvas-container').style.display, 'flex');
    assert.equal(nodes.get('tasks-canvas-container').classList.contains('is-table-mode'), true);
    assert.equal(nodes.get('tasks-table-container').style.display, 'block');
    assert.equal(nodes.get('canvas-viewport').style.display, 'none');
    assert.equal(nodes.get('btn-canvas-compact').style.display, 'none');
    assert.equal(modeButtons[0].classList.contains('active'), true);
    assert.equal(modeButtons[1].classList.contains('active'), false);
    assert.ok(nodes.get('tasks-table-body').innerHTML.includes('T-1'));

    // Switch to 'fan' layout mode
    app.setCanvasLayoutMode('fan');
    assert.equal(app.viewMode, 'canvas');
    assert.equal(app.canvasLayoutMode, 'fan');
    assert.equal(store.atb_view_mode, 'canvas');
    assert.equal(store.atb_canvas_layout_mode, 'fan');
    assert.equal(nodes.get('tasks-canvas-container').classList.contains('is-table-mode'), false);
    assert.equal(nodes.get('tasks-table-container').style.display, 'none');
    assert.equal(nodes.get('canvas-viewport').style.display, '');
    assert.equal(nodes.get('btn-canvas-compact').style.display, '');
    assert.equal(modeButtons[0].classList.contains('active'), false);
    assert.equal(modeButtons[2].classList.contains('active'), true);
    assert.equal(canvasRenderCount, 1);
  });

  test('drawer defaults active tab to feedback in HTML and openTaskDetail opens feedback tab with summary', async () => {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');
    assert.match(html, /class="drawer-tab active"\s+data-tab="feedback"/);
    assert.match(html, /class="drawer-tab"\s+data-tab="overview"/);
    assert.match(css, /\.task-feedback-footer/);
    assert.match(css, /\.cool-progress-track/);
    assert.match(css, /\.cool-progress-fill/);
    assert.match(css, /\.cool-progress-segments/);
    assert.match(css, /\.drawer-feedback-summary/);

    const drawerTabs = ['overview', 'exec', 'feedback', 'taskdoc', 'command', 'parameters', 'raw'].map(tab => {
      const btn = makeNode(`drawer-tab-${tab}`);
      btn.dataset.tab = tab;
      if (tab === 'overview') btn.classList.add('active');
      return btn;
    });
    const extraIds = {
      'drawer-task-id': makeNode('drawer-task-id'),
      'drawer-task-title': makeNode('drawer-task-title')
    };

    const { app, nodes } = createAppFixture({
      fetchFn: async (url) => {
        if (url === '/api/tasks/T-FB') {
          return {
            ok: true,
            json: async () => ({
              task: {
                id: 'T-FB',
                title: 'Feedback Default Demo',
                status: 'Running',
                source: 'codex',
                totalStages: 4,
                completedStages: 2,
                lastProgress: 'PROGRESS: phase 2 implemented',
                feedbackDoc: 'tasks/T-FB.feedback.md'
              },
              feedbackDocContent: '# Feedback\nPROGRESS: phase 2 implemented\n'
            })
          };
        }
        return { ok: true, json: async () => ({}) };
      },
      extraDoc: {
        getElementById: id => nodes.get(id) || extraIds[id] || null,
        querySelectorAll: selector => (selector === '.drawer-tab' ? drawerTabs : [])
      }
    });

    await app.openTaskDetail('T-FB');
    assert.equal(drawerTabs.find(b => b.dataset.tab === 'feedback').classList.contains('active'), true);
    assert.equal(drawerTabs.find(b => b.dataset.tab === 'overview').classList.contains('active'), false);
    assert.equal(nodes.get('task-drawer').classList.contains('open'), true);
    assert.equal(extraIds['drawer-task-id'].textContent, 'T-FB');
    const drawerBodyHtml = nodes.get('drawer-body').innerHTML;
    assert.match(drawerBodyHtml, /drawer-feedback-summary/);
    assert.match(drawerBodyHtml, /2\/4/);
    assert.match(drawerBodyHtml, /50%/);
    assert.match(drawerBodyHtml, /phase 2 implemented/);
  });

  test('canvas nodes, task cards, and table rows render sleek feedback progress footer and segmented bar', () => {
    const { app } = createAppFixture();
    app.layoutStore = null;

    const runningTask = {
      id: 'T-RUN',
      title: 'Running Task',
      status: 'Running',
      source: 'codex',
      totalStages: 4,
      completedStages: 2,
      lastProgress: 'PROGRESS: building UI module',
      progress: '运行中',
      createdAt: new Date().toISOString()
    };
    const indeterminateTask = {
      id: 'T-IND',
      title: 'Live Task',
      status: 'Running',
      source: 'agy',
      totalStages: 4,
      completedStages: 0,
      progress: '运行中',
      createdAt: new Date().toISOString()
    };
    const completedTask = {
      id: 'T-DONE',
      title: 'Done Task',
      status: 'Completed',
      source: 'codex',
      totalStages: 3,
      completedStages: 3,
      lastProgress: 'PROGRESS: 3/3 all verified',
      progress: '已完成',
      createdAt: new Date().toISOString()
    };

    const canvasHtml = app.renderCanvasNodeCardHtml(runningTask, {});
    assert.match(canvasHtml, /class="task-feedback-footer is-canvas tone-running"/);
    assert.match(canvasHtml, /building UI module/);
    assert.match(canvasHtml, /2\/4 · 50%/);
    assert.match(canvasHtml, /style="width: 50%"/);
    assert.equal((canvasHtml.match(/class="cool-progress-segment(?="| )/g) || []).length, 4);
    assert.ok(canvasHtml.indexOf('task-feedback-footer') > canvasHtml.indexOf('canvas-node-actions'));

    const indHtml = app.renderCanvasNodeCardHtml(indeterminateTask, {});
    assert.match(indHtml, /cool-progress-track is-indeterminate is-segmented/);

    const cardHtml = app.renderTaskCardHtml(completedTask);
    assert.doesNotMatch(cardHtml, /class="task-progress-box"/);
    assert.match(cardHtml, /class="task-feedback-footer is-card tone-completed"/);
    assert.match(cardHtml, /style="width: 100%"/);
    assert.ok(cardHtml.indexOf('task-feedback-footer') > cardHtml.indexOf('task-card-footer'));

    const rowHtml = app.renderTaskTableRowHtml(runningTask);
    assert.match(rowHtml, /class="task-feedback-footer is-table tone-running"/);
    assert.match(rowHtml, /2\/4 · 50%/);
  });

  test('HTML/CSS include model pills, live CLI trace, and interactive CLI confirm modal', () => {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');
    assert.match(html, /id="agent-model-pills"/);
    assert.match(html, /id="agent-model-hint"/);
    assert.match(html, /id="modal-cli-confirm"/);
    assert.match(html, /id="cli-confirm-command"/);
    assert.match(html, /id="cli-confirm-actions"/);
    assert.match(css, /\.agent-model-pill\.active/);
    assert.match(css, /\.chat-live-trace/);
    assert.match(css, /\.cli-confirm-box/);
  });

  test('sendChatMessage confirms auto risk, renders live SSE trace/deltas, and posts mid-turn confirm response', async () => {
    const requests = [];
    const createdNodes = [];
    const miniNode = () => {
      const n = makeNode('dyn');
      const kids = [];
      n.appendChild = (child) => { kids.push(child); return child; };
      n.remove = () => {};
      n.querySelectorAll = () => [];
      n.querySelector = (sel) => {
        if (!n._subs) {
          n._subs = {
            '.chat-live-trace': miniNode(),
            '.chat-trace-dot': miniNode(),
            '.chat-trace-heading': miniNode(),
            '.chat-trace-count': miniNode(),
            '.chat-trace-list': miniNode(),
            '.chat-live-answer': miniNode(),
            '.chat-live-card-slot': miniNode(),
            '.chat-bubble-meta': miniNode()
          };
        }
        return n._subs[sel] || null;
      };
      return n;
    };

    const encoder = new TextEncoder();
    const ssePayloads = [
      `event: chunk\ndata: ${JSON.stringify({ kind: 'thought', itemId: 't1', text: '正在分析问题' })}\n\n`,
      `event: chunk\ndata: ${JSON.stringify({ kind: 'tool', itemId: 'c1', title: '执行命令: ls', status: 'active' })}\n\n`,
      `event: confirm\ndata: ${JSON.stringify({ confirmId: 'cfm-1', kind: 'command', title: '确认执行 ls', command: 'ls' })}\n\n`,
      `event: chunk\ndata: ${JSON.stringify({ kind: 'delta', itemId: 'a1', text: '流式最终答复' })}\n\n`,
      `event: result\ndata: ${JSON.stringify({ success: true, assistantMessage: { content: '流式最终答复' }, contextMode: 'native' })}\n\n`
    ];

    const { app, nodes } = createAppFixture({
      extraDoc: {
        createElement: () => {
          const el = miniNode();
          createdNodes.push(el);
          return el;
        }
      },
      fetchFn: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, headers: init.headers || {}, body });
        if (url === '/api/chats/c-live/messages') {
          let idx = 0;
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
            body: {
              getReader: () => ({
                read: async () => {
                  if (idx < ssePayloads.length) {
                    return { done: false, value: encoder.encode(ssePayloads[idx++]) };
                  }
                  return { done: true, value: undefined };
                }
              })
            }
          };
        }
        if (url === '/api/chats/c-live/confirm') {
          return { ok: true, status: 200, json: async () => ({ success: true }) };
        }
        if (url === '/api/chats') {
          return { ok: true, status: 200, json: async () => ({ chats: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });

    const containerEl = miniNode();
    nodes.set('chat-messages-container', containerEl);
    nodes.get('input-chat-content').focus = () => {};
    app.activeChatId = 'c-live';
    app.settings = { allowAutoApprovalDefault: false };
    nodes.get('input-chat-content').value = '请执行并回复';
    nodes.get('chat-param-agent').value = 'codex';
    nodes.get('chat-param-permission').value = 'auto';

    const confirmCalls = [];
    app.showCliConfirmDialog = async (payload) => {
      confirmCalls.push(payload);
      if (payload.kind === 'risk') return { decision: 'auto', choice: 'auto' };
      return { decision: 'acceptForSession', choice: 'acceptForSession' };
    };

    await app.sendChatMessage();

    assert.equal(confirmCalls.length, 2);
    assert.equal(confirmCalls[0].kind, 'risk');
    assert.equal(confirmCalls[1].command, 'ls');

    const msgReq = requests.find(r => r.url === '/api/chats/c-live/messages');
    assert.ok(msgReq);
    assert.equal(msgReq.headers.Accept, 'text/event-stream');
    assert.equal(msgReq.body.riskConfirmed, true);

    const cfmReq = requests.find(r => r.url === '/api/chats/c-live/confirm');
    assert.ok(cfmReq);
    assert.equal(cfmReq.body.confirmId, 'cfm-1');
    assert.equal(cfmReq.body.decision, 'acceptForSession');

    const streamBubble = createdNodes.find(n => n._subs && n._subs['.chat-live-answer'].innerHTML === '流式最终答复');
    assert.ok(streamBubble);
    assert.equal(streamBubble._subs['.chat-trace-dot'].classList.contains('done'), true);
    assert.equal(nodes.get('input-chat-content').value, '');
  });

  test('setupChatPanel sends on Enter, preserves Shift+Enter/IME newlines, and clears input immediately', async () => {
    const keydownListeners = [];
    const { app, nodes } = createAppFixture({
      extraDoc: {
        createElement: () => makeNode('dyn')
      },
      fetchFn: async (url) => {
        if (url === '/api/chats/c-enter/messages') {
          return { ok: true, status: 200, json: async () => ({ success: true, assistantMessage: { content: 'ok' } }) };
        }
        return { ok: true, status: 200, json: async () => ({ chats: [] }) };
      }
    });

    const inputEl = nodes.get('input-chat-content');
    inputEl.focus = () => {};
    inputEl.addEventListener = (type, fn) => {
      if (type === 'keydown') keydownListeners.push(fn);
    };
    nodes.get('chat-messages-container').appendChild = () => {};
    const sendBtn = makeNode('btn-chat-send');
    sendBtn.disabled = false;
    nodes.set('btn-chat-send', sendBtn);
    app.activeChatId = 'c-enter';

    app.setupChatPanel();
    assert.equal(keydownListeners.length, 1);
    const onKeyDown = keydownListeners[0];

    // Shift+Enter inserts newline without sending
    let prevented = false;
    inputEl.value = '第一行';
    onKeyDown({ key: 'Enter', shiftKey: true, isComposing: false, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(inputEl.value, '第一行');

    // IME composing Enter does not send
    onKeyDown({ key: 'Enter', shiftKey: false, isComposing: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(inputEl.value, '第一行');

    // Plain Enter prevents newline, triggers send button, and clears input immediately
    let observedValueBeforeFetch = null;
    const origSend = app.sendChatMessage.bind(app);
    app.sendChatMessage = async () => {
      const p = origSend();
      observedValueBeforeFetch = inputEl.value;
      return p;
    };
    let sendPromise;
    sendBtn.onclick = () => { sendPromise = app.sendChatMessage(); };
    onKeyDown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(observedValueBeforeFetch, '');
    assert.equal(inputEl.value, '');
    await sendPromise;
    assert.equal(inputEl.value, '');
  });

  test('renderChatMessages restores collapsed Antigravity-style trace & token usage and settings exposes timeout input', () => {
    const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="cfg-chat-timeout"/);

    const { app, nodes } = createAppFixture();
    const msgContainer = makeNode('chat-messages-container');
    nodes.set('chat-messages-container', msgContainer);
    app.renderChatMessages([
      { role: 'user', content: '测试问题', time: new Date().toISOString() },
      {
        role: 'assistant',
        content: '最终回答内容',
        time: new Date().toISOString(),
        trace: {
          agent: 'antigravity',
          durationMs: 12000,
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          steps: [
            { kind: 'thought', text: '分析上下文', status: 'done' },
            { kind: 'tool', title: 'run_command', status: 'done', detail: 'ok' }
          ]
        }
      }
    ]);
    assert.match(msgContainer.innerHTML, /class="chat-live-trace chat-history-trace"/);
    assert.doesNotMatch(msgContainer.innerHTML, /<details class="chat-live-trace chat-history-trace" open/);
    assert.match(msgContainer.innerHTML, /(?:耗时 12s|Worked for 12s)/);
    assert.match(msgContainer.innerHTML, /2\/2/);
    assert.match(msgContainer.innerHTML, /run_command/);
    assert.match(msgContainer.innerHTML, /1,200/);
    assert.match(msgContainer.innerHTML, /最终回答内容/);
  });
});
