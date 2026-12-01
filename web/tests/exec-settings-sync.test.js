import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server.js';
import { TaskExecStore } from '../lib/task-exec-store.js';
import { argsToCommandLineText } from '../lib/agent-params.js';
import { parseTaskCommand } from '../lib/command-writer.js';
import { tokenizeCommandLine } from '../lib/task-command-line.js';
import { assertExecWritePath } from '../lib/task-exec-sync.js';
import { SettingsStore } from '../lib/settings-store.js';

const base = path.resolve(import.meta.dirname, '../../.verification/agent-switch-sync-20261127/tests');
fs.mkdirSync(base, { recursive: true });
const prompt = '读取 AGENT_TASK_INPUT，再执行 "任务单"。输出使用 AGENT_TASK_RUN_ID。';
const oldLine = argsToCommandLineText('agy', ['--effort', 'high', '--print', prompt]);
const codex = { agent: 'CoDeX', model: 'fixture-codex-model', effort: 'max', permission: 'plan' };
const execStore = new TaskExecStore();

async function fixture(t, { directory = 'work', settings = {}, run } = {}) {
  const dir = fs.mkdtempSync(path.join(base, 'case-'));
  const work = path.join(dir, directory);
  const data = path.join(dir, 'data');
  const tasks = path.join(work, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const cards = new Map();
  const calls = [];
  const sessions = new Set();
  let server;
  t.after(async () => {
    for (const s of sessions) await s.close({ preserveDetached: false });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
  });
  new SettingsStore(path.join(data, 'settings.json')).save({ workDirectory: work, ...settings });
  function card(id, changes = {}, line = oldLine, feedback = '') {
    const cardPath = path.join(tasks, `${id}.json`);
    const commandPath = path.join(tasks, `${id}.command.txt`);
    const feedbackPath = path.join(tasks, `${id}.feedback.md`);
    const raw = {
      schema: 1, id, title: id, source: 'agy', agent: 'antigravity', repoRoot: work,
      taskDoc: `tasks/${id}.task.md`, feedbackDoc: `tasks/${id}.feedback.md`,
      doneMarker: `DONE-${id}`, autoStart: false, autoTrigger: false,
      requiresReview: { futureField: true }, ...changes
    };
    const command = line === null ? null : line === '' ? '' : [
      '[Command]', line, '', '[Prerequisites]', '- Workdir: fixture with spaces',
      `- Dependency: ${(raw.dependsOn || []).join(', ')}`, `- auto-trigger: ${raw.autoTrigger}`, '',
      '[Return Value]', 'Previous exit code: 7', '', '[Custom Metadata]', 'keep all of this', ''
    ].join('\r\n');
    fs.writeFileSync(cardPath, JSON.stringify(raw, null, 2));
    if (command !== null) fs.writeFileSync(commandPath, command);
    fs.writeFileSync(feedbackPath, feedback);
    fs.writeFileSync(path.join(tasks, `${id}.task.md`), '# fixture task');
    cards.set(id, raw);
    return { raw, command, cardPath, commandPath, feedbackPath };
  }
  async function start() {
    server = createServer({ dataDir: data, workDir: work, port: 0, host: '127.0.0.1', safeExecFn: async (command, args, options) => {
      const input = JSON.parse(fs.readFileSync(options.env.AGENT_TASK_INPUT, 'utf8'));
      const call = { command, args, cwd: options.cwd, input, runId: options.env.AGENT_TASK_RUN_ID };
      calls.push(call);
      return (await run?.(call, cards)) ?? { exitCode: 0 };
    } });
    sessions.add(server);
    await server.startPromise;
    server.activeSessions.set('fixture-session', { expiresAt: Date.now() + 60_000 });
    return server;
  }
  async function restart() {
    await server.close({ preserveDetached: false });
    sessions.delete(server);
    return start();
  }
  async function http(route, method = 'GET', payload) {
    const r = await fetch(`http://127.0.0.1:${server.server.address().port}/api/${route}`, {
      method, headers: { 'x-access-token': 'fixture-session', ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {})
    });
    return { status: r.status, data: await r.json() };
  }
  const save = (id, payload = codex) => http(`tasks/${id}/exec-settings`, 'POST', payload);
  const readCard = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const lookup = id => server.monitor.runs.latest(work, id);
  return { start, restart, card, save, http, readCard, work, dir, tasks, calls, lookup };
}

async function eventually(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('fixture execution did not reach the expected state');
}

async function verifyReadback(f, id, file, saved) {
  assert.equal(saved.status, 200, saved.data.error);
  assert.equal(saved.data.success, true);
  const detail = (await f.http(`tasks/${id}`)).data;
  const preset = (await f.http(`tasks/${id}/command`)).data;
  const disk = fs.readFileSync(file.commandPath, 'utf8');
  assert.equal(detail.commandContent, disk);
  assert.equal(saved.data.commandContent, disk);
  assert.equal(preset.raw, disk);
  assert.equal(detail.presetCommandLine, preset.commandLineText);
  assert.equal(detail.execSettings.preview.commandLineText, preset.commandLineText);
  assert.deepEqual(saved.data.preview, detail.execSettings.preview);
  assert.deepEqual(tokenizeCommandLine(preset.commandLineText), [detail.execSettings.preview.command, ...detail.execSettings.preview.args]);
  const cardOnDisk = f.readCard(file.cardPath);
  for (const key of ['agent', 'source', 'model', 'effort', 'permission']) {
    assert.equal(detail.task[key] ?? null, cardOnDisk[key] ?? null, key);
  }
  return detail;
}

for (const [name, fields, existing] of [
  ['first switch', { model: 'agy-model', effort: 'high', permission: 'auto' }, false],
  ['already saved Codex override', {}, true],
  ['partial Codex card with stale source and parameters', { agent: 'codex', model: 'old', effort: 'low', permission: 'ask' }, true],
  ['legacy source-only card', { agent: undefined }, false]
]) {
  test(`syncs ${name} and preserves the custom prompt and card contract`, async t => {
    const f = await fixture(t);
    const task = f.card('switch', { ...fields, dependsOn: ['missing-parent'], parentIds: ['missing-parent'], autoTrigger: true,
      parameterVersion: 'v1', outputDoc: 'tasks/switch.output.json', outputSchema: { type: 'object' } });
    if (existing) execStore.save(f.work, 'switch', { ...codex, agent: 'codex' });
    await f.start();
    const saved = await f.save('switch');
    const detail = await verifyReadback(f, 'switch', task, saved);
    const expected = JSON.parse(JSON.stringify({ ...task.raw, ...codex, agent: 'codex', source: 'codex' }));
    assert.deepEqual(f.readCard(task.cardPath), expected);
    assert.equal(detail.task.sourceGroup, 'codex');
    assert.equal(saved.data.resolved.agent.source, 'override');
    assert.deepEqual([saved.data.preview.command, ...saved.data.preview.args], [
      'codex', 'exec', '-m', 'fixture-codex-model', '-c', 'model_reasoning_effort=max', '-s', 'read-only', '--skip-git-repo-check', prompt
    ]);
    assert.equal(execStore.get(f.work, 'switch').permission, 'plan');
    assert.equal(saved.data.commandContent.slice(saved.data.commandContent.indexOf('[Prerequisites]'), saved.data.commandContent.indexOf('【执行设置同步】')).trimEnd(),
      task.command.slice(task.command.indexOf('[Prerequisites]')).trimEnd());
    assert.equal(f.calls.length, 0);
  });
}

test('saves and dispatches Ultra, and drops the default Ultra for a model that excludes it', async t => {
  const f = await fixture(t, {
    settings: { agentDefaults: { codex: { model: 'gpt-6.2-sol', effort: 'ultra', permission: 'ask' } } },
    run: (call, cards) => {
      const card = cards.get(call.input.taskId);
      fs.appendFileSync(path.join(f.work, card.feedbackDoc), `${card.doneMarker}\n`, 'utf8');
      return { exitCode: 0 };
    }
  });
  const codexHome = path.join(f.dir, 'codex-home');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'models.json'), JSON.stringify({ models: [{
    slug: 'fixture-compact', supported_reasoning_levels: [{ effort: 'high' }]
  }] }));
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  });

  const sol = { agent: 'codex', model: 'gpt-6.2-sol', permission: 'ask' };
  const previousCommand = argsToCommandLineText('codex', [
    'exec', '-m', sol.model, '-c', 'model_reasoning_effort=max', '--skip-git-repo-check', prompt
  ]);
  const unlocked = f.card('ultra-supported', { ...sol, source: 'codex', effort: 'max' }, previousCommand);
  const limited = f.card('ultra-unsupported');
  await f.start();

  const savedUltra = await f.save('ultra-supported', { ...sol, effort: 'ultra' });
  const savedDefault = await f.save('ultra-unsupported', { ...sol, model: 'fixture-compact', effort: null });
  const ultraDetail = await verifyReadback(f, 'ultra-supported', unlocked, savedUltra);
  const limitedDetail = await verifyReadback(f, 'ultra-unsupported', limited, savedDefault);
  assert.equal(f.readCard(unlocked.cardPath).effort, 'ultra');
  assert.equal(limitedDetail.execSettings.effectiveValues.effort, null);
  assert.equal(f.calls.length, 0);

  for (const id of ['ultra-supported', 'ultra-unsupported']) {
    assert.equal((await f.http(`tasks/${id}/start`, 'POST')).status, 200);
    await eventually(() => f.lookup(id)?.status === 'Completed');
  }
  assert.deepEqual(f.calls[0].args, ultraDetail.execSettings.preview.args);
  assert.deepEqual(f.calls[0].args.filter(arg => arg.startsWith('model_reasoning_effort=')), ['model_reasoning_effort=ultra']);
  assert.deepEqual(f.calls[1].args, limitedDetail.execSettings.preview.args);
  assert.equal(f.calls[1].args.some(arg => arg.startsWith('model_reasoning_effort=')), false);
});

test('switches back through the AGY alias, keeps business source, and drops Codex-only settings', async t => {
  const f = await fixture(t);
  const line = argsToCommandLineText('C:/Program Files/Board Fixtures/CoDeX.PS1', [
    'exec', '-m', 'previous-model', '-c', 'model_reasoning_effort="ultra"', '-s', 'workspace-write', '--skip-git-repo-check', prompt
  ]);
  const task = f.card('reverse', { source: 'business-import', agent: 'CODEX', model: 'previous-model', effort: 'ultra', permission: 'auto' }, line);
  execStore.save(f.work, 'reverse', { agent: 'codex', model: 'previous-model', effort: 'ultra', permission: 'auto', riskConfirmed: true });
  await f.start();
  const saved = await f.save('reverse', { agent: ' AGY ', effort: 'ultra', model: 'fixture-agy-model', permission: 'accept-edits' });
  const d = await verifyReadback(f, 'reverse', task, saved);
  assert.equal(d.task.agent, 'antigravity');
  assert.equal(d.task.source, 'business-import');
  assert.equal(d.task.sourceGroup, 'other');
  assert.equal('effort' in f.readCard(task.cardPath), false);
  assert.deepEqual(d.execSettings.preview.args, ['--model', 'fixture-agy-model', '--effort', 'high', '--mode', 'accept-edits', '--print', prompt]);
  assert.equal(execStore.get(f.work, 'reverse').riskConfirmed, false);
});

test('parameter-only saves, blank/null clearing, byte-idempotence, restart and reset follow the target defaults', async t => {
  const f = await fixture(t);
  const task = f.card('clear', { model: 'old-agy', effort: 'high', permission: 'plan' });
  await f.start();
  await verifyReadback(f, 'clear', task, await f.save('clear'));
  const changed = await f.save('clear', { model: 'changed-model' });
  await verifyReadback(f, 'clear', task, changed);
  assert.equal(changed.data.effectiveValues.effort, 'max');
  const saved = await f.save('clear', { model: ' ', effort: null, permission: null });
  await verifyReadback(f, 'clear', task, saved);
  assert.equal(saved.data.resolved.model.source, 'default');
  assert.equal(saved.data.resolved.permission.source, 'default');
  const cleanCard = f.readCard(task.cardPath);
  for (const key of ['model', 'effort', 'permission']) assert.equal(key in cleanCard, false);
  const files = [task.cardPath, task.commandPath, execStore.getPath(f.work)];
  const before = files.map(file => fs.readFileSync(file));
  const repeated = await f.save('clear', { agent: 'codex', model: null, effort: '', permission: '' });
  assert.deepEqual(repeated.data.sync, { card: 'unchanged', command: 'unchanged', settings: 'unchanged' });
  assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
  await f.restart();
  const afterRestart = (await f.http('tasks/clear')).data;
  assert.equal(afterRestart.task.agent, 'codex');
  assert.equal(afterRestart.presetCommandLine, saved.data.presetCommandLine);
  const reset = await f.http('tasks/clear/exec-settings', 'DELETE');
  assert.equal(reset.status, 200);
  assert.equal(reset.data.overrides, null);
  assert.equal(reset.data.resolved.agent.source, 'card');
  assert.equal(reset.data.resolved.model.source, 'default');
  assert.deepEqual(reset.data.preview, saved.data.preview);
  assert.equal(f.calls.length, 0);
});

for (const [suffix, line] of [
  ['missing', null], ['empty', ''],
  ...['cmd', 'exe', 'ps1'].map(ext => [ext, argsToCommandLineText(String.raw`C:\Program Files\Board Fixtures\Antigravity.${ext}`, ['--print', prompt])])
]) {
  test(`handles ${suffix} command within the selected directory`, async t => {
    const f = await fixture(t, { directory: 'work with spaces' });
    const task = f.card(`preset-${suffix}`, { outputDoc: 'tasks/out.json', outputSchema: { type: 'object' }, parameterVersion: 'v4' }, line);
    await f.start();
    const detail = await verifyReadback(f, task.raw.id, task, await f.save(task.raw.id));
    const saved = parseTaskCommand(detail.commandContent, task.commandPath);
    if (!line) {
      assert.match(saved.managedPrompt, /AGENT_TASK_INPUT/);
      assert.match(saved.managedPrompt, /AGENT_TASK_RUN_ID/);
      assert.match(saved.managedPrompt, /"version":"v4"/);
    } else {
      assert.equal(detail.execSettings.preview.args.at(-1), prompt);
      assert.equal(saved.managedPrompt, null);
    }
  });
}

test('malformed agent, ambiguous prompt, unrecognized script, and corrupt override leave all files intact', async t => {
  const f = await fixture(t);
  const invalid = [
    ['broken-quote', 'agy --print "missing quote'],
    ['unknown-script', 'run-local.ps1 "working prompt"'],
    ['wrong-shape', 'agy --print --model x "working prompt"'],
    ['unknown-option', 'agy --unknown one --print "working prompt"'],
    ['missing-prompt', 'agy --model legacy --print']
  ].map(([id, line]) => f.card(id, {}, line));
  const valid = f.card('normal');
  await f.start();
  for (const sample of invalid) {
    const original = fs.readFileSync(sample.cardPath);
    const response = await f.save(sample.raw.id);
    assert.equal(response.status, 400);
    assert.equal(response.data.success, false);
    assert.ok(response.data.error);
    assert.deepEqual(fs.readFileSync(sample.cardPath), original);
    assert.equal(fs.readFileSync(sample.commandPath, 'utf8'), sample.command);
    assert.equal(execStore.get(f.work, sample.raw.id), null);
  }
  const state = execStore.getPath(f.work);
  fs.writeFileSync(state, '{ truncated');
  const corrupt = await f.save(valid.raw.id);
  assert.equal(corrupt.status, 400);
  assert.match(corrupt.data.error, /JSON/);
  assert.equal(fs.readFileSync(state, 'utf8'), '{ truncated');
  assert.equal(fs.readFileSync(valid.commandPath, 'utf8'), valid.command);
  fs.writeFileSync(valid.cardPath, '{ changed just before save');
  const badCard = await f.save(valid.raw.id);
  assert.equal(badCard.status, 400);
  assert.match(badCard.data.error, /卡片 JSON/);
  assert.equal(fs.readFileSync(valid.cardPath, 'utf8'), '{ changed just before save');
});

test('filesystem rejection includes the external directory and link aliases', async t => {
  const f = await fixture(t, { directory: 'aiclass-online' });
  const sample = f.card('restricted');
  await f.start();
  const res = await f.save(sample.raw.id);
  assert.equal(res.status, 403);
  assert.match(res.data.error, /aiclass-online.*只读/);
  assert.deepEqual(f.readCard(sample.cardPath), sample.raw);
  assert.equal(fs.readFileSync(sample.commandPath, 'utf8'), sample.command);
  assert.equal(execStore.get(f.work, sample.raw.id), null);
  const alias = path.join(f.dir, 'external-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(f.work, alias, linkType);
  assert.throws(() => assertExecWritePath(alias, path.join(alias, 'tasks', 'restricted.json')), /aiclass-online/);
  const internal = path.join(f.dir, 'normal');
  fs.mkdirSync(internal);
  fs.symlinkSync(f.tasks, path.join(internal, 'tasks'), linkType);
  assert.throws(() => assertExecWritePath(internal, path.join(internal, 'tasks', 'restricted.json')), /链接/);
  const hardlink = path.join(internal, 'card.json');
  fs.linkSync(sample.cardPath, hardlink);
  assert.throws(() => assertExecWritePath(internal, hardlink), /链接/);
});

for (const rejectRollback of [false, true]) {
  test(`a write failure reports ${rejectRollback ? 'partial state when rollback fails' : 'and rolls back both source files'}`, async t => {
    const f = await fixture(t);
    const sample = f.card('transaction');
    execStore.save(f.work, 'transaction', { agent: 'antigravity' });
    const originalCard = fs.readFileSync(sample.cardPath);
    const originalOverride = fs.readFileSync(execStore.getPath(f.work));
    await f.start();
    const rename = fs.renameSync;
    let cardRenames = 0;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === sample.cardPath) cardRenames++;
      if (to === execStore.getPath(f.work) || (rejectRollback && to === sample.cardPath && cardRenames > 1)) {
        throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    try {
      const failed = await f.save('transaction');
      assert.equal(failed.status, 500);
      assert.equal(failed.data.success, false);
      assert.deepEqual(failed.data.sync, { card: rejectRollback ? 'rollback-failed' : 'rolled-back', command: 'rolled-back', settings: 'failed' });
      assert.match(failed.data.error, rejectRollback ? /回滚失败/ : /已撤销/);
      assert.deepEqual(fs.readFileSync(execStore.getPath(f.work)), originalOverride);
      assert.equal(fs.readFileSync(sample.commandPath, 'utf8'), sample.command);
      if (rejectRollback) assert.equal(f.readCard(sample.cardPath).agent, 'codex');
      else assert.deepEqual(fs.readFileSync(sample.cardPath), originalCard);
    } finally { mock.mock.restore(); }
  });
}

test('save and reset schedule no work; manual start, retry, and dependency triggers dispatch the persisted args', async t => {
  const f = await fixture(t, { run: (call, cards) => {
    const id = call.input.taskId;
    if (id === 'manual' && !f.calls.filter(c => c.input.taskId === id).slice(1).length) return { exitCode: 7 };
    const card = cards.get(id);
    fs.appendFileSync(path.join(f.work, card.feedbackDoc), `\n${card.doneMarker}\n`);
    return { exitCode: 0 };
  } });
  const manual = f.card('manual');
  const child = f.card('child', { dependsOn: ['parent'], autoTrigger: true, requireInputParameters: false });
  const parent = f.card('parent', { autoStart: true });
  const server = await f.start();
  const m = await verifyReadback(f, 'manual', manual, await f.save('manual'));
  const c = await verifyReadback(f, 'child', child, await f.save('child', { agent: 'AGY', model: 'basic', effort: 'low', permission: 'ask' }));
  const reset = await f.http('tasks/manual/exec-settings', 'DELETE');
  assert.equal(reset.status, 200);
  assert.equal(reset.data.resolved.agent.source, 'card');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(f.calls.length, 0);
  assert.equal((await f.http('tasks/manual/start', 'POST')).status, 200);
  await eventually(() => f.lookup('manual')?.status === 'Failed'
    && server.monitor.currentSnapshot?.tasks.find(task => task.id === 'manual')?.status === 'Blocked');
  const failedRun = f.lookup('manual');
  const blocked = (await f.http('tasks/manual')).data;
  await f.save('manual', { ...codex, model: 'retry-model' });
  const retryDetail = (await f.http('tasks/manual')).data;
  assert.equal(retryDetail.task.status, blocked.task.status);
  assert.equal(f.lookup('manual').runId, failedRun.runId);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.http('tasks/manual/resume', 'POST')).status, 200);
  await eventually(() => f.lookup('manual')?.status === 'Completed');
  fs.appendFileSync(parent.feedbackPath, '\nDONE-parent\n');
  await server.monitor.refresh();
  await eventually(() => f.lookup('child')?.status === 'Completed');
  assert.deepEqual(f.calls.map(({ command, args }) => [command, args]), [
    [m.execSettings.preview.command, m.execSettings.preview.args],
    [retryDetail.execSettings.preview.command, retryDetail.execSettings.preview.args],
    [c.execSettings.preview.command, c.execSettings.preview.args]
  ]);
  assert.equal(f.calls[2].args.includes('--dangerously-skip-permissions'), false);
  for (const captured of f.calls) {
    assert.ok(captured.runId);
    assert.equal(captured.input.runId, captured.runId);
    assert.equal(captured.cwd, f.work);
  }
});
