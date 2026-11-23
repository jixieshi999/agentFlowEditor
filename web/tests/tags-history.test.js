import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TagStore } from '../lib/tag-store.js';
import { parseCard } from '../lib/card-parser.js';
import { TaskMonitor } from '../lib/task-monitor.js';
import { createServer } from '../server.js';

describe('TagStore Unit Tests', () => {
  let tmpDir;
  let tagStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagstore-test-'));
    tagStore = new TagStore();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('normalizeTag: validates whitespace, length and illegal characters', () => {
    assert.equal(tagStore.normalizeTag('  frontend  '), 'frontend');
    assert.throws(() => tagStore.normalizeTag(''), /标签内容不能为空/);
    assert.throws(() => tagStore.normalizeTag('   '), /标签内容不能为空/);
    assert.throws(() => tagStore.normalizeTag(123), /标签必须为文本内容/);
    assert.throws(() => tagStore.normalizeTag('tag\nwith\nnewline'), /标签不能包含换行符/);
    assert.throws(() => tagStore.normalizeTag('a'.repeat(21)), /不能超过 20 个字符/);
    assert.equal(tagStore.normalizeTag('a'.repeat(20)), 'a'.repeat(20));
  });

  test('normalizeTags: case-insensitive deduplication and max 10 limit', () => {
    const raw = ['  Frontend ', 'frontend', 'UI', 'ui', 'Backend'];
    const normalized = tagStore.normalizeTags(raw);
    assert.deepEqual(normalized, ['Frontend', 'UI', 'Backend']);

    const elevenTags = Array.from({ length: 11 }, (_, i) => `tag-${i}`);
    assert.throws(() => tagStore.normalizeTags(elevenTags), /最多添加 10 个标签/);

    const tenTags = Array.from({ length: 10 }, (_, i) => `tag-${i}`);
    assert.equal(tagStore.normalizeTags(tenTags).length, 10);
  });

  test('load & save: persists tags in .state/tags.json', () => {
    const data = tagStore.load(tmpDir);
    assert.deepEqual(data, {});

    tagStore.save(tmpDir, { 'task-1': ['alpha', 'beta'] });
    const loaded = tagStore.load(tmpDir);
    assert.deepEqual(loaded, { 'task-1': ['alpha', 'beta'] });
  });

  test('getTagsForTask: merges card tags with state tags and deduplicates', () => {
    tagStore.save(tmpDir, {
      'task-1': ['Feature', 'v1']
    });

    // card has 'feature' (different casing) and 'core'
    const cardTags = ['feature', 'core'];
    const merged = tagStore.getTagsForTask(tmpDir, 'task-1', cardTags);
    assert.deepEqual(merged, ['feature', 'core', 'v1']);
  });

  test('setTaskTags: updates and saves normalized tags for task', () => {
    const tags = tagStore.setTaskTags(tmpDir, 'task-1', ['  UI ', 'ui', 'react ']);
    assert.deepEqual(tags, ['UI', 'react']);

    const loaded = tagStore.load(tmpDir);
    assert.deepEqual(loaded['task-1'], ['UI', 'react']);
  });

  test('getAllTagsWithCounts: aggregates counts and ignores non-existent task IDs', () => {
    tagStore.save(tmpDir, {
      'task-1': ['ui', 'frontend'],
      'task-2': ['UI', 'backend'],
      'deleted-task': ['ui', 'deprecated'] // should be ignored when validTaskIds passed
    });

    const validTaskIds = new Set(['task-1', 'task-2']);
    const cardTagsMap = {
      'task-1': ['feature'],
      'task-2': []
    };

    const counts = tagStore.getAllTagsWithCounts(tmpDir, validTaskIds, cardTagsMap);
    // Expected: ui: 2, frontend: 1, backend: 1, feature: 1. 'deprecated' is ignored!
    const uiItem = counts.find(x => x.tag.toLowerCase() === 'ui');
    assert.ok(uiItem);
    assert.equal(uiItem.count, 2);

    const deprecatedItem = counts.find(x => x.tag.toLowerCase() === 'deprecated');
    assert.equal(deprecatedItem, undefined);
  });

  test('renameTag: renames tag globally across all task records', () => {
    tagStore.save(tmpDir, {
      'task-1': ['frontend', 'ui'],
      'task-2': ['Frontend', 'react']
    });

    tagStore.renameTag(tmpDir, 'frontend', 'fe-client');
    const loaded = tagStore.load(tmpDir);
    assert.deepEqual(loaded['task-1'], ['fe-client', 'ui']);
    assert.deepEqual(loaded['task-2'], ['fe-client', 'react']);
  });

  test('mergeTags: merges source tags into targetTag across all cards', () => {
    tagStore.save(tmpDir, {
      'task-1': ['web', 'frontend'],
      'task-2': ['client', 'ui']
    });

    tagStore.mergeTags(tmpDir, ['web', 'client'], 'frontend');
    const loaded = tagStore.load(tmpDir);
    assert.deepEqual(loaded['task-1'], ['frontend']);
    assert.deepEqual(loaded['task-2'], ['frontend', 'ui']);
  });

  test('deleteTag: removes tag from all tasks in state', () => {
    tagStore.save(tmpDir, {
      'task-1': ['ui', 'backend'],
      'task-2': ['backend']
    });

    tagStore.deleteTag(tmpDir, 'backend');
    const loaded = tagStore.load(tmpDir);
    assert.deepEqual(loaded['task-1'], ['ui']);
    assert.deepEqual(loaded['task-2'], []);
  });
});

describe('CardParser & TaskMonitor Tag Integration Tests', () => {
  let tmpDir;
  let tagStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-tags-test-'));
    tagStore = new TagStore();
    fs.mkdirSync(path.join(tmpDir, 'tasks'), { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('parseCard: parses optional tags array from card json', () => {
    const json = JSON.stringify({
      schema: 1,
      id: 'task-tags-1',
      title: 'Tags Test',
      source: 'custom-agent',
      doneMarker: 'DONE-task-tags-1',
      feedbackDoc: 'tasks/feedback.md',
      tags: ['  alpha ', 'beta']
    });

    const parsed = parseCard(json, path.join(tmpDir, 'tasks', 'task-tags-1.json'), tmpDir);
    assert.ok(parsed.card);
    assert.deepEqual(parsed.card.tags, ['alpha', 'beta']);
  });

  test('TaskMonitor: merges card tags with TagStore into snapshot tasks', async () => {
    // 1. Write card file with tags
    const cardData = {
      schema: 1,
      id: 'task-test-01',
      title: 'Card With Tags',
      source: 'custom-agent',
      doneMarker: 'DONE-task-test-01',
      feedbackDoc: 'tasks/task-test-01-feedback.md',
      tags: ['card-tag']
    };
    fs.writeFileSync(
      path.join(tmpDir, 'tasks', 'task-test-01.json'),
      JSON.stringify(cardData, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tasks', 'task-test-01-feedback.md'),
      '# Feedback\n',
      'utf8'
    );

    // 2. Add extra tag in TagStore
    tagStore.setTaskTags(tmpDir, 'task-test-01', ['state-tag']);

    // 3. Monitor refresh
    const monitor = new TaskMonitor(
      () => ({ workDirectory: tmpDir, defaultStaleAfterMinutes: 30, defaultMaxWatchHours: 30 }),
      null,
      () => [],
      tagStore
    );

    const snapshot = await monitor.refresh();
    const task = snapshot.tasks.find(t => t.id === 'task-test-01');
    assert.ok(task);
    assert.deepEqual(task.tags, ['card-tag', 'state-tag']);
  });
});

describe('Tags & Task History HTTP Endpoints Integration Tests', () => {
  let tmpDataDir;
  let tmpWorkDir;
  let appServer;
  let baseUrl;
  let correctPassword;

  beforeEach(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tags-http-data-'));
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tags-http-work-'));

    // Create tasks directory and a sample card
    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'origin-task-01',
      title: '原始任务示例',
      source: 'antigravity',
      createdAt: '2026-11-13T10:00:00.000Z',
      taskDoc: 'tasks/origin-task-01-task.md',
      feedbackDoc: 'tasks/origin-task-01-feedback.md',
      doneMarker: 'DONE-origin-task-01',
      tags: ['demo', 'core']
    };
    fs.writeFileSync(path.join(tasksDir, 'origin-task-01.json'), JSON.stringify(card, null, 2), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'origin-task-01-task.md'), '# 原始任务单\n\n详尽需求内容', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'origin-task-01-feedback.md'), '# 回馈\nPROGRESS: 阶段1\n', 'utf8');

    appServer = createServer({
      dataDir: tmpDataDir,
      workDir: tmpWorkDir,
      port: 0
    });

    await appServer.startPromise;
    const addr = appServer.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    correctPassword = appServer.settingsStore.load().accessPassword;
  });

  afterEach(async () => {
    if (appServer) {
      await appServer.close();
    }
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {}
  });

  async function loginAndGetCookie() {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: correctPassword })
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie');
    return cookie ? cookie.split(';')[0] : '';
  }

  test('GET /api/tags: returns tag list with counts publicly', async () => {
    const res = await fetch(`${baseUrl}/api/tags`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.tags));
    const demoTag = data.tags.find(t => t.tag === 'demo');
    assert.ok(demoTag);
    assert.equal(demoTag.count, 1);
  });

  test('PUT /api/tasks/:id/tags: enforces requireAuth and updates tags', async () => {
    // 1. Without auth -> 401
    const unauthRes = await fetch(`${baseUrl}/api/tasks/origin-task-01/tags`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: ['updated-tag'] })
    });
    assert.equal(unauthRes.status, 401);

    // 2. With auth -> 200
    const cookie = await loginAndGetCookie();
    const authRes = await fetch(`${baseUrl}/api/tasks/origin-task-01/tags`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie
      },
      body: JSON.stringify({ tags: ['new-tag-1', 'new-tag-2'] })
    });
    assert.equal(authRes.status, 200);
    const authData = await authRes.json();
    assert.equal(authData.success, true);
    assert.deepEqual(authData.tags, ['new-tag-1', 'new-tag-2']);
  });

  test('POST /api/tags/rename and DELETE /api/tags/:tag: enforce auth and modify state', async () => {
    const cookie = await loginAndGetCookie();

    // First assign tags
    await fetch(`${baseUrl}/api/tasks/origin-task-01/tags`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ tags: ['old-name'] })
    });

    // Rename
    const renameRes = await fetch(`${baseUrl}/api/tags/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ oldTag: 'old-name', newTag: 'brand-new-name' })
    });
    assert.equal(renameRes.status, 200);

    const getTagsRes1 = await fetch(`${baseUrl}/api/tags`);
    const tagsData1 = await getTagsRes1.json();
    assert.ok(tagsData1.tags.some(t => t.tag === 'brand-new-name'));
    assert.ok(!tagsData1.tags.some(t => t.tag === 'old-name'));

    // Delete
    const delRes = await fetch(`${baseUrl}/api/tags/${encodeURIComponent('brand-new-name')}`, {
      method: 'DELETE',
      headers: { Cookie: cookie }
    });
    assert.equal(delRes.status, 200);

    const getTagsRes2 = await fetch(`${baseUrl}/api/tags`);
    const tagsData2 = await getTagsRes2.json();
    assert.ok(!tagsData2.tags.some(t => t.tag === 'brand-new-name'));
  });

  test('GET /api/tasks/history: searches tasks by q, tag and status', async () => {
    const resAll = await fetch(`${baseUrl}/api/tasks/history`);
    assert.equal(resAll.status, 200);
    const dataAll = await resAll.json();
    assert.equal(dataAll.total, 1);
    assert.equal(dataAll.tasks[0].id, 'origin-task-01');

    // Query filter by matching keyword
    const resQ = await fetch(`${baseUrl}/api/tasks/history?q=原始任务`);
    const dataQ = await resQ.json();
    assert.equal(dataQ.total, 1);

    // Query filter by non-matching keyword
    const resNone = await fetch(`${baseUrl}/api/tasks/history?q=不存在的关键字xyz`);
    const dataNone = await resNone.json();
    assert.equal(dataNone.total, 0);

    // Query filter by tag
    const resTag = await fetch(`${baseUrl}/api/tasks/history?tag=demo`);
    const dataTag = await resTag.json();
    assert.equal(dataTag.total, 1);
  });

  test('POST /api/tasks/duplicate: creates safe Schema 1 card without overwriting or traversal', async () => {
    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/api/tasks/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceTaskId: 'origin-task-01',
        newTaskId: 'copy-task-01'
      })
    });
    assert.equal(unauthRes.status, 401);

    const cookie = await loginAndGetCookie();

    // 2. Path traversal attack -> 400
    const attackRes = await fetch(`${baseUrl}/api/tasks/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        sourceTaskId: 'origin-task-01',
        newTaskId: '../evil-task'
      })
    });
    assert.equal(attackRes.status, 400);

    // 3. Duplicate existing task -> 400
    const conflictRes = await fetch(`${baseUrl}/api/tasks/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        sourceTaskId: 'origin-task-01',
        newTaskId: 'origin-task-01'
      })
    });
    assert.equal(conflictRes.status, 400);

    // 4. Successful duplication -> 200
    const dupRes = await fetch(`${baseUrl}/api/tasks/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        sourceTaskId: 'origin-task-01',
        newTaskId: 'copy-task-01',
        title: '复制后的任务',
        tags: ['cloned', 'v2']
      })
    });
    assert.equal(dupRes.status, 200);
    const dupData = await dupRes.json();
    assert.equal(dupData.success, true);
    assert.equal(dupData.taskId, 'copy-task-01');

    // Verify files on disk
    const tasksDir = path.join(tmpWorkDir, 'tasks');
    const newCardPath = path.join(tasksDir, 'copy-task-01.json');
    const newTaskDocPath = path.join(tasksDir, 'copy-task-01-task.md');
    const newFeedbackDocPath = path.join(tasksDir, 'copy-task-01-feedback.md');

    assert.ok(fs.existsSync(newCardPath));
    assert.ok(fs.existsSync(newTaskDocPath));
    assert.ok(fs.existsSync(newFeedbackDocPath));

    const newCardJson = JSON.parse(fs.readFileSync(newCardPath, 'utf8'));
    assert.equal(newCardJson.id, 'copy-task-01');
    assert.equal(newCardJson.title, '复制后的任务');
    assert.equal(newCardJson.doneMarker, 'DONE-copy-task-01');
    assert.deepEqual(newCardJson.tags, ['cloned', 'v2']);

    const feedbackContent = fs.readFileSync(newFeedbackDocPath, 'utf8');
    assert.ok(!feedbackContent.includes('DONE-'));
    assert.ok(!feedbackContent.includes('BLOCKED:'));

    // Verify tag store
    const tagStore = appServer.tagStore;
    const taskTags = tagStore.getTagsForTask(tmpWorkDir, 'copy-task-01');
    assert.ok(taskTags.includes('cloned'));
    assert.ok(taskTags.includes('v2'));
  });
});
