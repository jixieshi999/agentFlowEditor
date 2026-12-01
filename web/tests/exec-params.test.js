import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  buildCommand,
  resolveEffectiveSettings,
  argsToCommandLineText,
  EFFORT_LEVELS,
  PERMISSION_LEVELS,
  AGENT_PARAM_MAPPINGS,
  getAgentParamMapping
} from '../lib/agent-params.js';
import { TaskExecStore } from '../lib/task-exec-store.js';
import { parseCard } from '../lib/card-parser.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('Agent Param Mappings & buildCommand Unit Tests', () => {
  test('constants define unified effort and permission levels', () => {
    assert.deepEqual(EFFORT_LEVELS, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.deepEqual(PERMISSION_LEVELS, ['ask', 'accept-edits', 'plan', 'auto']);
  });

  test('antigravity (agy): correctly maps all effort and permission tiers to CLI flags', () => {
    const agy = getAgentParamMapping('antigravity');
    assert.ok(agy);
    assert.equal(getAgentParamMapping('agy'), agy);

    // Effort mapping
    for (const lvl of ['low', 'medium', 'high', 'xhigh', 'max']) {
      assert.equal(agy.effort[lvl].mapped, true);
      assert.deepEqual(agy.effort[lvl].args, ['--effort', lvl]);
    }

    // Permission mapping
    assert.deepEqual(agy.permission.ask.args, []);
    assert.deepEqual(agy.permission['accept-edits'].args, ['--mode', 'accept-edits']);
    assert.deepEqual(agy.permission.plan.args, ['--mode', 'plan']);
    assert.deepEqual(agy.permission.auto.args, ['--dangerously-skip-permissions']);
    assert.equal(agy.permission.auto.danger, true);

    // buildCommand execution
    const res = buildCommand('antigravity', {
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permission: 'accept-edits'
    }, '执行自动化测试');

    assert.equal(res.command, 'agy');
    assert.deepEqual(res.args, [
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--mode',
      'accept-edits',
      '--print',
      '执行自动化测试'
    ]);
  });

  test('codex: maps exec subcommand, model, permissions and effort via config overrides', () => {
    const codex = getAgentParamMapping('codex');
    assert.ok(codex);
    assert.deepEqual(codex.subcommand, ['exec']);

    // Permissions
    assert.deepEqual(codex.permission['accept-edits'].args, ['-s', 'workspace-write']);
    assert.deepEqual(codex.permission.plan.args, ['-s', 'read-only']);
    assert.deepEqual(codex.permission.auto.args, ['-s', 'workspace-write']);
    assert.equal(codex.permission.auto.danger, true);

    for (const level of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      assert.deepEqual(codex.effort[level], { mapped: true, args: ['-c', `model_reasoning_effort=${level}`] });
      assert.deepEqual(buildCommand('codex', { effort: level }).args.slice(1, 3), ['-c', `model_reasoning_effort=${level}`]);
    }

    // buildCommand with valid permission
    const valid = buildCommand('codex', {
      model: 'gpt-6.1-sol',
      permission: 'accept-edits'
    }, '测试任务');

    assert.equal(valid.command, 'codex');
    assert.deepEqual(valid.args, [
      'exec',
      '-m',
      'gpt-6.1-sol',
      '-s',
      'workspace-write',
      '--skip-git-repo-check',
      '测试任务'
    ]);

    assert.throws(() => buildCommand('codex', { effort: 'unknown' }), /强度档位.*无效/);
  });

  test('gemini: maps approval modes, model, and rejects unmapped effort tiers', () => {
    const gemini = getAgentParamMapping('gemini');
    assert.ok(gemini);

    assert.deepEqual(gemini.permission.ask.args, ['--approval-mode', 'default']);
    assert.deepEqual(gemini.permission['accept-edits'].args, ['--approval-mode', 'auto_edit']);
    assert.deepEqual(gemini.permission.plan.args, ['--approval-mode', 'plan']);
    assert.deepEqual(gemini.permission.auto.args, ['--approval-mode', 'yolo']);
    assert.equal(gemini.permission.auto.danger, true);

    const res = buildCommand('gemini', {
      model: 'gemini-2.5-pro',
      permission: 'auto'
    }, '执行 gemini 任务');

    assert.equal(res.command, 'gemini');
    assert.deepEqual(res.args, [
      '-m',
      'gemini-2.5-pro',
      '--approval-mode',
      'yolo',
      '--skip-trust',
      '-p',
      '执行 gemini 任务'
    ]);

    // Rejects unmapped effort
    assert.throws(
      () => buildCommand('gemini', { effort: 'high' }),
      /暂无原生 effort 强度参数/
    );
  });

  test('claude, deepseek, workbuddy: unconfirmed/unconfigured tiers throw explicit errors', () => {
    assert.throws(
      () => buildCommand('claude', { model: 'claude-3-5-sonnet' }),
      /系统未检测到 claude CLI 二进制/
    );

    assert.throws(
      () => buildCommand({ id: 'deepseek', command: 'deepseek' }, { model: 'deepseek-coder' }),
      /DeepSeek 暂无统一官方 CLI/
    );

    assert.throws(
      () => buildCommand({ id: 'workbuddy', command: 'workbuddy' }, { permission: 'auto' }),
      /WorkBuddy 暂无统一官方 CLI/
    );
  });

  test('parameter isolation: spaces and quotes in model/prompt remain single args without shell injection', () => {
    const res = buildCommand('antigravity', {
      model: 'custom model with spaces & "quotes"',
      effort: 'medium',
      permission: 'accept-edits'
    }, 'prompt with spaces & ; rm -rf /');

    assert.equal(res.args[1], 'custom model with spaces & "quotes"');
    assert.equal(res.args[res.args.length - 1], 'prompt with spaces & ; rm -rf /');

    // argsToCommandLineText quotes properly for terminal display
    const previewText = argsToCommandLineText(res.command, res.args);
    assert.ok(previewText.includes('"custom model with spaces & \\"quotes\\""'));
    assert.ok(previewText.includes('"prompt with spaces & ; rm -rf /"'));
  });
});

describe('Priority Resolution & CardParser Compatibility Tests', () => {
  test('resolveEffectiveSettings: honors 3-level priority (override > card > default)', () => {
    const card = {
      agent: 'codex',
      model: 'card-model',
      effort: 'high',
      permission: 'accept-edits'
    };

    const defaults = {
      agentDefaults: {
        antigravity: { model: 'default-agy-model', effort: 'low', permission: 'ask' },
        codex: { model: 'default-codex-model', effort: 'medium', permission: 'plan' }
      }
    };

    // Case 1: Only default (no card, no override)
    const resDef = resolveEffectiveSettings({
      agentId: 'antigravity',
      card: {},
      overrides: {},
      defaults
    });
    assert.equal(resDef.agent.value, 'antigravity');
    assert.equal(resDef.agent.source, 'default');
    assert.equal(resDef.model.value, 'default-agy-model');
    assert.equal(resDef.model.source, 'default');
    assert.equal(resDef.effort.value, 'low');
    assert.equal(resDef.effort.source, 'default');
    assert.equal(resDef.permission.value, 'ask');
    assert.equal(resDef.permission.source, 'default');

    // Case 2: Card overrides default
    const resCard = resolveEffectiveSettings({
      card,
      overrides: {},
      defaults
    });
    assert.equal(resCard.agent.value, 'codex');
    assert.equal(resCard.agent.source, 'card');
    assert.equal(resCard.model.value, 'card-model');
    assert.equal(resCard.model.source, 'card');
    assert.equal(resCard.effort.value, 'high');
    assert.equal(resCard.effort.source, 'card');
    assert.equal(resCard.permission.value, 'accept-edits');
    assert.equal(resCard.permission.source, 'card');

    // Case 3: UI Override overrides card and default
    const overrides = {
      model: 'override-model',
      permission: 'auto'
    };
    const resOverride = resolveEffectiveSettings({
      card,
      overrides,
      defaults
    });
    assert.equal(resOverride.agent.value, 'codex');
    assert.equal(resOverride.agent.source, 'card');
    assert.equal(resOverride.model.value, 'override-model');
    assert.equal(resOverride.model.source, 'override');
    assert.equal(resOverride.effort.value, 'high');
    assert.equal(resOverride.effort.source, 'card'); // card still active for effort
    assert.equal(resOverride.permission.value, 'auto');
    assert.equal(resOverride.permission.source, 'override');
  });

  test('resolveEffectiveSettings: falls back to configured defaultAgent and its agentDefaults when card does not specify agent', () => {
    const cardWithoutAgent = {
      id: 'task-no-agent-123',
      source: 'custom-agent'
    };

    const defaults = {
      defaultAgent: 'codex',
      agentDefaults: {
        codex: {
          model: 'gpt-6.1-sol',
          effort: null,
          permission: 'ask'
        },
        antigravity: {
          model: 'gemini-3.8-flash-high',
          effort: 'high',
          permission: 'ask'
        }
      }
    };

    const res = resolveEffectiveSettings({
      card: cardWithoutAgent,
      overrides: {},
      defaults
    });

    assert.equal(res.agent.value, 'codex');
    assert.equal(res.agent.source, 'default');
    assert.equal(res.model.value, 'gpt-6.1-sol');
    assert.equal(res.model.source, 'default');
    assert.equal(res.permission.value, 'ask');
    assert.equal(res.permission.source, 'default');
  });

  test('CardParser: backward compatible with legacy cards without new fields', () => {
    const legacyJson = JSON.stringify({
      schema: 1,
      id: 'legacy-task-001',
      title: '旧卡片测试',
      source: 'custom-agent',
      feedbackDoc: 'feedback.md',
      doneMarker: 'DONE-legacy-task-001'
    });

    const parsed = parseCard(legacyJson, 'C:\\test\\legacy.json', 'C:\\test');
    assert.equal(parsed.error, null);
    assert.equal(parsed.card.agent, null);
    assert.equal(parsed.card.mode, null);
    assert.equal(parsed.card.model, null);
    assert.equal(parsed.card.effort, null);
    assert.equal(parsed.card.permission, null);
  });

  test('CardParser: successfully parses new optional fields', () => {
    const newJson = JSON.stringify({
      schema: 1,
      id: 'new-task-002',
      title: '新卡片参数测试',
      source: 'agy',
      agent: 'antigravity',
      mode: 'cli',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permission: 'accept-edits',
      feedbackDoc: 'feedback.md',
      doneMarker: 'DONE-new-task-002'
    });

    const parsed = parseCard(newJson, 'C:\\test\\new.json', 'C:\\test');
    assert.equal(parsed.error, null);
    assert.equal(parsed.card.agent, 'antigravity');
    assert.equal(parsed.card.mode, 'cli');
    assert.equal(parsed.card.model, 'claude-sonnet-4-6');
    assert.equal(parsed.card.effort, 'high');
    assert.equal(parsed.card.permission, 'accept-edits');
  });
});

describe('TaskExecStore & SettingsStore Unit Tests', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-test-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('TaskExecStore: persists overrides to .state/task-exec-settings.json without modifying task cards', () => {
    const store = new TaskExecStore();
    const cardPath = path.join(tmpDir, 'task-001.json');
    const cardContent = JSON.stringify({ id: 'task-001', title: 'Card' });
    fs.writeFileSync(cardPath, cardContent, 'utf8');

    // Save override
    const saved = store.save(tmpDir, 'task-001', {
      agent: 'antigravity',
      model: 'gemini-3.8-flash-high',
      effort: 'high',
      permission: 'accept-edits'
    });

    assert.equal(saved.agent, 'antigravity');
    assert.equal(saved.model, 'gemini-3.8-flash-high');

    // Verify file written in .state
    const stateFile = path.join(tmpDir, '.state', 'task-exec-settings.json');
    assert.ok(fs.existsSync(stateFile));
    const all = store.loadAll(tmpDir);
    assert.equal(all['task-001'].model, 'gemini-3.8-flash-high');

    // Verify card file is untouched
    assert.equal(fs.readFileSync(cardPath, 'utf8'), cardContent);

    // Delete override
    const deleted = store.delete(tmpDir, 'task-001');
    assert.equal(deleted, true);
    assert.equal(store.get(tmpDir, 'task-001'), null);
  });

  test('TaskExecStore: enforces riskConfirmed requirement when permission is auto', () => {
    const store = new TaskExecStore();

    // Fails without riskConfirmed
    assert.throws(
      () => store.save(tmpDir, 'task-danger', { permission: 'auto' }),
      /属于高危操作，必须确认已了解安全风险/
    );

    // Succeeds with riskConfirmed: true
    const saved = store.save(tmpDir, 'task-danger', {
      permission: 'auto',
      riskConfirmed: true
    });
    assert.equal(saved.permission, 'auto');
    assert.equal(saved.riskConfirmed, true);
  });

  test('SettingsStore: rejects permission auto in agentDefaults when allowAutoApprovalDefault is false', () => {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const store = new SettingsStore(settingsPath);

    // Default allowAutoApprovalDefault is false; setting auto should throw
    assert.throws(
      () => store.save({
        workDirectory: tmpDir,
        agentDefaults: {
          antigravity: { permission: 'auto' }
        }
      }),
      /未启用“允许把全部自动批准设为默认”时/
    );

    // Enabling allowAutoApprovalDefault allows auto default
    const saved = store.save({
      workDirectory: tmpDir,
      allowAutoApprovalDefault: true,
      agentDefaults: {
        antigravity: { permission: 'auto' }
      }
    });

    assert.equal(saved.allowAutoApprovalDefault, true);
    assert.equal(saved.agentDefaults.antigravity.permission, 'auto');
  });
});

describe('Execution Parameters HTTP Endpoints Integration Tests', () => {
  let tmpDir;
  let serverInstance;
  let baseUrl;
  let testPassword;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-http-test-'));
    const tasksDir = path.join(tmpDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    // Create a sample card
    const card = {
      schema: 1,
      id: 'task-http-01',
      title: 'HTTP 测试任务',
      source: 'agy',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permission: 'accept-edits',
      feedbackDoc: 'tasks/feedback-01.md',
      doneMarker: 'DONE-task-http-01'
    };
    fs.writeFileSync(path.join(tasksDir, 'task-http-01.json'), JSON.stringify(card, null, 2), 'utf8');

    testPassword = 'test-secret-password-123';
    const store = new SettingsStore(path.join(tmpDir, 'settings.json'));
    store.save({
      workDirectory: tmpDir,
      accessPassword: testPassword,
      agentDefaults: {
        antigravity: { model: 'gemini-3.8-flash-low', effort: 'low', permission: 'plan' }
      }
    });

    serverInstance = createServer({
      dataDir: tmpDir,
      workDir: tmpDir,
      port: 0
    });

    await serverInstance.startPromise;
    const addr = serverInstance.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (serverInstance) {
      await serverInstance.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function login() {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: testPassword })
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie);
    return setCookie.split(';')[0];
  }

  test('GET /api/agents returns effortLevels, permissionLevels, and agent parameter mappings', async () => {
    const res = await fetch(`${baseUrl}/api/agents`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.deepEqual(data.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.deepEqual(data.permissionLevels, ['ask', 'accept-edits', 'plan', 'auto']);

    const agy = data.agents.find(a => a.id === 'antigravity');
    assert.ok(agy);
    assert.ok(agy.mappings?.effort);
    assert.ok(agy.mappings?.permission);
  });

  test('GET /api/agents/:id/models returns model recommendations', async () => {
    const res = await fetch(`${baseUrl}/api/agents/antigravity/models`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(Array.isArray(data.models));
    assert.ok(data.models.length > 0);
  });

  test('GET /api/tasks/:id/exec-settings returns effective parameters and command preview', async () => {
    const res = await fetch(`${baseUrl}/api/tasks/task-http-01/exec-settings`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.effectiveValues.agent, 'antigravity');
    assert.equal(data.effectiveValues.model, 'claude-sonnet-4-6');
    assert.equal(data.resolved.model.source, 'card');
    assert.ok(data.preview.commandLineText.includes('--model claude-sonnet-4-6'));
    assert.ok(data.proxy);
    assert.equal(typeof data.proxy.enabled, 'boolean');
    assert.equal(typeof data.proxy.httpProxy, 'string');
  });

  test('POST and DELETE /api/tasks/:id/exec-settings enforce requireAuth and risk confirmation', async () => {
    // Unauthenticated POST fails (401)
    const unauth = await fetch(`${baseUrl}/api/tasks/task-http-01/exec-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'override-model' })
    });
    assert.equal(unauth.status, 401);

    const cookie = await login();

    // Authenticated POST with auto without risk confirmation fails (400)
    const dangerFail = await fetch(`${baseUrl}/api/tasks/task-http-01/exec-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookie
      },
      body: JSON.stringify({
        permission: 'auto',
        riskConfirmed: false
      })
    });
    assert.equal(dangerFail.status, 400);

    // Authenticated POST with valid parameters succeeds
    const successPost = await fetch(`${baseUrl}/api/tasks/task-http-01/exec-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookie
      },
      body: JSON.stringify({
        agent: 'antigravity',
        model: 'gemini-3.8-flash-high',
        effort: 'high',
        permission: 'auto',
        riskConfirmed: true
      })
    });
    assert.equal(successPost.status, 200);
    const postData = await successPost.json();
    assert.equal(postData.effectiveValues.model, 'gemini-3.8-flash-high');
    assert.equal(postData.resolved.model.source, 'override');
    assert.equal(postData.isAutoRisk, true);

    // DELETE removes the override and keeps the newly synchronized card model.
    const resetRes = await fetch(`${baseUrl}/api/tasks/task-http-01/exec-settings`, {
      method: 'DELETE',
      headers: { 'Cookie': cookie }
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.effectiveValues.model, 'gemini-3.8-flash-high');
    assert.equal(resetData.resolved.model.source, 'card');
  });

  test('POST /api/tasks/:id/exec-settings syncs card JSON, command.txt and maps Codex effort without retaining agy flags', async () => {
    const switchCardPath = path.join(tmpDir, 'tasks', 'task-switch-01.json');
    const switchCmdPath = path.join(tmpDir, 'tasks', 'task-switch-01.command.txt');
    const customPrompt = '先读取 AGENT_TASK_INPUT 再执行任务单 tasks/task-switch-01.task.md';

    fs.writeFileSync(switchCardPath, JSON.stringify({
      schema: 1,
      id: 'task-switch-01',
      title: 'Agent 切换同步测试',
      source: 'agy',
      agent: 'antigravity',
      effort: 'high',
      feedbackDoc: 'tasks/task-switch-01.feedback.md',
      doneMarker: 'DONE-task-switch-01',
      autoTrigger: true,
      parentIds: ['parent-01']
    }, null, 2), 'utf8');

    fs.writeFileSync(switchCmdPath, [
      '【命令】',
      `agy --print "${customPrompt}"`,
      '',
      '【前置条件】',
      `- 工作目录: ${tmpDir}`,
      '- 依赖前置任务: parent-01',
      '- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）',
      '',
      '【返回值】',
      '待执行结束后补充',
      ''
    ].join('\n'), 'utf8');

    await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    const cookie = await login();

    const res = await fetch(`${baseUrl}/api/tasks/task-switch-01/exec-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookie
      },
      body: JSON.stringify({
        agent: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'max',
        permission: 'auto',
        riskConfirmed: true
      })
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.syncedCard, true);
    assert.equal(data.syncedCommand, true);
    assert.equal(data.effectiveValues.agent, 'codex');
    assert.equal(data.effectiveValues.model, 'gpt-6.2-sol');
    assert.equal(data.effectiveValues.effort, 'max');
    assert.equal(data.preview.error, null);
    assert.match(data.preview.commandLineText, /^codex exec -m gpt-6\.2-sol/);
    assert.ok(!data.preview.commandLineText.includes('--effort'));
    assert.ok(data.preview.args.includes('model_reasoning_effort=max'));

    const updatedCard = JSON.parse(fs.readFileSync(switchCardPath, 'utf8'));
    assert.equal(updatedCard.agent, 'codex');
    assert.equal(updatedCard.source, 'codex');
    assert.equal(updatedCard.effort, 'max');

    const updatedCmd = fs.readFileSync(switchCmdPath, 'utf8');
    assert.match(updatedCmd, /^【命令】\r?\ncodex exec -m gpt-6\.2-sol -c model_reasoning_effort=max -s workspace-write --skip-git-repo-check /);
    assert.ok(updatedCmd.includes(customPrompt));
    assert.ok(!updatedCmd.includes('agy --print'));
    assert.ok(updatedCmd.includes('自动触发模式: 开启'));
    assert.equal(data.task.source, 'codex');
  });
});
