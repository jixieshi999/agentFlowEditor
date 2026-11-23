import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  TemplateStore,
  validateBatchPrefix,
  validateTaskId,
  assertSafePathInside
} from '../lib/template-store.js';
import { LayoutStore } from '../lib/layout-store.js';
import { parseCard } from '../lib/card-parser.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('Template Security & Validation Unit Tests', () => {
  test('validateBatchPrefix: allows safe alphanumeric, dashes and underscores', () => {
    assert.equal(validateBatchPrefix('feat-login-20261114'), 'feat-login-20261114');
    assert.equal(validateBatchPrefix('chain_stage_01'), 'chain_stage_01');
    assert.equal(validateBatchPrefix('TASK-99'), 'TASK-99');
  });

  test('validateBatchPrefix: rejects empty, whitespace or excessively long prefixes', () => {
    assert.throws(() => validateBatchPrefix(''), /批次前缀不能为空/);
    assert.throws(() => validateBatchPrefix('   '), /批次前缀不能为空/);
    assert.throws(() => validateBatchPrefix(null), /批次前缀不能为空/);
    assert.throws(() => validateBatchPrefix('a'.repeat(65)), /批次前缀长度不能超过 64 字符/);
  });

  test('validateBatchPrefix: rejects path traversal and special characters', () => {
    assert.throws(() => validateBatchPrefix('feat/login'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('feat\\login'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('..'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('.'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('feat:test'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('feat*test'), /仅允许包含/);
    assert.throws(() => validateBatchPrefix('feat?test'), /仅允许包含/);
  });

  test('validateBatchPrefix: rejects Windows reserved device stems', () => {
    assert.throws(() => validateBatchPrefix('CON'), /包含系统保留字/);
    assert.throws(() => validateBatchPrefix('prn'), /包含系统保留字/);
    assert.throws(() => validateBatchPrefix('aux'), /包含系统保留字/);
    assert.throws(() => validateBatchPrefix('nul'), /包含系统保留字/);
    assert.throws(() => validateBatchPrefix('com1'), /包含系统保留字/);
    assert.throws(() => validateBatchPrefix('LPT9'), /包含系统保留字/);
  });

  test('assertSafePathInside: prevents escaping parent directory', () => {
    const baseDir = 'C:\\safe\\workspace';
    assert.doesNotThrow(() => {
      assertSafePathInside(baseDir, 'C:\\safe\\workspace\\tasks\\card.json');
    });
    assert.throws(() => {
      assertSafePathInside(baseDir, 'C:\\safe\\other\\card.json');
    }, /检测到非法路径穿越尝试/);
    assert.throws(() => {
      assertSafePathInside(baseDir, 'C:\\safe\\workspace\\..\\escape.json');
    }, /检测到非法路径穿越尝试/);
  });
});

describe('TemplateStore Core Functionality Unit Tests', () => {
  let tmpWorkDir;
  let templateStore;
  let layoutStore;

  beforeEach(() => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-store-test-'));
    templateStore = new TemplateStore();
    layoutStore = new LayoutStore();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {}
  });

  test('create: saves template and remaps intra-selection relationships', () => {
    // 3 tasks: task-A, task-B, task-C.
    // B depends on A; C depends on B and external task-X.
    const selectedTasks = [
      { id: 'task-A', title: 'Task A', source: 'agy', agent: 'antigravity', model: 'claude-sonnet-4-6' },
      { id: 'task-B', title: 'Task B', source: 'codex', totalStages: 3 },
      { id: 'task-C', title: 'Task C', source: 'claude', totalStages: 2 }
    ];
    const parentsMap = {
      'task-B': ['task-A'],
      'task-C': ['task-B', 'external-task-X']
    };

    const template = templateStore.create(tmpWorkDir, {
      name: '标准三阶段模板',
      description: '自动化敏捷流程',
      selectedTasks,
      parentsMap
    });

    assert.ok(template.id.startsWith('tpl-'));
    assert.equal(template.name, '标准三阶段模板');
    assert.equal(template.tasks.length, 3);

    // Verify task-A
    assert.equal(template.tasks[0].title, 'Task A');
    assert.deepEqual(template.tasks[0].parentIndices, []);
    assert.equal(template.tasks[0].agent, 'antigravity');

    // Verify task-B: parent is task-A (index 0)
    assert.equal(template.tasks[1].title, 'Task B');
    assert.deepEqual(template.tasks[1].parentIndices, [0]);

    // Verify task-C: parent is task-B (index 1), external-task-X was pruned
    assert.equal(template.tasks[2].title, 'Task C');
    assert.deepEqual(template.tasks[2].parentIndices, [1]);

    // Verify persistence
    const loaded = templateStore.get(tmpWorkDir, template.id);
    assert.ok(loaded);
    assert.equal(loaded.name, '标准三阶段模板');
  });

  test('create: includes taskDoc content when option is enabled and file exists', () => {
    const taskDocPath = path.join(tmpWorkDir, 'my-spec.md');
    fs.writeFileSync(taskDocPath, '# 需求规格说明书\n详细步骤...', 'utf8');

    const selectedTasks = [
      { id: 't1', title: 'Spec Task', taskDoc: taskDocPath }
    ];

    const template = templateStore.create(tmpWorkDir, {
      name: '含正文模板',
      selectedTasks,
      includeTaskDocs: true
    });

    assert.equal(template.tasks[0].taskDocContent, '# 需求规格说明书\n详细步骤...');
  });

  test('list, update and delete templates', () => {
    const tpl1 = templateStore.create(tmpWorkDir, {
      name: '模板 1',
      selectedTasks: [{ id: 'a', title: 'A' }]
    });
    const tpl2 = templateStore.create(tmpWorkDir, {
      name: '模板 2',
      selectedTasks: [{ id: 'b', title: 'B' }]
    });

    const list = templateStore.list(tmpWorkDir);
    assert.equal(list.length, 2);

    // Update
    const updated = templateStore.update(tmpWorkDir, tpl1.id, {
      name: '模板 1 改名',
      description: '新描述'
    });
    assert.equal(updated.name, '模板 1 改名');
    assert.equal(updated.description, '新描述');

    // Delete
    const deleted = templateStore.delete(tmpWorkDir, tpl2.id);
    assert.equal(deleted, true);

    const listAfter = templateStore.list(tmpWorkDir);
    assert.equal(listAfter.length, 1);
    assert.equal(listAfter[0].id, tpl1.id);
  });

  test('preview: predicts files and detects conflicts before creation', () => {
    const template = templateStore.create(tmpWorkDir, {
      name: '预览模板',
      selectedTasks: [
        { id: 's1', title: 'Step 1' },
        { id: 's2', title: 'Step 2' }
      ]
    });

    // 1. Clean preview
    const preview = templateStore.preview(tmpWorkDir, template.id, 'batch-test-01', 'tasks');
    assert.equal(preview.hasConflicts, false);
    assert.equal(preview.previewCards.length, 2);
    assert.equal(preview.previewCards[0].id, 'batch-test-01-01');
    assert.equal(preview.previewCards[1].id, 'batch-test-01-02');

    // 2. Create a conflicting file
    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'batch-test-01-01.json'), '{}', 'utf8');

    // 3. Conflict preview
    const conflictPreview = templateStore.preview(tmpWorkDir, template.id, 'batch-test-01', 'tasks');
    assert.equal(conflictPreview.hasConflicts, true);
    assert.ok(conflictPreview.conflicts.some(c => c.includes('batch-test-01-01.json')));
  });

  test('instantiate: aborts and refuses overwrite when file already exists', () => {
    const template = templateStore.create(tmpWorkDir, {
      name: '冲突测试模板',
      selectedTasks: [{ id: 'x', title: 'X' }]
    });

    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    const existingFile = path.join(tasksDir, 'conflict-run-01.json');
    fs.writeFileSync(existingFile, '{"already":"exists"}', 'utf8');

    assert.throws(() => {
      templateStore.instantiate(tmpWorkDir, template.id, 'conflict-run', 'tasks', layoutStore);
    }, /为防覆盖已中止生成/);

    // Verify existing file is untouched
    assert.equal(fs.readFileSync(existingFile, 'utf8'), '{"already":"exists"}');
  });

  test('instantiate: creates valid card JSON, markdown docs and restores layout DAG', () => {
    const template = templateStore.create(tmpWorkDir, {
      name: '生成与恢复模板',
      selectedTasks: [
        { id: 't1', title: 'Task 1', agent: 'antigravity', model: 'claude-sonnet-4-6' },
        { id: 't2', title: 'Task 2', totalStages: 3 }
      ],
      parentsMap: {
        't2': ['t1']
      }
    });

    const result = templateStore.instantiate(tmpWorkDir, template.id, 'flow-auth', 'tasks', layoutStore);
    assert.equal(result.success, true);
    assert.equal(result.createdCount, 2);
    assert.deepEqual(result.createdCards, ['flow-auth-01', 'flow-auth-02']);

    const tasksDir = path.join(tmpWorkDir, 'tasks');
    const card1File = path.join(tasksDir, 'flow-auth-01.json');
    const card2File = path.join(tasksDir, 'flow-auth-02.json');
    const task1Doc = path.join(tasksDir, 'flow-auth-01-task.md');
    const fb1Doc = path.join(tasksDir, 'flow-auth-01-feedback.md');

    assert.ok(fs.existsSync(card1File));
    assert.ok(fs.existsSync(card2File));
    assert.ok(fs.existsSync(task1Doc));
    assert.ok(fs.existsSync(fb1Doc));

    // Verify feedback document does NOT have DONE- marker
    const fbContent = fs.readFileSync(fb1Doc, 'utf8');
    assert.equal(fbContent.includes('DONE-'), false);
    assert.ok(fbContent.includes('Task 1 回馈'));

    // Verify generated cards can be parsed by CardParser successfully
    const rawCard1 = fs.readFileSync(card1File, 'utf8');
    const parsedCard1 = parseCard(rawCard1, card1File, tmpWorkDir);
    assert.equal(parsedCard1.error, null);
    assert.equal(parsedCard1.card.id, 'flow-auth-01');
    assert.equal(parsedCard1.card.title, 'Task 1');
    assert.equal(parsedCard1.card.agent, 'antigravity');
    assert.equal(parsedCard1.card.model, 'claude-sonnet-4-6');
    assert.deepEqual(parsedCard1.card.parentIds, []);

    const rawCard2 = fs.readFileSync(card2File, 'utf8');
    const parsedCard2 = parseCard(rawCard2, card2File, tmpWorkDir);
    assert.equal(parsedCard2.error, null);
    assert.equal(parsedCard2.card.id, 'flow-auth-02');
    assert.deepEqual(parsedCard2.card.parentIds, ['flow-auth-01']);

    // Verify layout was synced to board-layout.json
    const layout = layoutStore.load(tmpWorkDir);
    assert.ok(layout.order.includes('flow-auth-01'));
    assert.ok(layout.order.includes('flow-auth-02'));
    assert.deepEqual(layout.parents['flow-auth-02'], ['flow-auth-01']);
  });
});

describe('Template Management HTTP Endpoints Integration Tests', () => {
  let tmpWorkDir;
  let tmpDataDir;
  let serverInstance;
  let baseUrl;
  let settingsStore;
  const testPassword = 'test-secret-password-123';

  beforeEach(async () => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-http-work-'));
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-http-data-'));

    // Create tasks directory and 2 sample cards
    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card1 = {
      schema: 1,
      id: 'task-auth-01',
      title: '登录功能',
      source: 'agy',
      feedbackDoc: 'tasks/task-auth-01-feedback.md',
      doneMarker: 'DONE-task-auth-01',
      createdAt: new Date().toISOString(),
      parentIds: []
    };
    const card2 = {
      schema: 1,
      id: 'task-auth-02',
      title: '权限控制',
      source: 'codex',
      feedbackDoc: 'tasks/task-auth-02-feedback.md',
      doneMarker: 'DONE-task-auth-02',
      createdAt: new Date().toISOString(),
      parentIds: ['task-auth-01']
    };

    fs.writeFileSync(path.join(tasksDir, 'task-auth-01.json'), JSON.stringify(card1), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-auth-02.json'), JSON.stringify(card2), 'utf8');

    const settingsFilePath = path.join(tmpDataDir, 'settings.json');
    settingsStore = new SettingsStore(settingsFilePath);
    settingsStore.save({
      workDirectory: tmpWorkDir,
      refreshIntervalSeconds: 10,
      accessPassword: testPassword
    });

    serverInstance = createServer({
      port: 0,
      dataDir: tmpDataDir,
      workDir: tmpWorkDir,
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

  test('GET /api/templates returns public read list of templates', async () => {
    const res = await fetch(`${baseUrl}/api/templates`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(Array.isArray(data.templates));
  });

  test('POST /api/templates enforces auth and creates template from selected tasks', async () => {
    const payload = {
      name: 'HTTP 模板测试',
      description: 'API 端点创建测试',
      taskIds: ['task-auth-01', 'task-auth-02']
    };

    // 1. Without auth => 401
    const unauth = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(unauth.status, 401);

    // 2. With auth => 200
    const authRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify(payload)
    });
    assert.equal(authRes.status, 200);
    const data = await authRes.json();
    assert.equal(data.success, true);
    assert.equal(data.template.name, 'HTTP 模板测试');
    assert.equal(data.template.tasks.length, 2);
  });

  test('POST /api/templates/:id/instantiate rejects path traversal and conflicts, and succeeds safely', async () => {
    // 1. Create a template first
    const createRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({
        name: '待实例化模板',
        taskIds: ['task-auth-01']
      })
    });
    const created = await createRes.json();
    const tplId = created.template.id;

    // 2. Unauthenticated => 401
    const unauth = await fetch(`${baseUrl}/api/templates/${tplId}/instantiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchPrefix: 'inst-01' })
    });
    assert.equal(unauth.status, 401);

    // 3. Path traversal attack => 400
    const traversal = await fetch(`${baseUrl}/api/templates/${tplId}/instantiate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ batchPrefix: '../../evil' })
    });
    assert.equal(traversal.status, 400);

    // 4. Successful instantiation
    const successRes = await fetch(`${baseUrl}/api/templates/${tplId}/instantiate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ batchPrefix: 'valid-chain' })
    });
    assert.equal(successRes.status, 200);
    const successData = await successRes.json();
    assert.equal(successData.success, true);
    assert.equal(successData.createdCount, 1);
    assert.ok(successData.createdCards.includes('valid-chain-01'));

    // 5. Trying to instantiate again with the same prefix => 400 (conflict protection)
    const duplicateRes = await fetch(`${baseUrl}/api/templates/${tplId}/instantiate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ batchPrefix: 'valid-chain' })
    });
    assert.equal(duplicateRes.status, 400);
    const dupBody = await duplicateRes.json();
    assert.match(dupBody.error, /为防覆盖已中止生成/);
  });
});
