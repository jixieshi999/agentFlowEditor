import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { parseCard } from '../lib/card-parser.js';

describe('CardParser Tests', () => {
  const dummyWorkDir = 'C:\\dummy\\work';

  test('Valid Schema 1 card parses successfully', () => {
    const json = JSON.stringify({
      schema: 1,
      id: 'task-01',
      title: '示例任务',
      source: 'codex',
      createdAt: '2026-11-05T12:00:00Z',
      feedbackDoc: 'docs/fb.md',
      doneMarker: 'DONE-01'
    });

    const result = parseCard(json, 'C:\\dummy\\work\\tasks\\task-01.json', dummyWorkDir);
    assert.ok(result.card);
    assert.equal(result.card.id, 'task-01');
    assert.equal(result.card.title, '示例任务');
    assert.equal(result.card.sourceGroup, 'codex');
    assert.equal(result.error, null);
  });

  test('Rejects non-schema 1 cards', () => {
    const json = JSON.stringify({
      schema: 2,
      id: 'task-02',
      title: '版本不对',
      source: 'codex',
      createdAt: '2026-11-05T12:00:00Z',
      feedbackDoc: 'docs/fb.md',
      doneMarker: 'DONE-02'
    });

    const result = parseCard(json, 'C:\\dummy\\work\\tasks\\task-02.json', dummyWorkDir);
    assert.equal(result.card, null);
    assert.match(result.error, /不支持该版本/);
  });

  test('Rejects invalid Windows filename or reserved id', () => {
    const reserved = ['CON', 'PRN', 'AUX', 'NUL', 'COM1'];
    for (const id of reserved) {
      const json = JSON.stringify({
        schema: 1,
        id,
        title: '保留字',
        source: 'codex',
        createdAt: '2026-11-05T12:00:00Z',
        feedbackDoc: 'docs/fb.md',
        doneMarker: 'DONE'
      });
      const result = parseCard(json, `C:\\dummy\\work\\tasks\\${id}.json`, dummyWorkDir);
      assert.equal(result.card, null);
      assert.match(result.error, /id 必须可用作状态文件名/);
    }
  });

  test('Rejects environment secret files', () => {
    const json = JSON.stringify({
      schema: 1,
      id: 'task-leak',
      title: '尝试读取环境机密',
      source: 'codex',
      createdAt: '2026-11-05T12:00:00Z',
      feedbackDoc: '.env',
      doneMarker: 'DONE'
    });

    const result = parseCard(json, 'C:\\dummy\\work\\tasks\\task-leak.json', dummyWorkDir);
    assert.equal(result.card, null);
    assert.match(result.error, /不得引用环境机密文件/);
  });

  test('Groups unknown source as other and preserves warnings', () => {
    const json = JSON.stringify({
      schema: 1,
      id: 'task-custom',
      title: '自定义 Agent',
      source: 'my-special-llm',
      createdAt: '2026-11-05T12:00:00Z',
      feedbackDoc: 'docs/fb.md',
      doneMarker: 'DONE'
    });

    const result = parseCard(json, 'C:\\dummy\\work\\tasks\\task-custom.json', dummyWorkDir);
    assert.ok(result.card);
    assert.equal(result.card.sourceGroup, 'other');
    assert.equal(result.card.source, 'my-special-llm');
    assert.ok(result.warnings.some(w => w.includes('other 分组')));
  });

  test('Resolves feedbackDoc and taskDoc correctly relative to repoRoot or workDirectory', () => {
    // Case 1: explicit repoRoot
    const jsonWithRepo = JSON.stringify({
      schema: 1,
      id: 'task-paths-01',
      title: '路径解析测试1',
      source: 'codex',
      createdAt: '2026-11-06T10:00:00Z',
      repoRoot: process.platform === 'win32' ? 'C:\\custom\\repo' : '/tmp/custom/repo',
      taskDoc: 'docs/task.md',
      feedbackDoc: 'docs/feedback.md',
      doneMarker: 'DONE'
    });
    const result1 = parseCard(jsonWithRepo, 'C:\\dummy\\work\\tasks\\task-paths-01.json', dummyWorkDir);
    assert.ok(result1.card);
    const expectedRepo = path.resolve(process.platform === 'win32' ? 'C:\\custom\\repo' : '/tmp/custom/repo');
    assert.equal(result1.card.repoRoot, expectedRepo);
    assert.equal(result1.card.taskDoc, path.resolve(expectedRepo, 'docs/task.md'));
    assert.equal(result1.card.feedbackDoc, path.resolve(expectedRepo, 'docs/feedback.md'));

    // Case 2: default repoRoot defaults to workDirectory (not parent)
    const jsonNoRepo = JSON.stringify({
      schema: 1,
      id: 'task-paths-02',
      title: '路径解析测试2',
      source: 'codex',
      createdAt: '2026-11-06T10:00:00Z',
      taskDoc: 'docs/task.md',
      feedbackDoc: 'docs/feedback.md',
      doneMarker: 'DONE'
    });
    const result2 = parseCard(jsonNoRepo, 'C:\\dummy\\work\\tasks\\task-paths-02.json', dummyWorkDir);
    assert.ok(result2.card);
    assert.equal(result2.card.repoRoot, path.resolve(dummyWorkDir));
    assert.equal(result2.card.taskDoc, path.resolve(dummyWorkDir, 'docs/task.md'));
    assert.equal(result2.card.feedbackDoc, path.resolve(dummyWorkDir, 'docs/feedback.md'));
  });

  test('Resolves feedbackDoc relative to card directory if existing there', () => {
    const tmp = path.join(os.tmpdir(), `atb-card-test-${Date.now()}`);
    const cardDir = path.join(tmp, 'my-tasks');
    fs.mkdirSync(cardDir, { recursive: true });
    const fbPath = path.join(cardDir, 'local-feedback.md');
    fs.writeFileSync(fbPath, 'content', 'utf8');

    const json = JSON.stringify({
      schema: 1,
      id: 'task-local',
      title: '本地路径测试',
      source: 'codex',
      createdAt: '2026-11-06T10:00:00Z',
      feedbackDoc: 'local-feedback.md',
      doneMarker: 'DONE'
    });

    const cardPath = path.join(cardDir, 'task-local.json');
    const result = parseCard(json, cardPath, tmp);
    assert.ok(result.card);
    assert.equal(result.card.feedbackDoc, fbPath);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
