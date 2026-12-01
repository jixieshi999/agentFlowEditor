import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  writeTaskCommandFile,
  readTaskCommandFile,
  buildTaskPrompt
} from '../lib/command-writer.js';
import { TaskMonitor } from '../lib/task-monitor.js';
import { LayoutStore } from '../lib/layout-store.js';
import { ChatService } from '../lib/chat-service.js';
import { ChatStore } from '../lib/chat-store.js';
import { detectAgent } from '../lib/agents.js';

describe('Auto-Trigger Pipeline & Command Writer Tests', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-auto-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('writeTaskCommandFile: writes valid command.txt adhering to schema specification', () => {
    const taskId = 'task-step-02';
    const result = writeTaskCommandFile(tmpDir, taskId, {
      taskSubdirectory: 'tasks',
      agent: 'agy',
      model: 'gpt-6.1-sol',
      parentIds: ['task-step-01'],
      autoTrigger: true
    });

    assert.ok(fs.existsSync(result.filePath));
    const content = fs.readFileSync(result.filePath, 'utf8');

    // 必须包含标准三节标题
    assert.match(content, /【命令】/);
    assert.match(content, /【前置条件】/);
    assert.match(content, /【返回值】/);

    // 包含依赖信息和自动触发说明
    assert.match(content, /task-step-01/);
    assert.match(content, /自动触发模式: 开启/);
    assert.match(content, /--model gpt-6.1-sol/);

    // 绝不能包含敏感 Token/Password
    assert.doesNotMatch(content, /token|password|secret/i);

    // 读取解析测试
    const parsed = readTaskCommandFile(tmpDir, taskId, 'tasks');
    assert.ok(parsed);
    assert.equal(parsed.autoTrigger, true);
    assert.ok(parsed.commandLineText.includes('task-step-02'));
  });

  test('readTaskCommandFile: returns null when file does not exist', () => {
    const res = readTaskCommandFile(tmpDir, 'non-existent', 'tasks');
    assert.equal(res, null);
  });

  test('chatService.createCardFromChat: generates card and pre-writes command.txt without execution', () => {
    const chatStore = new ChatStore();
    const chatService = new ChatService({ chatStore });
    const session = chatStore.create(tmpDir, { title: 'Pipeline Session' });

    const cardInfo = chatService.createCardFromChat(tmpDir, session.id, '实现自动数据同步管道', {
      agent: 'agy',
      model: 'gemini-2.5-pro',
      effort: 'high',
      permission: 'ask',
      parentIds: ['upstream-task-01'],
      autoTrigger: true
    });

    assert.ok(cardInfo.cardId);
    assert.ok(fs.existsSync(cardInfo.cardPath));

    const cardJson = JSON.parse(fs.readFileSync(cardInfo.cardPath, 'utf8'));
    assert.equal(cardJson.autoTrigger, true);
    assert.deepEqual(cardJson.parentIds, ['upstream-task-01']);

    // 必须同步生成了 command.txt
    const cmdPath = path.join(tmpDir, 'tasks', `${cardInfo.cardId}.command.txt`);
    assert.ok(fs.existsSync(cmdPath));

    const cmdData = readTaskCommandFile(tmpDir, cardInfo.cardId, 'tasks');
    assert.ok(cmdData.commandLineText.includes('gemini-2.5-pro'));
    assert.match(cmdData.conditionsText, /upstream-task-01/);
  });

  test('TaskMonitor: automatically triggers downstream task when all upstream parents complete', async (t) => {
    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    // 1. 创建上游任务 01（初始未完成）
    const card01 = {
      schema: 1,
      id: 'task-01',
      title: '上游任务一',
      source: 'agy',
      taskDoc: 'tasks/task-01-task.md',
      feedbackDoc: 'tasks/task-01-feedback.md',
      doneMarker: 'DONE-task-01',
      totalStages: 2
    };
    fs.writeFileSync(path.join(tasksDir, 'task-01.json'), JSON.stringify(card01, null, 2), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-01-task.md'), '# Task 01', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-01-feedback.md'), 'PROGRESS: 1/2 working', 'utf8');

    // 2. 创建下游任务 02（依赖 task-01，配置 autoTrigger: true）
    const card02 = {
      schema: 1,
      id: 'task-02',
      title: '下游任务二',
      source: 'agy',
      taskDoc: 'tasks/task-02-task.md',
      feedbackDoc: 'tasks/task-02-feedback.md',
      doneMarker: 'DONE-task-02',
      parentIds: ['task-01'],
      autoStart: false,
      autoTrigger: true,
      totalStages: 3
    };
    fs.writeFileSync(path.join(tasksDir, 'task-02.json'), JSON.stringify(card02, null, 2), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-02-task.md'), '# Task 02', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-02-feedback.md'), '# Task 02 Feedback\n', 'utf8');

    // 提前为 task-02 预写入 command.txt（生成但不执行）
    writeTaskCommandFile(tmpDir, 'task-02', {
      taskSubdirectory: 'tasks',
      agent: 'agy',
      parentIds: ['task-01'],
      autoTrigger: true
    });

    const layoutStore = new LayoutStore();
    let executedCall = null;
    const mockSafeExec = async (cmd, args) => {
      executedCall = { cmd, args };
      return { exitCode: 0, stdout: 'mock success', stderr: '' };
    };

    const monitor = new TaskMonitor(
      () => ({ workDirectory: tmpDir, taskSubdirectory: 'tasks' }),
      null,
      () => [],
      null,
      {
        layoutStore,
        safeExecFn: mockSafeExec
      }
    );

    t.after(() => monitor.stop());

    // 第一轮扫描：task-01 未完成，task-02 不应当被自动触发
    const snap1 = await monitor.refresh();
    const t2Before = snap1.tasks.find(t => t.id === 'task-02');
    assert.equal(t2Before.status, 'Waiting');
    assert.equal(executedCall, null);

    fs.writeFileSync(path.join(tasksDir, 'task-01.output.json'), JSON.stringify({ schema: 1, taskId: 'task-01', parameters: { ready: true } }));

    // 现在让 task-01 完成（写入 DONE-task-01）
    fs.appendFileSync(path.join(tasksDir, 'task-01-feedback.md'), '\nDONE-task-01\n', 'utf8');

    // 第二轮扫描：检测到 task-01 已 Completed，触发下游任务 task-02
    await monitor.refresh();

    // 等待异步触发完成
    await new Promise(r => setTimeout(r, 100));

    // 验证 task-02 已被触发启动
    const entry02 = monitor.entries.get('task-02');
    assert.equal(entry02.state.started, true);
    assert.ok(entry02.state.autoTriggeredAt);

    // 看板不得写入只读反馈文档；执行状态存入自有 .state
    const fb02 = fs.readFileSync(path.join(tasksDir, 'task-02-feedback.md'), 'utf8');
    assert.equal(fb02, '# Task 02 Feedback\n');
    assert.equal(entry02.run.status, 'AwaitingCompletion');

    // 验证 mockSafeExec 被调用启动 CLI 命令
    assert.ok(executedCall);
    assert.ok(executedCall.args.some(a => a.includes('task-02')));
  });

  test('detectAgent & registry: provides installed boolean compatible with frontend', async () => {
    const mockSafeExec = async (cmd, args) => {
      if (args.includes('--version')) {
        return { exitCode: 0, stdout: '1.2.3', stderr: '' };
      }
      return { exitCode: 0, stdout: 'C:\\bin\\agy.exe\n', stderr: '' };
    };

    const res = await detectAgent({ id: 'antigravity', command: 'agy' }, null, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.status, 'installed');
    assert.equal(res.installed, true);
    assert.equal(res.version, '1.2.3');
  });

  test('Proxy injection: TaskMonitor and ChatService inject proxy env vars into agent CLI process before launch', async () => {
    let capturedMonitorOptions = null;
    const mockMonitorSafeExec = async (cmd, args, options) => {
      capturedMonitorOptions = options;
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    };

    const proxySettings = {
      workDirectory: tmpDir,
      taskSubdirectory: 'tasks',
      proxyEnabled: true,
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'socks5://127.0.0.1:10808',
      noProxy: 'localhost,127.0.0.1'
    };

    const monitor = new TaskMonitor(
      () => proxySettings,
      null,
      () => [],
      null,
      { safeExecFn: mockMonitorSafeExec }
    );

    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-proxy-01',
      title: '代理执行任务',
      taskDoc: 'tasks/task-proxy-01-task.md',
      feedbackDoc: 'tasks/task-proxy-01-feedback.md',
      agent: 'antigravity'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-proxy-01-task.md'), '# Task', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-proxy-01-feedback.md'), '# Feedback', 'utf8');

    // 触发任务进程启动
    monitor.runTaskProcess({ card }, 'agy "执行任务"', tmpDir);
    await new Promise(r => setTimeout(r, 80));

    // 验证 TaskMonitor 在启动进程前注入了代理环境变量
    assert.ok(capturedMonitorOptions, 'safeExecFn 应被调用');
    assert.ok(capturedMonitorOptions.env, 'safeExecFn 应收到 env 参数');
    assert.equal(capturedMonitorOptions.env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(capturedMonitorOptions.env.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(capturedMonitorOptions.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(capturedMonitorOptions.env.https_proxy, 'http://127.0.0.1:7890');
    assert.equal(capturedMonitorOptions.env.ALL_PROXY, 'socks5://127.0.0.1:10808');
    assert.equal(capturedMonitorOptions.env.all_proxy, 'socks5://127.0.0.1:10808');
    assert.equal(capturedMonitorOptions.env.NO_PROXY, 'localhost,127.0.0.1');

    // 验证 ChatService 在调用 Agent CLI 时也注入了代理环境变量
    let capturedChatOptions = null;
    const mockChatSafeExec = async (cmd, args, options) => {
      capturedChatOptions = options;
      return { exitCode: 0, stdout: 'Agent 回复测试', stderr: '' };
    };

    const mockSettingsStore = {
      load: () => proxySettings
    };
    const mockAgentService = {
      detectAll: async () => [{ id: 'antigravity', command: 'agy', path: 'C:\\bin\\agy.exe', installed: true }],
      detectOne: async () => ({ status: 'installed', path: 'C:\\bin\\agy.exe', command: 'agy' })
    };
    const chatStore = new ChatStore();
    const chat = chatStore.create(tmpDir, { title: '测试会话' });

    const chatService = new ChatService({
      chatStore,
      safeExecFn: mockChatSafeExec,
      agentService: mockAgentService,
      settingsStore: mockSettingsStore
    });

    await chatService.sendMessage(tmpDir, chat.id, {
      content: '你好，请帮我分析代码',
      agent: 'antigravity'
    });

    assert.ok(capturedChatOptions, 'ChatService safeExecFn 应被调用');
    assert.ok(capturedChatOptions.env, 'ChatService 应传递代理 env');
    assert.equal(capturedChatOptions.env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(capturedChatOptions.env.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(capturedChatOptions.env.ALL_PROXY, 'socks5://127.0.0.1:10808');
  });

  test('TaskMonitor.executeRun: automatically injects configured default model and effort when omitted in command.txt for agy', async () => {
    let executedCmd = null;
    let executedArgs = null;
    const mockSafeExec = async (cmd, args) => {
      executedCmd = cmd;
      executedArgs = args;
      return { exitCode: 0, stdout: 'DONE', stderr: '' };
    };

    const settings = {
      workDirectory: tmpDir,
      taskSubdirectory: 'tasks',
      defaultAgent: 'antigravity',
      agentDefaults: {
        antigravity: {
          model: 'gemini-3.8-flash-high',
          effort: 'high',
          permission: 'ask'
        }
      }
    };

    const monitor = new TaskMonitor(
      () => settings,
      null,
      () => [],
      null,
      { safeExecFn: mockSafeExec }
    );

    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-inject-agy-01',
      title: 'Agy 自动注入测试',
      source: 'agy',
      totalStages: 1,
      doneMarker: 'DONE-task-inject-agy-01',
      taskDoc: 'tasks/task-inject-agy-01-task.md',
      feedbackDoc: 'tasks/task-inject-agy-01-feedback.md',
      agent: 'antigravity'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-inject-agy-01.json'), JSON.stringify(card), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-agy-01-task.md'), '# Task Doc', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-agy-01-feedback.md'), '# Feedback Doc', 'utf8');

    // 写入无 model、无 effort 的命令文件
    const cmdContent = [
      '【命令】',
      'agy --dangerously-skip-permissions --print "请根据 tasks/task-inject-agy-01-task.md 完成任务，回馈写入 tasks/task-inject-agy-01-feedback.md，全部通过后输出 DONE-task-inject-agy-01"',
      '',
      '【前置条件】',
      `- 工作目录: ${tmpDir}`,
      '- 依赖前置任务: 无',
      '- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）',
      '- 网络代理: 未配置',
      '',
      '【返回值】',
      '等待执行完成',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-agy-01.command.txt'), cmdContent, 'utf8');

    await monitor.refresh();

    const run = monitor.runs.enqueue(tmpDir, 'task-inject-agy-01', { fingerprint: 'fp-1' });
    run.attempt = 1;
    run.attempts = [{ attempt: 1 }];
    await monitor.executeRun(run, {});

    assert.equal(executedCmd, 'agy');
    assert.ok(executedArgs.includes('--model'), '应自动注入 --model');
    assert.equal(executedArgs[executedArgs.indexOf('--model') + 1], 'gemini-3.8-flash-high');
    assert.ok(executedArgs.includes('--effort'), '应自动注入 --effort');
    assert.equal(executedArgs[executedArgs.indexOf('--effort') + 1], 'high');
    assert.ok(executedArgs.includes('--dangerously-skip-permissions'));
    // 验证 --model 和 --effort 插入在 --print 之前
    const printIdx = executedArgs.indexOf('--print');
    assert.ok(executedArgs.indexOf('--model') < printIdx, '--model 必须位于 --print 前');
    assert.ok(executedArgs.indexOf('--effort') < printIdx, '--effort 必须位于 --print 前');
  });

  test('TaskMonitor.executeRun: automatically injects configured default model into codex exec when omitted in command.txt', async () => {
    let executedCmd = null;
    let executedArgs = null;
    const mockSafeExec = async (cmd, args) => {
      executedCmd = cmd;
      executedArgs = args;
      return { exitCode: 0, stdout: 'DONE', stderr: '' };
    };

    const settings = {
      workDirectory: tmpDir,
      taskSubdirectory: 'tasks',
      defaultAgent: 'codex',
      agentDefaults: {
        codex: {
          model: 'gpt-6.2-sol',
          effort: null,
          permission: 'ask'
        }
      }
    };

    const monitor = new TaskMonitor(
      () => settings,
      null,
      () => [],
      null,
      { safeExecFn: mockSafeExec }
    );

    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-inject-codex-01',
      title: 'Codex 自动注入测试',
      source: 'codex',
      totalStages: 1,
      doneMarker: 'DONE-task-inject-codex-01',
      taskDoc: 'tasks/task-inject-codex-01-task.md',
      feedbackDoc: 'tasks/task-inject-codex-01-feedback.md',
      agent: 'codex'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-inject-codex-01.json'), JSON.stringify(card), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-codex-01-task.md'), '# Task Doc', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-codex-01-feedback.md'), '# Feedback Doc', 'utf8');

    // 写入标准 codex 任务卡片命令（无 -m，无 --effort）
    const cmdContent = [
      '【命令】',
      'codex exec -s workspace-write --skip-git-repo-check "请根据 tasks/task-inject-codex-01-task.md 完成任务，回馈写入 tasks/task-inject-codex-01-feedback.md，全部通过后输出 DONE-task-inject-codex-01"',
      '',
      '【前置条件】',
      `- 工作目录: ${tmpDir}`,
      '- 依赖前置任务: 无',
      '- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）',
      '- 网络代理: 未配置',
      '',
      '【返回值】',
      '等待执行完成',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(tasksDir, 'task-inject-codex-01.command.txt'), cmdContent, 'utf8');

    await monitor.refresh();

    const run = monitor.runs.enqueue(tmpDir, 'task-inject-codex-01', { fingerprint: 'fp-2' });
    run.attempt = 1;
    run.attempts = [{ attempt: 1 }];
    await monitor.executeRun(run, {});

    assert.equal(executedCmd, 'codex');
    assert.ok(executedArgs.includes('-m'), '应自动注入 -m');
    assert.equal(executedArgs[executedArgs.indexOf('-m') + 1], 'gpt-6.2-sol');
    assert.ok(!executedArgs.includes('--effort'), 'Codex 不支持 --effort，不应包含');
    assert.ok(executedArgs.includes('exec'));
    assert.ok(executedArgs.includes('-s'));
    assert.ok(executedArgs.includes('workspace-write'));
    assert.ok(executedArgs.includes('--skip-git-repo-check'));
  });

  test('TaskMonitor.executeRun: respects taskExecStore override over defaults and command.txt', async () => {
    let executedArgs = null;
    const mockSafeExec = async (cmd, args) => {
      executedArgs = args;
      return { exitCode: 0, stdout: 'DONE', stderr: '' };
    };

    const settings = {
      workDirectory: tmpDir,
      taskSubdirectory: 'tasks',
      defaultAgent: 'antigravity',
      agentDefaults: {
        antigravity: {
          model: 'gemini-3.8-flash-high',
          effort: 'high',
          permission: 'ask'
        }
      }
    };

    const mockTaskExecStore = {
      get: (workDir, taskId) => ({
        model: 'gemini-3.8-flash-low',
        effort: 'low'
      })
    };

    const monitor = new TaskMonitor(
      () => settings,
      null,
      () => [],
      null,
      { safeExecFn: mockSafeExec, taskExecStore: mockTaskExecStore }
    );

    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-override-01',
      title: 'Override 测试',
      source: 'agy',
      totalStages: 1,
      doneMarker: 'DONE-task-override-01',
      taskDoc: 'tasks/task-override-01-task.md',
      feedbackDoc: 'tasks/task-override-01-feedback.md',
      agent: 'antigravity'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-override-01.json'), JSON.stringify(card), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-override-01-task.md'), '# Task Doc', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-override-01-feedback.md'), '# Feedback Doc', 'utf8');

    const cmdContent = [
      '【命令】',
      'agy --dangerously-skip-permissions --print "请根据 tasks/task-override-01-task.md 完成任务，回馈写入 tasks/task-override-01-feedback.md，全部通过后输出 DONE-task-override-01"',
      '',
      '【前置条件】',
      `- 工作目录: ${tmpDir}`,
      '- 依赖前置任务: 无',
      '- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）',
      '- 网络代理: 未配置',
      '',
      '【返回值】',
      '等待执行完成',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(tasksDir, 'task-override-01.command.txt'), cmdContent, 'utf8');

    await monitor.refresh();

    const run = monitor.runs.enqueue(tmpDir, 'task-override-01', { fingerprint: 'fp-override' });
    run.attempt = 1;
    run.attempts = [{ attempt: 1 }];
    await monitor.executeRun(run, {});

    assert.ok(executedArgs.includes('--model'));
    assert.equal(executedArgs[executedArgs.indexOf('--model') + 1], 'gemini-3.8-flash-low');
    assert.ok(executedArgs.includes('--effort'));
    assert.equal(executedArgs[executedArgs.indexOf('--effort') + 1], 'low');
  });

  test('TaskMonitor.executeRun: rebuilds command for overridden agent when command.txt targets another CLI', async () => {
    let executedCmd = null;
    let executedArgs = null;
    const mockSafeExec = async (cmd, args) => {
      executedCmd = cmd;
      executedArgs = args;
      return { exitCode: 0, stdout: 'DONE', stderr: '' };
    };

    const settings = {
      workDirectory: tmpDir,
      taskSubdirectory: 'tasks',
      defaultAgent: 'antigravity',
      agentDefaults: {
        antigravity: { model: 'gemini-3.8-flash-high', effort: 'high', permission: 'ask' },
        codex: { model: 'gpt-6.1-sol', effort: null, permission: 'ask' }
      }
    };

    const mockTaskExecStore = {
      get: () => ({
        agent: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'max',
        permission: 'auto'
      })
    };

    const monitor = new TaskMonitor(
      () => settings,
      null,
      () => [],
      null,
      { safeExecFn: mockSafeExec, taskExecStore: mockTaskExecStore }
    );

    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card = {
      schema: 1,
      id: 'task-switch-exec-01',
      title: '切换 Agent 防错测试',
      source: 'agy',
      agent: 'antigravity',
      totalStages: 1,
      doneMarker: 'DONE-task-switch-exec-01',
      taskDoc: 'tasks/task-switch-exec-01.task.md',
      feedbackDoc: 'tasks/task-switch-exec-01.feedback.md'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-switch-exec-01.json'), JSON.stringify(card), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'task-switch-exec-01.task.md'), '# Task Doc', 'utf8');

    const customPrompt = '先读取 AGENT_TASK_INPUT 再执行任务单 tasks/task-switch-exec-01.task.md';
    fs.writeFileSync(path.join(tasksDir, 'task-switch-exec-01.command.txt'), [
      '【命令】',
      `agy --print "${customPrompt}"`,
      '',
      '【前置条件】',
      `- 工作目录: ${tmpDir}`,
      '',
      '【返回值】',
      '待执行结束后补充',
      ''
    ].join('\n'), 'utf8');

    await monitor.refresh();
    const run = monitor.runs.enqueue(tmpDir, 'task-switch-exec-01', { fingerprint: 'fp-switch' });
    run.attempt = 1;
    run.attempts = [{ attempt: 1 }];
    await monitor.executeRun(run, {});

    assert.equal(executedCmd, 'codex');
    assert.equal(executedArgs[0], 'exec');
    assert.ok(executedArgs.includes('-m'));
    assert.equal(executedArgs[executedArgs.indexOf('-m') + 1], 'gpt-6.2-sol');
    assert.ok(!executedArgs.includes('--effort'));
    assert.equal(executedArgs.at(-1), customPrompt);
  });
});
