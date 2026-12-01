import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('E2E HTTP & SSE Integration Tests', () => {
  let appInstance = null;
  const testPort = 38291;
  const baseUrl = `http://127.0.0.1:${testPort}`;
  const tmpDir = path.join(os.tmpdir(), `atb-e2e-${Date.now()}`);

  before(async () => {
    fs.mkdirSync(path.join(tmpDir, 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });

    // Create a mock card
    const card = {
      schema: 1,
      id: 'e2e-task-01',
      title: 'E2E 验证任务',
      source: 'codex',
      createdAt: new Date().toISOString(),
      repoRoot: '.',
      taskDoc: 'docs/task.md',
      feedbackDoc: 'docs/feedback.md',
      doneMarker: 'DONE-e2e-task-01',
      blockedPrefix: 'BLOCKED:',
      progressPrefix: 'PROGRESS:',
      totalStages: 3
    };
    fs.writeFileSync(path.join(tmpDir, 'tasks', 'e2e-task-01.json'), JSON.stringify(card), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'docs', 'feedback.md'), '# 进展\nPROGRESS: 第一步完成\n', 'utf8');

    // Create and start server in-process
    appInstance = createServer({
      port: testPort,
      workDir: tmpDir,
      dataDir: tmpDir,
      safeExecFn: async (_command, _args, options) => { options?.onSpawn?.({ pid: null }); return { exitCode: 0, stdout: '', stderr: '' }; }
    });
    await appInstance.startPromise;
  });

  after(async () => {
    if (appInstance) {
      await appInstance.close();
      appInstance = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('GET /api/tasks returns valid snapshot with tasks', async () => {
    const res = await fetch(`${baseUrl}/api/tasks`);
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.ok(data.scannedAt);
    assert.equal(data.count, 1);
    assert.equal(data.tasks[0].id, 'e2e-task-01');
    assert.equal(data.tasks[0].status, 'Running');
    assert.equal(data.tasks[0].completedStages, 1);
  });

  test('Tasks in snapshot are sorted descending by createdAt (newest first)', async () => {
    // Add an older card and a newer card
    const olderCard = {
      schema: 1,
      id: 'e2e-task-older',
      title: '旧任务',
      source: 'codex',
      createdAt: '2026-11-01T00:00:00.000Z',
      feedbackDoc: 'docs/fb-older.md',
      doneMarker: 'DONE-older'
    };
    const newerCard = {
      schema: 1,
      id: 'e2e-task-newer',
      title: '新任务',
      source: 'codex',
      createdAt: '2026-11-06T18:00:00.000Z',
      feedbackDoc: 'docs/fb-newer.md',
      doneMarker: 'DONE-newer'
    };
    fs.writeFileSync(path.join(tmpDir, 'tasks', 'e2e-task-older.json'), JSON.stringify(olderCard), 'utf8');
    await new Promise(r => setTimeout(r, 25));
    fs.writeFileSync(path.join(tmpDir, 'tasks', 'e2e-task-newer.json'), JSON.stringify(newerCard), 'utf8');

    const refreshRes = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    const data = await refreshRes.json();
    assert.ok(data.tasks.length >= 3);
    const idxNewer = data.tasks.findIndex(t => t.id === 'e2e-task-newer');
    const idxOlder = data.tasks.findIndex(t => t.id === 'e2e-task-older');
    assert.ok(idxNewer >= 0 && idxOlder >= 0);
    assert.ok(idxNewer < idxOlder, 'newer card should come before older card in descending order');

    // Clean up temporary extra cards
    fs.unlinkSync(path.join(tmpDir, 'tasks', 'e2e-task-older.json'));
    fs.unlinkSync(path.join(tmpDir, 'tasks', 'e2e-task-newer.json'));
    await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
  });

  test('GET /api/tasks/:id returns details, feedback doc, and command file content', async () => {
    // Write command text file: <cardDir>/<id>.command.txt
    const cmdFile = path.join(tmpDir, 'tasks', 'e2e-task-01.command.txt');
    fs.writeFileSync(cmdFile, 'node runner.js --task e2e-task-01 --model test-agent', 'utf8');

    const res = await fetch(`${baseUrl}/api/tasks/e2e-task-01`);
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.task.id, 'e2e-task-01');
    assert.match(data.feedbackDocContent, /PROGRESS: 第一步完成/);
    assert.equal(data.commandContent, 'node runner.js --task e2e-task-01 --model test-agent');
    assert.equal(data.commandPath, cmdFile);
  });

  test('GET /api/settings/prompt returns agent collaborative prompt', async () => {
    const res = await fetch(`${baseUrl}/api/settings/prompt?taskSubdirectory=my-agent-tasks`);
    assert.equal(res.status, 200);
    const text = await res.text();

    assert.match(text, /任务看板 Agent 统一协作协议/);
    assert.match(text, /DONE-任务唯一标识/);
    assert.match(text, /"taskDoc": "my-agent-tasks\/任务单文件名\.md"/);
    assert.match(text, /"feedbackDoc": "my-agent-tasks\/回馈文档文件名\.md"/);
  });

  test('GET /api/settings/protocol returns valid JSON schema', async () => {
    const res = await fetch(`${baseUrl}/api/settings/protocol`);
    assert.equal(res.status, 200);
    const json = await res.json();

    assert.equal(json.protocolVersion, 1);
    assert.ok(json.supportedSources.length > 0);
  });

  test('GET /api/events delivers real-time SSE stream', async () => {
    await new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/);

        res.on('data', (chunk) => {
          const str = chunk.toString();
          if (str.includes('data:')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (e) => {
        if (e.code === 'ECONNRESET') {
          resolve();
        } else {
          reject(e);
        }
      });
    });
  });

  test('POST /api/tasks/:id/stop and resume updates task state', async () => {
    // Stop
    const stopRes = await fetch(`${baseUrl}/api/tasks/e2e-task-01/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    const stopData = await stopRes.json();
    const stoppedTask = stopData.tasks.find(t => t.id === 'e2e-task-01');
    assert.equal(stoppedTask.stopped, true);
    assert.equal(stoppedTask.status, 'Stopped');

    // Resume
    const resumeRes = await fetch(`${baseUrl}/api/tasks/e2e-task-01/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    const resumeData = await resumeRes.json();
    const resumedTask = resumeData.tasks.find(t => t.id === 'e2e-task-01');
    assert.equal(resumedTask.stopped, false);
    assert.equal(resumedTask.status, 'Running');
  });

  test('Task transitions to Completed with full progress when DONE marker is written', async () => {
    // Append more stages and DONE marker
    const feedbackPath = path.join(tmpDir, 'docs', 'feedback.md');
    fs.writeFileSync(feedbackPath, '# 进展\nPROGRESS: 第一步完成\nPROGRESS: 第二步完成\nPROGRESS: 第三步完成\nDONE-e2e-task-01\n', 'utf8');

    // Trigger refresh
    const refreshRes = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    assert.equal(refreshRes.status, 200);
    const data = await refreshRes.json();

    const task = data.tasks.find(t => t.id === 'e2e-task-01');
    assert.equal(task.status, 'Completed');
    assert.equal(task.progress, '已完成');
    assert.equal(task.completedStages, 3);
  });

  test('Workspace directories API: list, add, avoid duplicate, switch, handle missing, remove', async () => {
    // 1. Initial list
    const listRes = await fetch(`${baseUrl}/api/directories`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.directories.length, 1);
    assert.equal(listData.current, path.resolve(tmpDir));

    // 2. Add second directory with alias
    const secondTmp = path.join(tmpDir, 'second-workspace');
    fs.mkdirSync(secondTmp, { recursive: true });
    const addRes = await fetch(`${baseUrl}/api/directories/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: secondTmp, alias: '我的备用项目' })
    });
    assert.equal(addRes.status, 200);
    const addData = await addRes.json();
    assert.equal(addData.directories.length, 2);
    assert.equal(addData.current, path.resolve(secondTmp));
    const addedItem = addData.directories.find(d => d.path === path.resolve(secondTmp));
    assert.equal(addedItem.alias, '我的备用项目');
    assert.equal(addedItem.name, '我的备用项目');

    // 3. Prevent duplicate addition
    const dupRes = await fetch(`${baseUrl}/api/directories/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: secondTmp })
    });
    assert.equal(dupRes.status, 400);
    const dupData = await dupRes.json();
    assert.match(dupData.error, /已在列表中/);

    // 4. Switch to non-existent directory
    const missingDir = path.join(tmpDir, 'non-existent-dir-xyz');
    const switchMissingRes = await fetch(`${baseUrl}/api/directories/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: missingDir })
    });
    assert.equal(switchMissingRes.status, 200);
    const missingData = await switchMissingRes.json();
    assert.equal(missingData.current, path.resolve(missingDir));
    assert.ok(missingData.snapshot.message.includes('不存在'));

    // 5. Switch back to original valid directory
    const switchBackRes = await fetch(`${baseUrl}/api/directories/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: tmpDir })
    });
    assert.equal(switchBackRes.status, 200);

    // 6. Remove the missing directory
    const removeRes = await fetch(`${baseUrl}/api/directories/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: missingDir })
    });
    assert.equal(removeRes.status, 200);
    const removeData = await removeRes.json();
    assert.ok(!removeData.directories.some(d => d.path === path.resolve(missingDir)));
  });

  test('Mobile viewport responsiveness: merged table/flow mode buttons remain visible and styled', () => {
    const htmlPath = path.resolve(__dirname, '../public/index.html');
    const cssPath = path.resolve(__dirname, '../public/css/style.css');

    const html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');

    // 1. Verify old 3-tab view-switch is removed and table mode is merged to the left of serpentine/fan inside canvas-mode-switch
    assert.doesNotMatch(html, /class="view-switch"/);
    assert.doesNotMatch(html, /data-view="grid"/);
    assert.doesNotMatch(html, /data-view="canvas"/);
    assert.match(html, /class="canvas-mode-switch"/);

    const tableIdx = html.indexOf('data-layout-mode="table"');
    const serpIdx = html.indexOf('data-layout-mode="serpentine"');
    const fanIdx = html.indexOf('data-layout-mode="fan"');
    assert.ok(tableIdx > 0 && serpIdx > tableIdx && fanIdx > serpIdx, 'table mode button must appear to the left of serpentine and fan tabs');
    assert.match(html, /data-layout-mode="table"[^>]*>☰ 列表/);
    assert.match(html, /data-layout-mode="serpentine"[^>]*>〰️ S形/);
    assert.match(html, /data-layout-mode="fan"[^>]*>🌿 扇形/);

    // 2. Extract @media (max-width: 768px) block from style.css
    const mediaBlockMatch = css.match(/@media\s*\(\s*max-width:\s*768px\s*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(mediaBlockMatch, 'Mobile media query block must exist');
    const mediaCss = mediaBlockMatch[1];

    // 3. Ensure canvas-mode-switch is NOT hidden on mobile
    assert.doesNotMatch(mediaCss, /\.canvas-mode-switch\s*\{[^}]*display:\s*none/s, '.canvas-mode-switch must not be hidden on mobile screens');
    assert.match(mediaCss, /\.canvas-mode-switch\s*\{[^}]*display:\s*inline-flex/s, '.canvas-mode-switch must be explicitly visible on mobile');

    // 4. Ensure table-container is not display: none on mobile
    assert.doesNotMatch(mediaCss, /\.table-container\s*\{[^}]*display:\s*none/s, '.table-container must not be hidden on mobile');
  });

  test('Status multi-select filter structure and filtering logic are properly implemented', () => {
    const htmlPath = path.resolve(__dirname, '../public/index.html');
    const cssPath = path.resolve(__dirname, '../public/css/style.css');
    const appJsPath = path.resolve(__dirname, '../public/js/app.js');

    const html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');
    const appJs = fs.readFileSync(appJsPath, 'utf8');

    // 1. Verify HTML elements for status multi-select
    assert.match(html, /class="[^"]*status-filter-wrap[^"]*"/);
    assert.match(html, /id="btn-status-filter-toggle"/);
    assert.match(html, /id="status-filter-dropdown"/);
    assert.match(html, /id="status-filter-list"/);
    assert.match(html, /id="btn-select-all-status"/);
    assert.match(html, /id="btn-clear-status-filter"/);
    assert.match(html, /id="status-filter-count-badge"/);

    // 2. Verify CSS classes are defined
    assert.match(css, /\.status-filter-wrap/);
    assert.match(css, /\.status-filter-btn/);
    assert.match(css, /\.status-filter-dropdown/);

    // 3. Verify app.js supports selectedStatuses Set and multi-status matching
    assert.match(appJs, /this\.selectedStatuses\s*=\s*new Set\(\)/);
    assert.match(appJs, /renderStatusFilterDropdown\(\)/);
    assert.match(appJs, /this\.selectedStatuses\.has/);

    // 4. Verify pure filtering logic simulation
    const mockTasks = [
      { id: 'T-1', status: 'Waiting', stopped: false },
      { id: 'T-2', status: 'Running', stopped: false },
      { id: 'T-3', status: 'Completed', stopped: false },
      { id: 'T-4', status: 'Blocked', stopped: false },
      { id: 'T-5', status: 'Running', stopped: true }
    ];

    const filterTasks = (tasks, selectedStatuses) => {
      return tasks.filter(t => {
        if (!selectedStatuses || selectedStatuses.size === 0) return true;
        const taskStatus = (t.status || '').toLowerCase();
        for (const s of selectedStatuses) {
          if (s === 'stopped' && t.stopped) return true;
          if (s !== 'stopped' && taskStatus === s) return true;
        }
        return false;
      });
    };

    // When empty set, all tasks return
    assert.equal(filterTasks(mockTasks, new Set()).length, 5);

    // When selecting single status 'waiting'
    const waitingOnly = filterTasks(mockTasks, new Set(['waiting']));
    assert.equal(waitingOnly.length, 1);
    assert.equal(waitingOnly[0].id, 'T-1');

    // When multi-selecting 'waiting' and 'completed'
    const multiMatch = filterTasks(mockTasks, new Set(['waiting', 'completed']));
    assert.equal(multiMatch.length, 2);
    assert.deepEqual(multiMatch.map(t => t.id).sort(), ['T-1', 'T-3']);

    // When selecting 'stopped'
    const stoppedOnly = filterTasks(mockTasks, new Set(['stopped']));
    assert.equal(stoppedOnly.length, 1);
    assert.equal(stoppedOnly[0].id, 'T-5');
  });
});
