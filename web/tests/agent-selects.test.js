import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml } from '../public/js/utils.js';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function makeApp(agents) {
  const selects = {
    'cfg-default-agent-select': { value: 'antigravity', innerHTML: '', events: [], dispatchEvent(e) { this.events.push(e.type); } },
    'cfg-agent-default-select': { value: 'antigravity', innerHTML: '', events: [], dispatchEvent(e) { this.events.push(e.type); } }
  };
  const context = {
    document: { getElementById: id => selects[id] || null, addEventListener() {}, querySelectorAll: () => [] },
    localStorage: { getItem: () => null },
    SSEClient: class {},
    Event: class { constructor(type) { this.type = type; } },
    formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml,
    fetch: async () => ({ ok: true, json: async () => ({ agents }) }),
    showToast: () => {}
  };
  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, context);
  App.prototype.init = () => {};
  const app = new App();
  app.settings = { defaultAgent: 'antigravity' };
  return { app, selects };
}

test('设置页两个 agent 下拉框按注册表生成，包含 codebuddy', async () => {
  const { app, selects } = makeApp([
    { id: 'antigravity', name: 'Antigravity (agy)' },
    { id: 'codebuddy', name: 'CodeBuddy CLI' }
  ]);

  await app.populateAgentSelects();

  for (const key of Object.keys(selects)) {
    assert.match(selects[key].innerHTML, /value="codebuddy"/, `${key} 必须能选到 codebuddy`);
    assert.match(selects[key].innerHTML, /CodeBuddy CLI/);
    assert.equal(selects[key].value, 'antigravity', '已选中的 agent 不应被覆盖');
  }
});

test('接口失败时退回缓存列表，仍然保留 codebuddy', async () => {
  const { app, selects } = makeApp([]);
  app._cachedAgentsList = [{ id: 'codebuddy', name: 'CodeBuddy CLI' }];

  await app.populateAgentSelects();

  assert.match(selects['cfg-agent-default-select'].innerHTML, /value="codebuddy"/);
});

test('bindAgentDefaultsUI 确实调用了 populateAgentSelects（接线测试）', () => {
  const element = (id) => ({
    id, value: 'antigravity', textContent: '', innerHTML: '', disabled: false, title: '',
    options: [], selectedOptions: [], style: {}, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {}, querySelectorAll: () => [], insertAdjacentHTML() {}, dispatchEvent() {}
  });
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const context = {
    document: { getElementById: get, addEventListener() {}, querySelectorAll: () => [] },
    localStorage: { getItem: () => null },
    SSEClient: class {}, Event: class { constructor(type) { this.type = type; } },
    formatLocalDate, formatRelativeTime, formatDateTime, escapeHtml,
    fetch: async () => ({ ok: true, json: async () => ({ agents: [], models: [] }) }),
    showToast: () => {}
  };
  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, context);
  App.prototype.init = () => {};
  const app = new App();
  app.settings = { defaultAgent: 'antigravity' };

  let calls = 0;
  app.populateAgentSelects = async () => { calls += 1; };
  app.bindAgentDefaultsUI();
  assert.equal(calls, 1, '设置页初始化必须接上下拉框填充，否则新增 agent 永远选不到');
});

test('index.html 静态兜底也含 codebuddy，避免接口未就绪时空白', () => {
  for (const id of ['cfg-default-agent-select', 'cfg-agent-default-select']) {
    const block = html.split(`id="${id}"`)[1]?.split('</select>')[0] || '';
    assert.match(block, /value="codebuddy"/, `${id} 静态选项缺少 codebuddy`);
  }
});
