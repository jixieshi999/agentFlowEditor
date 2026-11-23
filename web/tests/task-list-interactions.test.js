import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { formatLocalDate } from '../public/js/utils.js';

const source = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');

function element(id = '') {
  const listeners = new Map();
  return {
    dataset: { id }, value: '', min: '', max: '',
    classList: { add() {}, remove() {} },
    addEventListener(type, handler) {
      const handlers = listeners.get(type) || [];
      handlers.push(handler);
      listeners.set(type, handlers);
    },
    async emit(type, event = {}) {
      for (const handler of listeners.get(type) || []) {
        await handler({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
      }
    }
  };
}

function makeApp(nodes = new Map(), cards = []) {
  const notices = [];
  const App = vm.runInNewContext(`${source.replace(/^import .+;\r?$/gm, '')}\nAgentTaskBoardApp`, {
    document: {
      getElementById: id => nodes.get(id),
      querySelectorAll: selector => selector === '.canvas-node-card' ? cards : [],
      addEventListener() {}
    },
    window: { addEventListener() {} },
    localStorage: { getItem: () => null },
    SSEClient: class {}, formatLocalDate,
    showToast: message => notices.push(message),
    alert: message => notices.push(message),
    debounce: fn => fn
  });
  App.prototype.init = () => {};
  const app = new App();
  app.renderTasks = () => {};
  app.snapshot = { tasks: [] };
  return { app, notices };
}

const localTime = (day, hour = 12, minute = 0, second = 0, ms = 0) =>
  new Date(2026, 10, day, hour, minute, second, ms).toISOString();
const task = (id, createdAt, extra = {}) => ({ id, title: id, createdAt, status: 'Waiting', source: 'agy', ...extra });
const ids = app => Array.from(app.getFilteredTasks(), item => item.id);

test('date range defaults to today and populates both visible controls', () => {
  const nodes = new Map(['filter-date-start', 'filter-date-end'].map(id => [id, element()]));
  const { app } = makeApp(nodes);
  const today = formatLocalDate(new Date());
  assert.equal(app.filterDateStart, today);
  assert.equal(app.filterDateEnd, today);
  app.syncDateFilterControls();
  assert.equal(nodes.get('filter-date-start').value, today);
  assert.equal(nodes.get('filter-date-end').value, today);
  assert.equal(nodes.get('filter-date-start').max, today);
  assert.equal(nodes.get('filter-date-end').min, today);
  app.snapshot.tasks = [task('today', new Date().toISOString()), task('old', localTime(1))];
  assert.deepEqual(ids(app), ['today']);
});

test('date range includes the complete first and last days and excludes invalid timestamps', () => {
  const { app } = makeApp();
  app.setDateRange('2026-11-16', '2026-11-17');
  app.snapshot.tasks = [
    task('before', localTime(15, 23, 59, 59, 999)),
    task('start', localTime(16, 0)),
    task('end', localTime(17, 23, 59, 59, 999)),
    task('after', localTime(18, 0)),
    task('missing', null), task('invalid', 'not-a-date')
  ];
  assert.deepEqual(ids(app), ['end', 'start']);
});

test('open date boundaries and clearing the range work with existing filters', () => {
  const { app } = makeApp();
  app.snapshot.tasks = [
    task('old', localTime(15)), task('current', localTime(16)), task('new', localTime(17)),
    task('archived', localTime(16), { archived: true })
  ];
  app.setDateRange('2026-11-16', '');
  assert.deepEqual(ids(app), ['new', 'current']);
  app.setDateRange('', '2026-11-16');
  assert.deepEqual(ids(app), ['current', 'old']);
  app.setDateRange('', '');
  assert.deepEqual(ids(app), ['new', 'current', 'old']);
  app.setDateRange('2026-11-16', '2026-11-17');
  app.snapshot.tasks.push(task('match', localTime(16), { status: 'Completed', tags: ['ready'] }));
  app.selectedStatuses.add('completed');
  app.selectedTags.add('ready');
  app.filterSearch = 'match';
  assert.deepEqual(ids(app), ['match']);
  app.filterSource = 'codex';
  assert.deepEqual(ids(app), []);
});

test('date control events update the range, reject reversed dates, and reset to today or all dates', async () => {
  const nodes = new Map(['filter-date-start', 'filter-date-end', 'btn-date-today', 'btn-date-all'].map(id => [id, element()]));
  const { app, notices } = makeApp(nodes);
  let renders = 0;
  app.renderTasks = () => { renders++; };
  app.bindEvents();
  await nodes.get('btn-date-all').emit('click');
  assert.equal(app.filterDateStart, '');
  assert.equal(app.filterDateEnd, '');
  assert.equal(nodes.get('filter-date-start').max, '');
  assert.equal(nodes.get('filter-date-end').min, '');
  nodes.get('filter-date-start').value = '2026-11-15';
  await nodes.get('filter-date-start').emit('change');
  nodes.get('filter-date-end').value = '2026-11-17';
  await nodes.get('filter-date-end').emit('change');
  assert.equal(app.filterDateStart, '2026-11-15');
  assert.equal(app.filterDateEnd, '2026-11-17');
  nodes.get('filter-date-start').value = '2026-11-18';
  await nodes.get('filter-date-start').emit('change');
  assert.equal(app.filterDateStart, '2026-11-15');
  assert.equal(nodes.get('filter-date-start').value, '2026-11-15');
  assert.equal(notices.length, 1);
  await nodes.get('btn-date-today').emit('click');
  assert.equal(app.filterDateStart, formatLocalDate(new Date()));
  assert.equal(app.filterDateEnd, app.filterDateStart);
  assert.equal(renders, 4);
});

test('calendar dates use the local timezone across UTC midnight and daylight saving boundaries', () => {
  const moduleUrl = new URL('../public/js/utils.js', import.meta.url).href;
  for (const [timezone, timestamps, expected] of [
    ['Asia/Shanghai', ['2026-11-15T16:00:00Z', '2026-11-16T15:59:59.999Z'], ['2026-11-16', '2026-11-16']],
    ['America/Los_Angeles', ['2026-11-16T07:59:59Z', '2026-11-16T08:00:00Z'], ['2026-11-15', '2026-11-16']],
    ['America/New_York', ['2026-03-08T05:00:00Z', '2026-03-09T03:59:59.999Z'], ['2026-03-08', '2026-03-08']]
  ]) {
    const script = `import { formatLocalDate } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(${JSON.stringify(timestamps)}.map(formatLocalDate)));`;
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: timezone }, encoding: 'utf8', windowsHide: true
    });
    assert.deepEqual(JSON.parse(result), expected, timezone);
  }
});

function canvasApp() {
  const cards = [element('A'), element('B'), element('C')];
  const fixture = makeApp(new Map(), cards);
  fixture.app.canvasLayout = { order: ['A', 'B', 'C'], parentsMap: { A: ['C'], B: [], C: [] } };
  const saved = [];
  fixture.app.saveCanvasLayout = async payload => {
    saved.push(JSON.parse(JSON.stringify(payload)));
    fixture.app.canvasLayout = { order: payload.order, parentsMap: payload.parents };
  };
  fixture.app.bindCanvasNodeEvents();
  const drag = async (from, to, modifiers = {}) => {
    await cards.find(card => card.dataset.id === from).emit('dragstart', { dataTransfer: { setData() {} } });
    await cards.find(card => card.dataset.id === to).emit('drop', modifiers);
  };
  return { ...fixture, saved, drag };
}

test('dropping A onto B makes B a parent of A and preserves other parents and ordering', async () => {
  const { saved, drag } = canvasApp();
  await drag('A', 'B');
  assert.deepEqual(saved, [{ order: ['A', 'B', 'C'], parents: { A: ['C', 'B'], B: [], C: [] } }]);
});

test('canvas drops reject self links, duplicates, and reverse cycles', async () => {
  const { saved, drag, notices } = canvasApp();
  await drag('A', 'A');
  assert.equal(saved.length, 0);
  await drag('A', 'B');
  await drag('A', 'B');
  await drag('B', 'A');
  assert.equal(saved.length, 1);
  assert.equal(notices.length, 2);
});

test('Alt and Shift drops still reorder cards without changing their dependency graph', async () => {
  for (const modifier of ['altKey', 'shiftKey']) {
    const { saved, drag } = canvasApp();
    await drag('A', 'B', { [modifier]: true });
    assert.deepEqual(saved, [{ order: ['B', 'A', 'C'], parents: { A: ['C'], B: [], C: [] } }]);
  }
});
