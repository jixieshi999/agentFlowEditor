import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  extractVersion,
  selectBestWindowsPath,
  detectAgent,
  parseAgyModelsOutput,
  AgentRegistryService,
  DEFAULT_AGENTS
} from '../lib/agents.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('Agent Registry & Detection Tests', () => {
  let tmpDir = '';

  before(() => {
    tmpDir = path.join(os.tmpdir(), `atb-agent-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('extractVersion extracts clean semver versions across diverse formats', () => {
    assert.equal(extractVersion('1.4.9'), '1.4.9');
    assert.equal(extractVersion('v2.0.1-rc1'), '2.0.1-rc1');
    assert.equal(extractVersion('codex-cli 0.167.1\n'), '0.167.1');
    assert.equal(extractVersion('Claude Code version 1.0.4'), '1.0.4');
    assert.equal(extractVersion('@google/gemini-cli/0.5.2 darwin-arm64 node-v20.0.0'), '0.5.2');
    assert.equal(extractVersion(''), null);
    assert.equal(extractVersion('   \n  '), null);
  });

  test('selectBestWindowsPath prioritizes .exe over .cmd and .bat', () => {
    const list1 = [
      'C:\\tools\\agent',
      'C:\\tools\\agent.bat',
      'C:\\tools\\agent.cmd',
      'C:\\tools\\agent.exe'
    ];
    assert.equal(selectBestWindowsPath(list1), 'C:\\tools\\agent.exe');

    const list2 = [
      'C:\\tools\\agent',
      'C:\\tools\\agent.cmd'
    ];
    assert.equal(selectBestWindowsPath(list2), 'C:\\tools\\agent.cmd');

    const list3 = [
      'C:\\tools\\agent.bat',
      'C:\\tools\\agent'
    ];
    assert.equal(selectBestWindowsPath(list3), 'C:\\tools\\agent.bat');

    const list4 = ['C:\\tools\\agent'];
    assert.equal(selectBestWindowsPath(list4), 'C:\\tools\\agent');
  });

  test('detectAgent: installed status when command exists and version succeeds', async () => {
    const fakeAgent = {
      id: 'test-agent',
      name: 'Test Agent',
      command: 'test-agent-cli',
      versionArgs: ['--version'],
      wingetId: 'Test.Agent',
      manualInstall: 'npm install -g test-agent-cli'
    };

    const mockSafeExec = async (cmd, args) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        return {
          exitCode: 0,
          stdout: 'C:\\tools\\test-agent-cli.exe\n',
          stderr: '',
          timedOut: false
        };
      }
      if (args.includes('--version')) {
        return {
          exitCode: 0,
          stdout: 'test-agent v2.3.4\n',
          stderr: '',
          timedOut: false
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown', timedOut: false };
    };

    const res = await detectAgent(fakeAgent, null, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.status, 'installed');
    assert.equal(res.path, 'C:\\tools\\test-agent-cli.exe');
    assert.equal(res.version, '2.3.4');
    assert.equal(res.isCustom, false);
    assert.equal(res.wingetId, 'Test.Agent');
  });

  test('detectAgent: not_installed status when command is not in PATH', async () => {
    const fakeAgent = {
      id: 'missing-agent',
      name: 'Missing Agent',
      command: 'missing-cli'
    };

    const mockSafeExec = async () => {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'INFO: Could not find "missing-cli"',
        timedOut: false
      };
    };

    const res = await detectAgent(fakeAgent, null, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.status, 'not_installed');
    assert.equal(res.path, null);
    assert.equal(res.version, null);
  });

  test('detectAgent: failed status when version command exits with error', async () => {
    const fakeAgent = {
      id: 'broken-agent',
      name: 'Broken Agent',
      command: 'broken-cli'
    };

    const mockSafeExec = async (cmd, args) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        return {
          exitCode: 0,
          stdout: 'C:\\tools\\broken-cli.exe\n',
          stderr: '',
          timedOut: false
        };
      }
      return {
        exitCode: 127,
        stdout: '',
        stderr: 'Internal error loading runtime',
        timedOut: false
      };
    };

    const res = await detectAgent(fakeAgent, null, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.path, 'C:\\tools\\broken-cli.exe');
    assert.equal(res.version, null);
    assert.match(res.error, /Internal error loading runtime/);
  });

  test('detectAgent: failed status when command execution times out', async () => {
    const fakeAgent = {
      id: 'hanging-agent',
      name: 'Hanging Agent',
      command: 'hanging-cli'
    };

    const mockSafeExec = async (cmd) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        return {
          exitCode: 0,
          stdout: 'C:\\tools\\hanging-cli.exe\n',
          stderr: '',
          timedOut: false
        };
      }
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true
      };
    };

    const res = await detectAgent(fakeAgent, null, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.status, 'failed');
    assert.match(res.error, /超时/);
  });

  test('detectAgent: unconfigured status when registry entry has no command', async () => {
    const unconfiguredAgent = {
      id: 'custom-llm',
      name: 'Custom LLM',
      command: null
    };

    const res = await detectAgent(unconfiguredAgent, null);
    assert.equal(res.status, 'unconfigured');
    assert.equal(res.path, null);
    assert.equal(res.version, null);
  });

  test('detectAgent: manual custom path takes priority over PATH lookup', async () => {
    const customBinary = path.join(tmpDir, 'custom-codex.cmd');
    fs.writeFileSync(customBinary, '@echo off\r\necho custom-codex 9.9.9\r\n', 'utf8');

    const agent = {
      id: 'codex',
      name: 'Codex',
      command: 'codex'
    };

    let lookupCalled = false;
    const mockSafeExec = async (cmd, args) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        lookupCalled = true;
        return { exitCode: 0, stdout: 'C:\\system\\codex.exe\n', stderr: '' };
      }
      if (cmd === customBinary) {
        return { exitCode: 0, stdout: 'custom-codex 9.9.9\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };

    const res = await detectAgent(agent, customBinary, {
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(lookupCalled, false, 'Should skip PATH lookup when customPath is provided');
    assert.equal(res.status, 'installed');
    assert.equal(res.path, customBinary);
    assert.equal(res.version, '9.9.9');
    assert.equal(res.isCustom, true);
  });

  test('detectAgent: fails gracefully when manual custom path does not exist', async () => {
    const nonExistent = path.join(tmpDir, 'ghost-tool.exe');
    const agent = {
      id: 'codex',
      name: 'Codex',
      command: 'codex'
    };

    const res = await detectAgent(agent, nonExistent);
    assert.equal(res.status, 'failed');
    assert.equal(res.isCustom, true);
    assert.match(res.error, /不存在/);
  });

  test('AgentRegistryService lists initial agents and caches detectAll results', async () => {
    const settingsFile = path.join(tmpDir, 'service-settings.json');
    const store = new SettingsStore(settingsFile);

    const mockSafeExec = async (cmd, args) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        if (args[0] === 'agy') return { exitCode: 0, stdout: 'C:\\agy\\bin\\agy.exe\n', stderr: '' };
        if (args[0] === 'codex') return { exitCode: 0, stdout: 'C:\\codex\\bin\\codex.cmd\n', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      if (cmd.includes('agy')) return { exitCode: 0, stdout: '1.4.9\n', stderr: '' };
      if (cmd.includes('codex')) return { exitCode: 0, stdout: '0.167.1\n', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: '' };
    };

    const service = new AgentRegistryService({
      settingsStore: store,
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    const results = await service.detectAll();
    assert.ok(Array.isArray(results));
    assert.equal(results.length, 6);

    const agy = results.find(a => a.id === 'antigravity');
    assert.ok(agy);
    assert.equal(agy.status, 'installed');
    assert.equal(agy.version, '1.4.9');

    const deepseek = results.find(a => a.id === 'deepseek');
    assert.ok(deepseek);
    assert.equal(deepseek.status, 'unconfigured');

    // List returns cached results
    const cachedList = await service.list(false);
    assert.equal(cachedList.length, 6);
    assert.equal(cachedList.find(a => a.id === 'antigravity').version, '1.4.9');
  });
});

describe('Agent API HTTP Endpoints Integration Tests', () => {
  let serverInstance = null;
  let testPort = 0;
  let testDataDir = '';
  let correctPassword = '';
  let customToolPath = '';

  before(async () => {
    testDataDir = path.join(os.tmpdir(), `atb-agent-api-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    customToolPath = path.join(testDataDir, 'mock-deepseek.cmd');
    fs.writeFileSync(customToolPath, '@echo off\r\necho deepseek-cli 1.0.0\r\n', 'utf8');

    const mockSafeExec = async (cmd, args) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        if (args[0] === 'agy') return { exitCode: 0, stdout: 'C:\\Users\\bin\\agy.exe\n', stderr: '' };
        if (args[0] === 'codex') return { exitCode: 0, stdout: 'C:\\Users\\bin\\codex.cmd\n', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'not found' };
      }
      if (cmd.includes('agy')) return { exitCode: 0, stdout: '1.4.9\n', stderr: '' };
      if (cmd.includes('codex')) return { exitCode: 0, stdout: '0.167.1\n', stderr: '' };
      if (cmd === customToolPath) return { exitCode: 0, stdout: '1.0.0\n', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'unknown' };
    };

    serverInstance = createServer({
      port: 0,
      dataDir: testDataDir,
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    await serverInstance.startPromise;
    testPort = serverInstance.server.address().port;
    correctPassword = serverInstance.settingsStore.load().accessPassword;
  });

  after(async () => {
    if (serverInstance) {
      await serverInstance.close();
    }
    if (testDataDir && fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  test('GET /api/agents returns agent list without password or secrets', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/agents`);
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(Array.isArray(data.agents));
    assert.ok(data.agents.length >= 6);

    const jsonStr = JSON.stringify(data);
    assert.ok(!jsonStr.includes(correctPassword), 'Response must not contain accessPassword');
    assert.ok(!jsonStr.includes('password'), 'Response must not expose secret keys');

    const agy = data.agents.find(a => a.id === 'antigravity');
    assert.ok(agy);
    assert.equal(agy.status, 'installed');
    assert.equal(agy.version, '1.4.9');
  });

  test('POST /api/agents/detect triggers refresh without authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/agents/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'codex' })
    });
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.agent.id, 'codex');
    assert.equal(data.agent.status, 'installed');
    assert.equal(data.agent.version, '0.167.1');
  });

  test('POST /api/agents/:id/path requires authentication', async () => {
    // Unauthenticated request
    const unauthRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/deepseek/path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: customToolPath })
    });
    assert.equal(unauthRes.status, 401);

    // Authenticate and save custom path
    const authRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/deepseek/path`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': correctPassword
      },
      body: JSON.stringify({ path: customToolPath })
    });
    assert.equal(authRes.status, 200);

    const authData = await authRes.json();
    assert.equal(authData.success, true);
    assert.equal(authData.agent.id, 'deepseek');
    assert.equal(authData.agent.status, 'installed');
    assert.equal(authData.agent.path, customToolPath);
    assert.equal(authData.agent.isCustom, true);

    // Settings must have persisted custom path
    const settings = serverInstance.settingsStore.load();
    assert.equal(settings.agentCustomPaths.deepseek, customToolPath);

    // Rejects non-existent custom path
    const invalidPathRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/deepseek/path`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': correctPassword
      },
      body: JSON.stringify({ path: 'C:\\not\\exist\\file.exe' })
    });
    assert.equal(invalidPathRes.status, 400);
  });

  test('listModels dynamically discovers models from CODEX_HOME catalog and config', async () => {
    const mockCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-codex-home-'));
    fs.writeFileSync(path.join(mockCodexDir, 'config.toml'), 'model = "gpt-6.2-sol"\nmodel_catalog_json = "mock-catalog.json"\n', 'utf8');
    fs.writeFileSync(path.join(mockCodexDir, 'mock-catalog.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT 6.2 Sol' },
        { slug: 'gpt-6.1-sol', display_name: 'GPT 6.1 Sol' },
        { slug: 'custom-private-model', display_name: 'Private Model' }
      ]
    }), 'utf8');

    const origCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = mockCodexDir;
      const service = new AgentRegistryService();
      const models = await service.listModels('codex');
      assert.ok(Array.isArray(models));
      assert.equal(models[0].id, 'gpt-6.2-sol');
      assert.ok(models.some(m => m.id === 'custom-private-model'));
      assert.ok(models.some(m => m.id === 'o3')); // Built-in fallback appended
    } finally {
      if (origCodexHome !== undefined) {
        process.env.CODEX_HOME = origCodexHome;
      } else {
        delete process.env.CODEX_HOME;
      }
      fs.rmSync(mockCodexDir, { recursive: true, force: true });
    }
  });

  test('listModels returns claude and gemini recommendations', async () => {
    const service = new AgentRegistryService();
    const claudeModels = await service.listModels('claude');
    assert.ok(claudeModels.some(m => m.id.includes('claude-3-7-sonnet')));

    const geminiModels = await service.listModels('gemini');
    assert.ok(geminiModels.some(m => m.id.includes('gemini-2.5-pro')));
  });

  test('parseAgyModelsOutput and listModels fetch live agy CLI models without stale factory default', async () => {
    const parsed = parseAgyModelsOutput('Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n');
    assert.deepEqual(parsed.map(m => m.id), ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']);

    let modelCalls = 0;
    let passedTimeout = null;
    const mockSettingsStore = {
      load: () => ({
        agentDefaults: {
          antigravity: { model: 'gemini-3.8-flash-high', effort: 'high', permission: 'ask' }
        }
      })
    };
    const mockSafeExec = async (cmd, args, opts) => {
      if (cmd.includes('where') || cmd.includes('which')) {
        return { exitCode: 0, stdout: 'C:\\tools\\agy.exe\n', stderr: '', timedOut: false };
      }
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: '1.4.9\n', stderr: '', timedOut: false };
      }
      if (args[0] === 'models') {
        modelCalls += 1;
        passedTimeout = opts.timeout;
        return {
          exitCode: 0,
          stdout: 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\n',
          stderr: 'Fetching available models...\n',
          timedOut: false
        };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    };

    const service = new AgentRegistryService({ safeExecFn: mockSafeExec, settingsStore: mockSettingsStore, platform: 'win32' });
    const models = await service.listModels('antigravity');
    assert.equal(modelCalls, 1);
    assert.ok(passedTimeout >= 20000);
    assert.equal(models[0].id, 'gemini-4-hydrogen-high');
    assert.equal(models[0].source, 'cli');
    assert.equal(models.some(m => m.id === 'gemini-3.8-flash-high'), false);

    // Cached within TTL
    await service.listModels('antigravity');
    assert.equal(modelCalls, 1);

    // Forced refresh invokes CLI again
    await service.listModels('antigravity', { refresh: true });
    assert.equal(modelCalls, 2);
  });
});
