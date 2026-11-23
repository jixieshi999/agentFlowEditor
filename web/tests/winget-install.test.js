import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  checkWingetAvailable,
  AgentRegistryService
} from '../lib/agents.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('Winget Install Unit & Security Tests', () => {
  let tmpDir = '';

  before(() => {
    tmpDir = path.join(os.tmpdir(), `atb-winget-unit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('checkWingetAvailable: detects winget availability and version correctly', async () => {
    const mockSafeExec = async (cmd, args) => {
      if (cmd === 'winget' && args[0] === '--version') {
        return { exitCode: 0, stdout: 'v1.29.380\n', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'not found' };
    };

    const res = await checkWingetAvailable({
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    assert.equal(res.available, true);
    assert.equal(res.version, '1.29.380');

    // On non-windows platforms, returns false
    const nonWinRes = await checkWingetAvailable({
      safeExecFn: mockSafeExec,
      platform: 'linux'
    });
    assert.equal(nonWinRes.available, false);
  });

  test('createInstallPreview: fails when agent has no wingetId or winget is unavailable', async () => {
    const customRegistry = [
      { id: 'custom-no-winget', name: 'No Winget Agent', wingetId: null },
      { id: 'custom-with-winget', name: 'With Winget Agent', wingetId: 'Some.Package' }
    ];

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: async () => ({ exitCode: 1, stdout: '', stderr: 'winget missing' }),
      platform: 'win32'
    });

    // 1. Fails when wingetId is missing
    await assert.rejects(
      async () => await service.createInstallPreview('custom-no-winget'),
      (err) => err.statusCode === 400 && err.message.includes('未在注册表中配置 winget 包名')
    );

    // 2. Fails when winget is missing on system
    await assert.rejects(
      async () => await service.createInstallPreview('custom-with-winget'),
      (err) => err.statusCode === 400 && err.message.includes('未检测到可用的 winget 工具')
    );
  });

  test('createInstallPreview: returns full command text and single-use token', async () => {
    const customRegistry = [
      { id: 'agent-app', name: 'Agent App', wingetId: 'Vendor.AgentApp' }
    ];

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: async () => ({ exitCode: 0, stdout: 'v1.29.0\n', stderr: '' }),
      platform: 'win32'
    });

    const preview = await service.createInstallPreview('agent-app');
    assert.equal(preview.success, true);
    assert.equal(preview.agentId, 'agent-app');
    assert.equal(preview.wingetId, 'Vendor.AgentApp');
    assert.equal(
      preview.commandText,
      'winget install --id Vendor.AgentApp -e --accept-package-agreements --accept-source-agreements'
    );
    assert.ok(preview.token);
    assert.ok(preview.token.length >= 32);
    assert.ok(preview.expiresAt > Date.now());
  });

  test('startInstall: security checks on missing, expired, mismatched, and reused tokens', async () => {
    const customRegistry = [
      { id: 'agent-a', name: 'Agent A', wingetId: 'Vendor.AgentA' },
      { id: 'agent-b', name: 'Agent B', wingetId: 'Vendor.AgentB' }
    ];

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: async () => ({ exitCode: 0, stdout: 'v1.0.0\n', stderr: '' }),
      platform: 'win32'
    });

    // 1. Missing token -> 403
    await assert.rejects(
      async () => await service.startInstall('agent-a', null),
      (err) => err.statusCode === 403 && err.message.includes('缺少确认令牌')
    );

    // 2. Invalid / Non-existent token -> 403
    await assert.rejects(
      async () => await service.startInstall('agent-a', 'fake-random-token'),
      (err) => err.statusCode === 403 && err.message.includes('确认令牌已失效或已过期')
    );

    // 3. Expired token -> 403
    const preview = await service.createInstallPreview('agent-a');
    const tokenObj = service.installTokens.get(preview.token);
    tokenObj.expiresAt = Date.now() - 1000; // Force expired
    await assert.rejects(
      async () => await service.startInstall('agent-a', preview.token),
      (err) => err.statusCode === 403 && err.message.includes('确认令牌已失效或已过期')
    );

    // 4. Token mismatch (using agent-a's token for agent-b) -> 403
    const preview2 = await service.createInstallPreview('agent-a');
    await assert.rejects(
      async () => await service.startInstall('agent-b', preview2.token),
      (err) => err.statusCode === 403 && err.message.includes('令牌与目标 Agent 不匹配')
    );

    // 5. Single-use enforcement: second invocation with the same token is rejected
    const preview3 = await service.createInstallPreview('agent-a');
    const installRes = await service.startInstall('agent-a', preview3.token, { waitFinish: true });
    assert.equal(installRes.success, true);

    await assert.rejects(
      async () => await service.startInstall('agent-a', preview3.token),
      (err) => err.statusCode === 403
    );
  });

  test('startInstall: ignores client-supplied packageId and executes strictly from registry', async () => {
    let executedArgs = null;
    const customRegistry = [
      { id: 'target-agent', name: 'Target Agent', wingetId: 'Official.TargetPackage' }
    ];

    const mockSafeExec = async (cmd, args) => {
      executedArgs = args;
      return { exitCode: 0, stdout: 'Successfully installed\n', stderr: '' };
    };

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    const preview = await service.createInstallPreview('target-agent');
    // Notice: startInstall does not accept user package name or args; it always pulls from tokenData.wingetId
    await service.startInstall('target-agent', preview.token, { waitFinish: true });

    assert.ok(executedArgs);
    assert.deepEqual(executedArgs, [
      'install',
      '--id',
      'Official.TargetPackage',
      '-e',
      '--accept-package-agreements',
      '--accept-source-agreements'
    ]);
  });

  test('startInstall: prevents concurrent installation and returns 409', async () => {
    let resolveHangingTask = null;
    const hangingPromise = new Promise(r => { resolveHangingTask = r; });

    const customRegistry = [
      { id: 'agent-slow', name: 'Slow Agent', wingetId: 'Slow.App' }
    ];

    const mockSafeExec = async (cmd, args) => {
      if (args[0] === '--version') return { exitCode: 0, stdout: '1.0\n' };
      await hangingPromise;
      return { exitCode: 0, stdout: 'Done\n' };
    };

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    const preview1 = await service.createInstallPreview('agent-slow');
    const preview2 = await service.createInstallPreview('agent-slow');

    // Start first install (will hang)
    await service.startInstall('agent-slow', preview1.token, { waitFinish: false });
    assert.equal(service.getInstallStatus().active, true);

    // Second install concurrently -> 409
    await assert.rejects(
      async () => await service.startInstall('agent-slow', preview2.token),
      (err) => err.statusCode === 409 && err.message.includes('已有 Agent')
    );

    // Release hanging task
    resolveHangingTask();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(service.getInstallStatus().active, false);
  });

  test('startInstall: records non-zero exitCode and error output on failure', async () => {
    const customRegistry = [
      { id: 'agent-fail', name: 'Failing Agent', wingetId: 'Fail.App' }
    ];

    const mockSafeExec = async (cmd, args) => {
      if (args[0] === '--version') return { exitCode: 0, stdout: '1.0\n' };
      return {
        exitCode: 1603,
        stdout: '',
        stderr: 'Installer failed with fatal error 1603'
      };
    };

    const service = new AgentRegistryService({
      registry: customRegistry,
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    const preview = await service.createInstallPreview('agent-fail');
    await service.startInstall('agent-fail', preview.token, { waitFinish: true });

    const status = service.getInstallStatus();
    assert.equal(status.status, 'failed');
    assert.equal(status.exitCode, 1603);
    assert.match(status.error, /1603/);
    assert.equal(status.active, false);
  });
});

describe('Winget Install HTTP Endpoints Integration Tests', () => {
  let serverInstance = null;
  let testPort = 0;
  let testDataDir = '';
  let correctPassword = '';

  before(async () => {
    testDataDir = path.join(os.tmpdir(), `atb-winget-http-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    const customRegistry = [
      {
        id: 'mock-agent',
        name: 'Mock Agent',
        command: 'mock-agent',
        wingetId: 'Mock.AgentPackage',
        versionArgs: ['--version'],
        manualInstall: 'Manual install instruction'
      }
    ];

    const mockSafeExec = async (cmd, args) => {
      if (cmd === 'winget' && args[0] === '--version') {
        return { exitCode: 0, stdout: 'v1.29.380\n', stderr: '' };
      }
      if (cmd === 'winget' && args[0] === 'install') {
        return { exitCode: 0, stdout: 'Successfully installed Mock.AgentPackage\n', stderr: '' };
      }
      if (cmd.includes('where') || cmd.includes('which')) {
        return { exitCode: 1, stdout: '', stderr: 'not found' };
      }
      return { exitCode: 0, stdout: '1.0.0\n', stderr: '' };
    };

    const service = new AgentRegistryService({
      registry: customRegistry,
      settingsStore: new SettingsStore(path.join(testDataDir, 'settings.json')),
      safeExecFn: mockSafeExec,
      platform: 'win32'
    });

    serverInstance = createServer({
      port: 0,
      dataDir: testDataDir,
      agentService: service,
      syncInstall: true // Wait for install in test mode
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

  test('GET /api/agents returns winget status without requiring authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/agents`);
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(data.winget);
    assert.equal(data.winget.available, true);
    assert.equal(data.winget.version, '1.29.380');
  });

  test('POST /api/agents/:id/install-preview requires authentication and returns command preview', async () => {
    // Unauthenticated
    const unauthRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install-preview`, {
      method: 'POST'
    });
    assert.equal(unauthRes.status, 401);

    // Authenticated
    const authRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install-preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': correctPassword
      }
    });
    assert.equal(authRes.status, 200);

    const data = await authRes.json();
    assert.equal(data.success, true);
    assert.equal(data.agentId, 'mock-agent');
    assert.equal(data.wingetId, 'Mock.AgentPackage');
    assert.match(data.commandText, /winget install --id Mock\.AgentPackage/);
    assert.ok(data.token);
  });

  test('POST /api/agents/:id/install enforces token and requireAuth', async () => {
    // 1. Get a valid token
    const previewRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install-preview`, {
      method: 'POST',
      headers: { 'X-Access-Token': correctPassword }
    });
    const previewData = await previewRes.json();
    const token = previewData.token;

    // 2. Unauthenticated call -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    assert.equal(unauthRes.status, 401);

    // 3. Authenticated call with fake token -> 403
    const fakeTokenRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': correctPassword
      },
      body: JSON.stringify({ token: 'bogus-token' })
    });
    assert.equal(fakeTokenRes.status, 403);

    // 4. Authenticated call with valid token -> 200
    const successRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/mock-agent/install`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': correctPassword
      },
      body: JSON.stringify({ token })
    });
    assert.equal(successRes.status, 200);
    const successData = await successRes.json();
    assert.equal(successData.success, true);

    // 5. GET /api/agents/install-status
    const statusRes = await fetch(`http://127.0.0.1:${testPort}/api/agents/install-status`);
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.success, true);
    assert.equal(statusData.task.status, 'succeeded');
    assert.equal(statusData.task.exitCode, 0);
  });
});
