import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskMonitor, tokenizeCommandLine } from '../lib/task-monitor.js';
import { argsToCommandLineText } from '../lib/agent-params.js';
import { writeTaskCommandFile } from '../lib/command-writer.js';
import { TaskRuns } from '../lib/task-runs.js';
import { TaskContractStore } from '../lib/task-contract-store.js';
import { TemplateStore } from '../lib/template-store.js';
import { LayoutStore } from '../lib/layout-store.js';
import { ChainStore } from '../lib/chain-store.js';
import { buildTaskGraph, assertAcyclicGraph } from '../lib/task-graph.js';
import { assertParameterSchema, validateParameters, checkOutputDocument } from '../lib/parameter-contract.js';
import { safeExec, ConcurrencyQueue, isProcessAlive, killProcessTree } from '../lib/safe-exec.js';
import { createServer } from '../server.js';

const caseRoot = fs.mkdtempSync(path.join(os.tmpdir(), `afe-orchestration-${process.pid}-`));
function fixture(t, execute = async () => ({ exitCode: 0 }), extra = {}) {
  const dir = fs.mkdtempSync(path.join(caseRoot, 'case-'));
  fs.mkdirSync(path.join(dir, 'tasks'));
  const settings = { workDirectory: dir, taskSubdirectory: 'tasks', maxConcurrentTasks: 1, ...extra };
  const layout = new LayoutStore(), chains = new ChainStore();
  const monitor = new TaskMonitor(() => settings, null, () => chains.load(dir), null, { layoutStore: layout, safeExecFn: execute });
  t.after(async () => { monitor.stop(); await new Promise(resolve => setTimeout(resolve, 20)); try { fs.rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  function card(id, overrides = {}, content = '') {
    const value = { schema: 1, id, title: id, source: 'codex', taskDoc: `tasks/${id}.md`, feedbackDoc: `tasks/${id}.feedback.md`,
      doneMarker: `DONE-${id}`, autoStart: false, ...overrides };
    fs.writeFileSync(path.join(dir, 'tasks', `${id}.json`), JSON.stringify(value));
    fs.writeFileSync(path.join(dir, 'tasks', `${id}.feedback.md`), content);
    return value;
  }
  const output = (id, parameters, version) => fs.writeFileSync(path.join(dir, 'tasks', `${id}.output.json`), JSON.stringify({ schema: 1, taskId: id, parameters, ...(version ? { version } : {}) }));
  const done = id => fs.appendFileSync(path.join(dir, 'tasks', `${id}.feedback.md`), `\nDONE-${id}\n`);
  return { dir, settings, monitor, card, output, done, layout, chains };
}
async function eventually(predicate) {
  // 这个文件里跑的是**真实 node 子进程**。机器有负载时（并行开发、其他窗口在跑测试），
  // 5 秒会偶发不够，表现为"预期状态未在 5 秒内出现"——是抖动，不是逻辑回归。
  // 放宽到 15 秒：断言仍然要求状态真的出现，只是多等一会儿。
  const timeoutMs = 15000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 15)); }
  assert.fail(`预期状态未在 ${timeoutMs / 1000} 秒内出现`);
}

test('one effective graph merges aliases and chain edges, canonicalizes IDs and applies canvas overrides', () => {
  const cards = [{ id: 'A' }, { id: 'B' }, { id: 'C', dependsOn: ['a'], parentIds: ['B'] }];
  const chains = [{ links: [{ from: 'a', to: 'c', passParameters: false }] }];
  const graph = buildTaskGraph(cards, chains);
  assert.deepEqual(graph.parentsMap.C, ['A', 'B']);
  assert.equal(graph.links.find(l => l.from === 'A').passParameters, false);
  assert.equal(graph.order.at(-1), 'C');
  const overridden = buildTaskGraph(cards, chains, { parents: { c: [] } });
  assert.deepEqual(overridden.parentsMap.C, []);
  assert.throws(() => assertAcyclicGraph(buildTaskGraph(cards, chains, { parents: { A: ['C'] } })), /循环/);
});

test('Schema rejects unsupported rules and checks nested objects, arrays, required fields and output versions', () => {
  const schema = { type: 'object', required: ['items'], properties: { items: { type: 'array', minItems: 1, items: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } } } }, additionalProperties: false };
  assert.doesNotThrow(() => assertParameterSchema(schema));
  assert.equal(validateParameters({ items: [{ id: 1 }] }, schema).length, 0);
  assert.ok(validateParameters({ items: [{ id: 'bad' }], extra: true }, schema).length >= 2);
  assert.throws(() => assertParameterSchema({ patternProperties: {} }), /不支持/);
  assert.equal(validateParameters({ b: 2, a: 1 }, { const: { a: 1, b: 2 } }).length, 0);
  assert.ok(checkOutputDocument({ readable: true, value: { schema: 1, taskId: 42, version: 'v2', parameters: {} } }, { id: 'A', parameterVersion: 'v1' }).length >= 2);
});

test('command serialization preserves quotes, empty arguments and Windows paths', () => {
  const args = ['', 'with spaces', 'say "hello"', 'C:\\my files\\', 'model_reasoning_effort="high"'];
  assert.deepEqual(tokenizeCommandLine(argsToCommandLineText('node', args)), ['node', ...args]);
  assert.throws(() => tokenizeCommandLine('node "unfinished'), /未闭合/);
});

test('readParameterDocument strips UTF-8 BOM correctly and parses valid JSON', t => {
  const f = fixture(t);
  const p = path.join(f.dir, 'test-bom.output.json');
  fs.writeFileSync(p, '\uFEFF' + JSON.stringify({ schema: 1, taskId: 'test', parameters: { foo: 'bar' } }));
  const res = f.monitor.readParameterDocument(p);
  assert.equal(res.readable, true);
  assert.equal(res.error, null);
  assert.deepEqual(res.value.parameters, { foo: 'bar' });
});

test('real Node processes complete a parallel fan-in pipeline using per-run input snapshots', async t => {
  const f = fixture(t, safeExec, { maxConcurrentTasks: 2 });
  const script = path.join(f.dir, 'step.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const id = process.argv[2];
const input = JSON.parse(fs.readFileSync(process.env.AGENT_TASK_INPUT, 'utf8'));
if (id === 'C' && (input.inputParameters.A.value !== 1 || input.inputParameters.B.value !== 1)) process.exit(3);
fs.writeFileSync('tasks/' + id + '.output.json', JSON.stringify({schema:1, taskId:id, runId:process.env.AGENT_TASK_RUN_ID, version:'v1', parameters:{value:1}}));
fs.appendFileSync('tasks/' + id + '.feedback.md', '\\nDONE-' + id + '\\n');`);
  for (const id of ['A', 'B', 'C']) {
    f.card(id, { parameterVersion: 'v1', ...(id === 'C' ? { dependsOn: ['A', 'B'], autoTrigger: true, inputSchema: { type: 'object', required: ['A', 'B'] } } : {}) });
    writeTaskCommandFile(f.dir, id, { commandLineText: argsToCommandLineText(process.execPath, [script, id]), autoTrigger: id === 'C' });
  }
  await f.monitor.refresh(); await f.monitor.startTasks(['A', 'B']);
  await eventually(async () => { await f.monitor.refresh(); return f.monitor.findEntry('C').state.lastStatus === 'Completed'; });
  for (const id of ['A', 'B', 'C']) {
    const run = f.monitor.runs.latest(f.dir, id);
    assert.equal(run.status, 'Completed'); assert.equal(run.exitCode, 0); assert.ok(run.pid);
  }
  assert.equal(f.monitor.runs.history(f.dir, 'C').length, 1);
});

for (const source of ['dependsOn', 'parentIds', 'chain', 'canvas']) {
  test(`${source}: fan-in starts only after every parent succeeds and supplies valid parameters`, async t => {
    const calls = [];
    const f = fixture(t, async (_command, _args, options) => { calls.push(JSON.parse(fs.readFileSync(options.env.AGENT_TASK_INPUT))); return { exitCode: 0 }; });
    f.card('Z', { autoStart: true }, 'DONE-Z'); f.card('Y', { autoStart: true });
    const fields = ['dependsOn', 'parentIds'].includes(source) ? { [source]: ['z', 'y'] } : {};
    f.card('A', { ...fields, autoTrigger: true, inputSchema: { type: 'object', required: ['Z', 'Y'] } });
    if (source === 'chain') f.chains.save(f.dir, [{ id: 'flow', taskIds: ['Z', 'Y', 'A'], links: [{ from: 'Z', to: 'A' }, { from: 'Y', to: 'A' }] }]);
    if (source === 'canvas') f.layout.save(f.dir, { parents: { A: ['Z', 'Y'] } });
    f.output('Z', { value: 1 });
    await f.monitor.refresh(); assert.equal(calls.length, 0);
    f.done('Y'); await f.monitor.refresh(); assert.equal(calls.length, 0);
    assert.ok(f.monitor.findEntry('A').parameterErrors.length);
    f.output('Y', { value: 2 }); await f.monitor.refresh();
    await eventually(() => calls.length === 1);
    assert.deepEqual(calls[0].inputParameters, { Z: { value: 1 }, Y: { value: 2 } });
    await f.monitor.refresh(); assert.equal(calls.length, 1);
    assert.equal(fs.readFileSync(path.join(f.dir, 'tasks/A.feedback.md'), 'utf8'), '');
  });
}

test('parameter validation and version mismatch block custom command launch until corrected', async t => {
  let count = 0;
  const f = fixture(t, async () => { count++; return { exitCode: 0 }; });
  f.card('P', { autoStart: true, outputSchema: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } } }, 'DONE-P');
  f.card('C', { dependsOn: ['P'], autoTrigger: true, inputVersions: { P: 'v1' } });
  f.output('P', { count: 'wrong' }, 'v1'); await f.monitor.refresh(); assert.equal(count, 0);
  f.output('P', { count: 2 }, 'v2'); await f.monitor.refresh(); assert.equal(count, 0);
  f.output('P', { count: 2 }, 'v1'); await f.monitor.refresh(); await eventually(() => count === 1);
});

test('order-only edges do not require or pass parameters', async t => {
  let input;
  const f = fixture(t, async (_cmd, _args, options) => { input = JSON.parse(fs.readFileSync(options.env.AGENT_TASK_INPUT)); return { exitCode: 0 }; });
  f.card('P', { autoStart: true }, 'DONE-P'); f.card('C', { autoTrigger: true });
  f.chains.save(f.dir, [{ id: 'flow', taskIds: ['P', 'C'], links: [{ from: 'P', to: 'C', passParameters: false }] }]);
  await f.monitor.refresh(); await eventually(() => input);
  assert.deepEqual(input.inputParameters, {});
});

test('manual batch start remains armed while dependencies are incomplete and duplicate clicks do not spawn twice', async t => {
  let count = 0;
  const f = fixture(t, async () => { count++; return { exitCode: 0 }; });
  f.card('P', { autoStart: true }); f.card('C', { dependsOn: ['P'] });
  await f.monitor.refresh(); await f.monitor.startTasks(['C', 'C']); assert.equal(count, 0);
  f.output('P', {}); f.done('P'); await f.monitor.refresh(); await eventually(() => count === 1);
  await Promise.all([f.monitor.startTask('C'), f.monitor.startTask('C')]);
  assert.equal(count, 1);
});

test('queue limits concurrency, cancels queued work and aborts the active process', async t => {
  const calls = [];
  const f = fixture(t, (_cmd, _args, options) => new Promise(resolve => {
    calls.push(options); options.onSpawn({ pid: null });
    options.signal.addEventListener('abort', () => resolve({ exitCode: null, aborted: true }), { once: true });
  }));
  f.card('A'); f.card('B'); await f.monitor.refresh(); await f.monitor.startTasks(['A', 'B']);
  assert.equal(calls.length, 1);
  assert.equal(f.monitor.runs.latest(f.dir, 'B').status, 'Queued');
  await f.monitor.stopTask('B'); await f.monitor.stopTask('A');
  await eventually(() => f.monitor.runs.latest(f.dir, 'A').status === 'Cancelled');
  assert.equal(calls[0].signal.aborted, true); assert.equal(calls.length, 1);
});

test('failed attempts retry within the configured limit and never reuse an old completion marker', async t => {
  let count = 0, f;
  const inputs = [];
  f = fixture(t, async (_command, _args, options) => { inputs.push(options.env.AGENT_TASK_INPUT); count++; if (count === 1) return { exitCode: 1 }; return { exitCode: 0 }; });
  f.card('A', { maxRetries: 1, retryDelaySeconds: 0 }, 'DONE-A');
  await f.monitor.refresh(); await f.monitor.startTask('A');
  await eventually(() => f.monitor.runs.latest(f.dir, 'A')?.status === 'AwaitingCompletion');
  await f.monitor.refresh(); assert.notEqual(f.monitor.findEntry('A').state.lastStatus, 'Completed');
  fs.appendFileSync(path.join(f.dir, 'tasks/A.feedback.md'), '\nPROGRESS: retry working\n');
  await f.monitor.refresh(); assert.notEqual(f.monitor.findEntry('A').state.lastStatus, 'Completed');
  f.done('A'); await f.monitor.refresh();
  assert.equal(f.monitor.runs.latest(f.dir, 'A').status, 'Completed');
  assert.equal(count, 2); assert.equal(f.monitor.runs.latest(f.dir, 'A').attempts.length, 2);
  assert.notEqual(inputs[0], inputs[1]);
  for (const input of inputs) assert.ok(fs.existsSync(input));
});

test('generated saved commands receive the current input and output contract without changing the document', async t => {
  const calls = [];
  const f = fixture(t, async (_command, args) => { calls.push(args); return { exitCode: 0 }; });
  f.card('A', { parameterVersion: 'v3', outputSchema: { type: 'object', required: ['result'] } });
  const saved = writeTaskCommandFile(f.dir, 'A', { agent: 'codex', model: 'test-model', taskDocRel: 'tasks/A.md', feedbackDocRel: 'tasks/A.feedback.md' });
  const before = fs.readFileSync(saved.filePath, 'utf8');
  await f.monitor.refresh(); await f.monitor.startTask('A'); await eventually(() => calls.length === 1);
  const run = f.monitor.runs.latest(f.dir, 'A');
  assert.ok(calls[0].at(-1).includes(run.inputFile));
  assert.ok(calls[0].at(-1).includes(run.runId));
  assert.ok(calls[0].at(-1).includes('"version":"v3"'));
  assert.ok(calls[0].at(-1).includes('"required":["result"]'));
  assert.ok(calls[0].includes('test-model'));
  assert.equal(fs.readFileSync(saved.filePath, 'utf8'), before);
});

test('template instantiation preserves contracts and retries with remapped upstream IDs', async t => {
  const f = fixture(t);
  const templates = new TemplateStore();
  const template = templates.create(f.dir, { name: 'parameter pipeline', selectedTasks: [
    { id: 'A', parameterVersion: 'v1', outputSchema: { type: 'object', required: ['value'] } },
    { id: 'B', inputSchema: { type: 'object', required: ['A'], properties: { A: { type: 'object' } } }, inputVersions: { A: 'v1' },
      requireInputParameters: true, maxRetries: 2, retryDelaySeconds: 0 }
  ], parentsMap: { B: ['A'] } });
  templates.instantiate(f.dir, template.id, 'copy', 'tasks', f.layout);
  await f.monitor.refresh();
  const producer = f.monitor.findEntry('copy-01').card, consumer = f.monitor.findEntry('copy-02').card;
  assert.equal(producer.parameterVersion, 'v1');
  assert.deepEqual(producer.outputSchema.required, ['value']);
  assert.deepEqual(consumer.inputSchema.required, ['copy-01']);
  assert.deepEqual(consumer.inputVersions, { 'copy-01': 'v1' });
  assert.equal(consumer.autoTrigger, true); assert.equal(consumer.autoStart, false);
  assert.equal(consumer.maxRetries, 2); assert.equal(consumer.retryDelaySeconds, 0);
});

test('nonzero process exit cannot unlock downstream work even if Agent wrote DONE', async t => {
  let f;
  f = fixture(t, async () => { f.done('A'); return { exitCode: 1 }; });
  f.card('A'); f.card('B', { parentIds: ['A'], autoTrigger: true });
  await f.monitor.refresh(); await f.monitor.startTask('A');
  await eventually(() => f.monitor.runs.latest(f.dir, 'A')?.status === 'Failed');
  const snapshot = await f.monitor.refresh();
  assert.equal(snapshot.tasks.find(task => task.id === 'A').status, 'Blocked');
  assert.equal(f.monitor.runs.latest(f.dir, 'B'), null);
});

test('completion markers inside a code fence opened before launch cannot complete a run', async t => {
  const f = fixture(t);
  f.card('A', {}, '```text\n'); await f.monitor.refresh(); await f.monitor.startTask('A');
  await eventually(() => f.monitor.runs.latest(f.dir, 'A')?.status === 'AwaitingCompletion');
  f.done('A'); await f.monitor.refresh(); assert.notEqual(f.monitor.findEntry('A').state.lastStatus, 'Completed');
  fs.appendFileSync(path.join(f.dir, 'tasks/A.feedback.md'), '\n```\n'); f.done('A');
  await f.monitor.refresh(); assert.equal(f.monitor.findEntry('A').state.lastStatus, 'Completed');
});

test('restart restores queued work and marks in-flight work interrupted without replay', async t => {
  const f = fixture(t);
  f.card('A'); f.card('B'); await f.monitor.refresh();
  const runs = new TaskRuns({ execute: async () => ({ exitCode: 0 }), ready: () => null });
  const a = runs.enqueue(f.dir, 'A', { fingerprint: f.monitor.findEntry('A').fingerprint });
  a.status = 'Running'; a.attempt = 1; runs.save(a);
  runs.enqueue(f.dir, 'B', { fingerprint: f.monitor.findEntry('B').fingerprint });
  f.monitor.runs = new TaskRuns({ execute: async () => ({ exitCode: 0 }), ready: () => null });
  await f.monitor.refresh();
  assert.equal(f.monitor.runs.latest(f.dir, 'A').status, 'Interrupted');
  await eventually(() => f.monitor.runs.latest(f.dir, 'B').status === 'AwaitingCompletion');
  assert.equal(f.monitor.runs.latest(f.dir, 'A').attempt, 1);
});

test('restart after queue persistence consumes the saved start intent exactly once', async t => {
  const f = fixture(t);
  f.card('A'); await f.monitor.refresh();
  const entry = f.monitor.findEntry('A');
  entry.state.started = true; entry.state.executionRequested = true; entry.state.executionRequestId = 'request-before-crash';
  f.monitor.saveState(entry, f.dir);
  const run = f.monitor.runs.enqueue(f.dir, 'A', { fingerprint: entry.fingerprint, requestId: entry.state.executionRequestId });
  f.monitor.stop();
  let calls = 0;
  const restored = new TaskMonitor(() => f.settings, null, () => [], null, { safeExecFn: async () => { calls++; return { exitCode: 0 }; } });
  try {
    await restored.refresh();
    await eventually(() => restored.runs.latest(f.dir, 'A')?.status === 'AwaitingCompletion');
    f.done('A'); await restored.refresh(); await restored.refresh();
    assert.equal(restored.findEntry('A').state.lastStatus, 'Completed');
    assert.equal(restored.findEntry('A').state.executionRequested, false);
    assert.equal(restored.runs.latest(f.dir, 'A').runId, run.runId);
    assert.equal(restored.runs.history(f.dir, 'A').length, 1); assert.equal(calls, 1);
  } finally { restored.stop(); }
});

test('AbortSignal terminates a real Node child and a cancelled queue waiter never executes', async () => {
  const controller = new AbortController();
  let pid;
  const execution = safeExec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    whitelist: [process.execPath], timeout: 5000, signal: controller.signal,
    onSpawn: processInfo => { pid = processInfo.pid; controller.abort(); }
  });
  const result = await execution;
  assert.equal(result.aborted, true); assert.ok(pid);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const queue = new ConcurrencyQueue(1); await queue.acquire();
  const cancel = new AbortController(); const pending = queue.acquire(cancel.signal); cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' }); queue.release();
  assert.equal(queue.activeCount, 0);
});

test('HTTP contract edits preserve cards and merged graph cycles are rejected before saving', async t => {
  const f = fixture(t);
  f.card('A'); f.card('B', { parentIds: ['A'] });
  const original = fs.readFileSync(path.join(f.dir, 'tasks/B.json'), 'utf8');
  const app = createServer({ port: 0, workDir: f.dir, dataDir: path.join(f.dir, '.state/data'), safeExecFn: async () => ({ exitCode: 0 }) });
  await app.startPromise; t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: app.settingsStore.load().accessPassword }) });
  assert.equal(auth.status, 200);
  const headers = { 'Content-Type': 'application/json', Cookie: auth.headers.get('set-cookie').split(';')[0] };
  const contract = await fetch(`${base}/api/tasks/B/contract`, { method: 'PUT', headers, body: JSON.stringify({ inputSchema: { type: 'object', required: ['A'] }, parameterVersion: 'v1', maxRetries: 1 }) });
  assert.equal(contract.status, 200);
  assert.equal(fs.readFileSync(path.join(f.dir, 'tasks/B.json'), 'utf8'), original);
  assert.equal(new TaskContractStore().load(f.dir).b.parameterVersion, 'v1');
  const invalid = await fetch(`${base}/api/tasks/B/contract`, { method: 'PUT', headers, body: JSON.stringify({ outputSchema: { pattern: 'unsupported' } }) });
  assert.equal(invalid.status, 400);
  const cycle = await fetch(`${base}/api/chains`, { method: 'POST', headers, body: JSON.stringify({ chains: [{ id: 'cycle', links: [{ from: 'B', to: 'A' }] }] }) });
  assert.equal(cycle.status, 400);
  assert.deepEqual(new ChainStore().load(f.dir), []);
  const layout = await fetch(`${base}/api/layout`).then(response => response.json());
  assert.deepEqual(layout.parentsMap.B, ['A']);
});

test('codex command with legacy or invalid -a / --ask-for-approval flag strips -a and normalizes tokens', async t => {
  const calls = [];
  const f = fixture(t, async (cmd, args) => { calls.push({ cmd, args }); return { exitCode: 0 }; });
  f.card('C');
  const taskSubdir = path.join(f.dir, 'tasks');
  fs.writeFileSync(path.join(taskSubdir, 'C.command.txt'),
    '【命令】\n' +
    'codex exec --model gpt-6.1-sol -c model_reasoning_effort="high" -s danger-full-access -a never -C ' + f.dir + ' "tasks/C.md"\n\n' +
    '【前置条件】\n- 工作目录: ' + f.dir + '\n\n【返回值】\n待执行结束后补充\n',
    'utf8'
  );
  await f.monitor.refresh();
  await f.monitor.startTask('C');
  await eventually(() => calls.length === 1);
  const args = calls[0].args;
  assert.equal(calls[0].cmd, 'codex');
  assert.equal(args.includes('-a'), false);
  assert.equal(args.includes('never'), false);
  assert.equal(args.includes('--ask-for-approval'), false);
  assert.equal(args.includes('-s'), true);
  assert.equal(args.includes('danger-full-access'), true);
  assert.equal(args.includes('--skip-git-repo-check'), true);
});

test('AFE restart preserves finished detached task and triggers downstream upon completion while server was down', async t => {
  const dir = fs.mkdtempSync(path.join(caseRoot, 'case-'));
  const tasksDir = path.join(dir, 'tasks');
  const scriptsDir = path.join(dir, 'scripts');
  const dataDir = path.join(dir, '.state', 'data');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  let app1 = null;
  let app2 = null;
  const trackedPids = new Set();

  t.after(async () => {
    if (app1) await app1.close({ preserveDetached: false }).catch(() => {});
    if (app2) await app2.close({ preserveDetached: false }).catch(() => {});
    for (const pid of trackedPids) {
      if (isProcessAlive(pid)) {
        await killProcessTree(pid).catch(() => {});
      }
    }
    fs.rmSync(dir, { force: true, recursive: true });
  });

  fs.writeFileSync(path.join(tasksDir, 'A.md'), '# Task A\n', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'A.feedback.md'), '', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'A.json'), JSON.stringify({
    schema: 1, id: 'A', title: 'A', source: 'codex',
    taskDoc: 'tasks/A.md', feedbackDoc: 'tasks/A.feedback.md',
    doneMarker: 'DONE-A', autoStart: false
  }), 'utf8');

  fs.writeFileSync(path.join(tasksDir, 'B.md'), '# Task B\n', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'B.feedback.md'), '', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'B.json'), JSON.stringify({
    schema: 1, id: 'B', title: 'B', source: 'codex',
    taskDoc: 'tasks/B.md', feedbackDoc: 'tasks/B.feedback.md',
    doneMarker: 'DONE-B', autoStart: false,
    dependsOn: ['A'], autoTrigger: true
  }), 'utf8');

  const scriptA = path.join(scriptsDir, 'run-a.mjs');
  const scriptB = path.join(scriptsDir, 'run-b.mjs');
  fs.writeFileSync(scriptA, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const workDir = process.argv[2];',
    'setTimeout(() => {',
    "  fs.writeFileSync(path.join(workDir, 'tasks', 'A.output.json'), JSON.stringify({ schema: 1, taskId: 'A', runId: process.env.AGENT_TASK_RUN_ID || null, parameters: { fromA: 'ok' } }), 'utf8');",
    "  fs.appendFileSync(path.join(workDir, 'tasks', 'A.feedback.md'), '\\nDONE-A\\n', 'utf8');",
    "  console.log('task-A-finished', process.env.AGENT_TASK_RUN_ID || '');",
    '}, 350);'
  ].join('\n'), 'utf8');
  fs.writeFileSync(scriptB, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const workDir = process.argv[2];',
    "fs.appendFileSync(path.join(workDir, 'tasks', 'B.feedback.md'), '\\nDONE-B\\n', 'utf8');",
    "console.log('task-B-finished', process.env.AGENT_TASK_RUN_ID || '');"
  ].join('\n'), 'utf8');

  const nodeBin = process.execPath.replace(/\\/g, '/');
  fs.writeFileSync(
    path.join(tasksDir, 'A.command.txt'),
    `【命令】\n"${nodeBin}" "${scriptA.replace(/\\/g, '/')}" "${dir.replace(/\\/g, '/')}"\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(tasksDir, 'B.command.txt'),
    `【命令】\n"${nodeBin}" "${scriptB.replace(/\\/g, '/')}" "${dir.replace(/\\/g, '/')}"\n`,
    'utf8'
  );

  app1 = createServer({ port: 0, workDir: dir, dataDir });
  await app1.startPromise;
  await app1.monitor.startTask('A');

  let runA;
  await eventually(() => {
    runA = app1.monitor.runs.latest(dir, 'A');
    return Boolean(runA && runA.status === 'Running' && runA.pid && runA.statusFile);
  });
  trackedPids.add(runA.pid);
  if (runA.workerPid) trackedPids.add(runA.workerPid);

  await app1.close();
  app1 = null;

  assert.equal(isProcessAlive(runA.pid), true, 'detached agent child must stay alive across server close');

  // Wait until the detached task exits and writes DONE-A while AFE is completely offline.
  await eventually(() => {
    const feedback = fs.readFileSync(path.join(tasksDir, 'A.feedback.md'), 'utf8');
    if (!feedback.includes('DONE-A')) return false;
    try {
      const statusDoc = JSON.parse(fs.readFileSync(runA.statusFile, 'utf8'));
      return statusDoc.state === 'exited' && statusDoc.exitCode === 0;
    } catch {
      return false;
    }
  });

  app2 = createServer({ port: 0, workDir: dir, dataDir });
  await app2.startPromise;

  await eventually(async () => {
    await app2.monitor.refresh();
    const entryA = app2.monitor.findEntry('A');
    const entryB = app2.monitor.findEntry('B');
    const latestB = app2.monitor.runs.latest(dir, 'B');
    if (latestB?.pid) trackedPids.add(latestB.pid);
    if (latestB?.workerPid) trackedPids.add(latestB.workerPid);
    return entryA?.state?.lastStatus === 'Completed'
      && entryB?.state?.lastStatus === 'Completed'
      && latestB?.status === 'Completed';
  });

  assert.equal(app2.monitor.runs.latest(dir, 'A').status, 'Completed');
  const stdoutLogFile = path.join(dir, '.state', 'runs', `${runA.runId}.attempt-1.stdout.log`);
  assert.match(fs.readFileSync(stdoutLogFile, 'utf8'), /task-A-finished/);
  const finalStatusDoc = JSON.parse(fs.readFileSync(runA.statusFile, 'utf8'));
  assert.match(finalStatusDoc.stdout, /task-A-finished/);
});

test('AFE restart re-attaches to long-running detached task and can cancel it cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(caseRoot, 'case-'));
  const tasksDir = path.join(dir, 'tasks');
  const scriptsDir = path.join(dir, 'scripts');
  const dataDir = path.join(dir, '.state', 'data');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  let app1 = null;
  let app2 = null;
  const trackedPids = new Set();

  t.after(async () => {
    if (app1) await app1.close({ preserveDetached: false }).catch(() => {});
    if (app2) await app2.close({ preserveDetached: false }).catch(() => {});
    for (const pid of trackedPids) {
      if (isProcessAlive(pid)) {
        await killProcessTree(pid).catch(() => {});
      }
    }
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
  });

  fs.writeFileSync(path.join(tasksDir, 'A.md'), '# Long Task A\n', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'A.feedback.md'), '', 'utf8');
  fs.writeFileSync(path.join(tasksDir, 'A.json'), JSON.stringify({
    schema: 1, id: 'A', title: 'A', source: 'codex',
    taskDoc: 'tasks/A.md', feedbackDoc: 'tasks/A.feedback.md',
    doneMarker: 'DONE-A', autoStart: false
  }), 'utf8');

  const scriptA = path.join(scriptsDir, 'long-a.mjs');
  fs.writeFileSync(scriptA, [
    "console.log('long-task-started');",
    'setInterval(() => {}, 1000);'
  ].join('\n'), 'utf8');

  const nodeBin = process.execPath.replace(/\\/g, '/');
  fs.writeFileSync(
    path.join(tasksDir, 'A.command.txt'),
    `【命令】\n"${nodeBin}" "${scriptA.replace(/\\/g, '/')}"\n`,
    'utf8'
  );

  app1 = createServer({ port: 0, workDir: dir, dataDir });
  await app1.startPromise;
  await app1.monitor.startTask('A');

  let runA;
  await eventually(() => {
    runA = app1.monitor.runs.latest(dir, 'A');
    return Boolean(runA && runA.status === 'Running' && runA.pid && runA.workerPid);
  });
  trackedPids.add(runA.pid);
  trackedPids.add(runA.workerPid);

  await app1.close();
  app1 = null;

  assert.equal(isProcessAlive(runA.pid), true, 'child PID must keep running after app1.close()');
  assert.equal(isProcessAlive(runA.workerPid), true, 'worker PID must keep running after app1.close()');

  app2 = createServer({ port: 0, workDir: dir, dataDir });
  await app2.startPromise;

  const reattached = app2.monitor.runs.latest(dir, 'A');
  assert.equal(reattached.status, 'Running');
  assert.equal(app2.monitor.findEntry('A').state.lastStatus, 'Running');

  await app2.monitor.stopTask('A');
  await eventually(() => app2.monitor.runs.latest(dir, 'A').status === 'Cancelled');
  await eventually(() => !isProcessAlive(runA.pid) && !isProcessAlive(runA.workerPid));
});

test('monitor syncs live PROGRESS lines from feedbackDoc during Running run without premature completion', async t => {
  let resolveRun;
  const f = fixture(t, (_cmd, _args, options) => new Promise(resolve => {
    options.onSpawn({ pid: null });
    options.signal?.addEventListener('abort', () => resolve({ exitCode: null, aborted: true }), { once: true });
    resolveRun = resolve;
  }));
  f.card('A', { totalStages: 4 }, 'PROGRESS: old pre-launch progress\n');
  await f.monitor.refresh();
  await f.monitor.startTask('A');
  await eventually(() => f.monitor.runs.latest(f.dir, 'A')?.status === 'Running');

  fs.appendFileSync(path.join(f.dir, 'tasks', 'A.feedback.md'), 'PROGRESS: stage 1 done\nPROGRESS: stage 2 done\nDONE-A\n', 'utf8');
  const duringRun = await f.monitor.refresh();
  const itemDuring = duringRun.tasks.find(item => item.id === 'A');
  assert.equal(itemDuring.status, 'Running');
  assert.equal(itemDuring.completedStages, 2);
  assert.equal(itemDuring.totalStages, 4);
  assert.equal(itemDuring.lastProgress, 'PROGRESS: stage 2 done');

  resolveRun({ exitCode: 0 });
  await eventually(async () => {
    await f.monitor.refresh();
    return f.monitor.findEntry('A').state.lastStatus === 'Completed';
  });
  assert.equal(f.monitor.runs.latest(f.dir, 'A').status, 'Completed');
});

