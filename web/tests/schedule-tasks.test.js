import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TaskMonitor } from '../lib/task-monitor.js';
import { createServer } from '../server.js';

describe('Task Scheduling & Delayed Execution Unit Tests', () => {
  let tmpDir;
  let monitor;
  let executedCommands = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-unit-test-'));
    executedCommands = [];
    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    // Create a mock card
    const card = {
      schema: 1,
      id: 'task-sched-01',
      title: '定时测试任务',
      source: 'antigravity',
      autoStart: true,
      taskDoc: 'tasks/task-sched-01-task.md',
      feedbackDoc: 'tasks/task-sched-01-feedback.md',
      doneMarker: 'DONE-task-sched-01'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-sched-01.json'), JSON.stringify(card, null, 2), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-sched-01-task.md'), '# 需求\n', 'utf8');

    monitor = new TaskMonitor(
      () => ({
        workDirectory: tmpDir,
        taskSubdirectory: 'tasks',
        pollIntervalSeconds: 1,
        defaultAgent: 'antigravity'
      }),
      null,
      () => [],
      null,
      {
        safeExecFn: async (command, args) => {
          executedCommands.push({ command, args });
          return { pid: 12345, stdout: '', stderr: '', exitCode: 0 };
        }
      }
    );
  });

  afterEach(() => {
    if (monitor) monitor.stop();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('scheduleTasks: delays execution with delayMinutes and delaySeconds', async () => {
    await monitor.refresh();

    // Schedule for 10 minutes in the future
    const snapshot = await monitor.scheduleTasks(['task-sched-01'], { delayMinutes: 10 });
    const task = snapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.ok(task);
    assert.equal(task.isScheduled, true);
    assert.ok(task.scheduledAt);
    assert.match(task.progress, /计划启动中/);

    const schedTime = new Date(task.scheduledAt).getTime();
    const diffMin = (schedTime - Date.now()) / (60 * 1000);
    assert.ok(diffMin >= 9.8 && diffMin <= 10.2, `Expected ~10 minutes, got ${diffMin}`);

    // Verify persisted state in .state/task-sched-01.json
    const stateFile = path.join(tmpDir, '.state', 'task-sched-01.json');
    assert.ok(fs.existsSync(stateFile));
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(saved.State?.ScheduledAt);
    assert.equal(saved.State.ScheduledAt, task.scheduledAt);
  });

  test('scheduleTasks: accepts explicit ISO scheduledAt and rejects invalid or past dates', async () => {
    await monitor.refresh();

    // Future ISO date
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    const snapshot = await monitor.scheduleTasks(['task-sched-01'], { scheduledAt: futureIso });
    const task = snapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, true);
    assert.equal(task.scheduledAt, futureIso);

    // Reject past date
    const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
    await assert.rejects(
      async () => monitor.scheduleTasks(['task-sched-01'], { scheduledAt: pastIso }),
      /定时启动时间必须是未来的时间/
    );

    // Reject invalid format
    await assert.rejects(
      async () => monitor.scheduleTasks(['task-sched-01'], { scheduledAt: 'not-a-date' }),
      /无效的定时启动时间格式/
    );
  });

  test('checkAndAutoTriggerTasks: does NOT trigger task before scheduled time arrives', async () => {
    await monitor.refresh();

    // Schedule for 5 minutes in the future
    await monitor.scheduleTasks(['task-sched-01'], { delayMinutes: 5 });

    // Run trigger check
    const triggered = await monitor.checkAndAutoTriggerTasks(null, monitor.getSettings());
    assert.equal(triggered.length, 0);
    assert.equal(executedCommands.length, 0);

    const task = monitor.currentSnapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, true);
    assert.equal(task.status, 'Waiting');
  });

  test('cancelScheduleTasks: clears scheduledAt and restores normal state', async () => {
    await monitor.refresh();
    await monitor.scheduleTasks(['task-sched-01'], { delayMinutes: 15 });

    let task = monitor.currentSnapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, true);

    const snapshot = await monitor.cancelScheduleTasks(['task-sched-01']);
    task = snapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, false);
    assert.equal(task.scheduledAt, null);

    // Verify .state persistence
    const stateFile = path.join(tmpDir, '.state', 'task-sched-01.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.State?.ScheduledAt, null);
  });

  test('startTasks: immediately clears scheduledAt and begins execution', async () => {
    await monitor.refresh();
    await monitor.scheduleTasks(['task-sched-01'], { delayMinutes: 30 });

    let task = monitor.currentSnapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, true);

    // Explicit start
    const snapshot = await monitor.startTasks(['task-sched-01']);
    task = snapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, false);
    assert.equal(task.scheduledAt, null);
    assert.equal(task.started, true);
  });

  test('stopTask: cancels scheduled start', async () => {
    await monitor.refresh();
    await monitor.scheduleTasks(['task-sched-01'], { delayMinutes: 20 });

    const snapshot = await monitor.stopTask('task-sched-01');
    const task = snapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.stopped, true);
    assert.equal(task.isScheduled, false);
    assert.equal(task.scheduledAt, null);
  });

  test('automatic triggering: executes task once scheduled time arrives via timer', async () => {
    await monitor.refresh();

    // Schedule with a very small delay (200ms)
    await monitor.scheduleTasks(['task-sched-01'], { delaySeconds: 0.2 });

    let task = monitor.currentSnapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, true);

    // Wait for the scheduled timer to fire (approx 350ms)
    await new Promise(resolve => setTimeout(resolve, 450));
    await monitor.refresh();

    task = monitor.currentSnapshot.tasks.find(t => t.id === 'task-sched-01');
    assert.equal(task.isScheduled, false);
    assert.equal(task.scheduledAt, null);
    // Should now have triggered run or enqueued
    assert.ok(task.started || task.execution);
  });
});

describe('Schedule Tasks HTTP Endpoints Integration Tests', () => {
  let tmpDataDir;
  let tmpWorkDir;
  let appServer;
  let baseUrl;

  beforeEach(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-http-data-'));
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-http-work-'));

    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-api-sched-01',
      title: '接口定时任务',
      source: 'antigravity',
      autoStart: true,
      taskDoc: 'tasks/task-api-sched-01-task.md',
      feedbackDoc: 'tasks/task-api-sched-01-feedback.md',
      doneMarker: 'DONE-task-api-sched-01'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-api-sched-01.json'), JSON.stringify(card, null, 2), 'utf8');

    appServer = createServer({
      dataDir: tmpDataDir,
      workDir: tmpWorkDir,
      port: 0
    });

    await appServer.startPromise;
    const addr = appServer.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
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

  test('POST /api/tasks/schedule: schedules multiple tasks and validates input', async () => {
    // 1. Missing ids returns 400
    const resBad = await fetch(`${baseUrl}/api/tasks/schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [], delayMinutes: 10 })
    });
    assert.equal(resBad.status, 400);

    // 2. Valid schedule with delayMinutes
    const resOk = await fetch(`${baseUrl}/api/tasks/schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['task-api-sched-01'], delayMinutes: 20 })
    });
    assert.equal(resOk.status, 200);
    const data = await resOk.json();
    assert.equal(data.success, true);
    assert.equal(data.count, 1);
    const task = data.snapshot.tasks.find(t => t.id === 'task-api-sched-01');
    assert.ok(task);
    assert.equal(task.isScheduled, true);
    assert.ok(task.scheduledAt);

    // 3. GET /api/tasks returns isScheduled and scheduledAt
    const resGet = await fetch(`${baseUrl}/api/tasks`);
    const getJson = await resGet.json();
    const taskGet = getJson.tasks.find(t => t.id === 'task-api-sched-01');
    assert.equal(taskGet.isScheduled, true);
    assert.equal(taskGet.scheduledAt, task.scheduledAt);
  });

  test('POST /api/tasks/cancel-schedule: clears schedule for specified tasks', async () => {
    // First set schedule
    await fetch(`${baseUrl}/api/tasks/schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['task-api-sched-01'], delayMinutes: 15 })
    });

    // Then cancel schedule
    const resCancel = await fetch(`${baseUrl}/api/tasks/cancel-schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['task-api-sched-01'] })
    });
    assert.equal(resCancel.status, 200);
    const data = await resCancel.json();
    assert.equal(data.success, true);
    const task = data.snapshot.tasks.find(t => t.id === 'task-api-sched-01');
    assert.equal(task.isScheduled, false);
    assert.equal(task.scheduledAt, null);
  });
});
