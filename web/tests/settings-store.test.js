import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SettingsStore, buildProxyEnv, formatProxyCommandLine, normalizeProxyUrl } from '../lib/settings-store.js';

describe('SettingsStore Tests', () => {
  const tmpDir = path.join(os.tmpdir(), `atb-test-${Date.now()}`);
  const settingsFile = path.join(tmpDir, 'settings.json');

  test('Normalizes and persists settings with advanced agent fields', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    const input = {
      workDirectory: process.platform === 'win32' ? 'C:\\test\\work' : '/tmp/test/work',
      pollIntervalSeconds: 45,
      defaultMaxWatchHours: 24,
      defaultStaleAfterMinutes: 20,
      defaultSource: 'custom-agent',
      customSources: 'codex, agy, claude, deepseek',
      defaultDoneMarkerTemplate: 'FINISH-{id}',
      defaultBlockedPrefix: 'HALT:',
      defaultProgressPrefix: 'STEP:'
    };

    const saved = store.save(input);
    assert.equal(saved.pollIntervalSeconds, 45);
    assert.equal(saved.defaultSource, 'custom-agent');

    const sources = store.getSourceList(saved);
    assert.deepEqual(sources, ['codex', 'agy', 'claude', 'deepseek']);

    const prompt = store.generateAgentPrompt(saved);
    assert.match(prompt, /任务看板 Agent 统一协作协议/);
    assert.match(prompt, /FINISH-任务唯一标识/);
    assert.match(prompt, /HALT: 具体阻塞原因说明/);

    const json = JSON.parse(store.generateProtocolJson(saved));
    assert.equal(json.protocolVersion, 1);
    assert.equal(json.doneMarkerTemplate, 'FINISH-{id}');
    assert.equal(json.blockedPrefix, 'HALT:');

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('Validates Bark endpoint HTTPS security constraint', () => {
    const store = new SettingsStore(settingsFile);
    assert.throws(() => {
      store.normalize({
        workDirectory: process.platform === 'win32' ? 'C:\\test\\work' : '/tmp/test/work',
        pollIntervalSeconds: 60,
        defaultMaxWatchHours: 30,
        defaultStaleAfterMinutes: 30,
        barkEnabled: true,
        barkAddress: 'http://insecure-remote.example.com',
        barkDeviceKey: 'my-key'
      });
    }, /Bark 推送地址必须使用 HTTPS/);
  });

  test('Manages multiple workspace directories without duplicates', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    const baseDir = process.platform === 'win32' ? 'C:\\test\\work' : '/tmp/test/work';
    const secondDir = process.platform === 'win32' ? 'C:\\test\\second' : '/tmp/test/second';

    // Initial save
    store.save({ workDirectory: baseDir });
    let list = store.getDirectoriesList();
    assert.equal(list.length, 1);
    assert.equal(list[0].path, path.resolve(baseDir));

    // Add second directory with alias
    store.addDirectory(secondDir, '第二工作区');
    list = store.getDirectoriesList();
    assert.equal(list.length, 2);
    assert.equal(list[1].alias, '第二工作区');
    assert.equal(list[1].name, '第二工作区');

    // Prevent duplicate addition
    assert.throws(() => {
      store.addDirectory(secondDir);
    }, /已在列表中/);

    // Switch directory
    store.switchDirectory(baseDir);
    const updated = store.load();
    assert.equal(updated.workDirectory, path.resolve(baseDir));

    // Remove directory
    store.removeDirectory(secondDir);
    list = store.getDirectoriesList();
    assert.equal(list.length, 1);

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('Strips extra doc-agent layer from workDirectory', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    const withDocAgent = process.platform === 'win32'
      ? 'C:\\test\\workspace\\doc-agent'
      : '/tmp/test/workspace/doc-agent';
    const expected = process.platform === 'win32'
      ? 'C:\\test\\workspace'
      : '/tmp/test/workspace';

    const saved = store.save({ workDirectory: withDocAgent });
    assert.equal(saved.workDirectory, path.resolve(expected));

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('generateAgentPrompt uses configured taskSubdirectory without doc-agent or hardcoded tasks', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    const workDir = process.platform === 'win32' ? 'C:\\my\\project' : '/my/project';
    const customSettings = {
      workDirectory: workDir,
      taskSubdirectory: 'custom-tasks',
      defaultSource: 'custom-agent',
      defaultDoneMarkerTemplate: 'DONE-{id}',
      defaultBlockedPrefix: 'BLOCKED:',
      defaultProgressPrefix: 'PROGRESS:'
    };

    const prompt = store.generateAgentPrompt(customSettings);
    assert.match(prompt, /custom-tasks/);
    assert.doesNotMatch(prompt, /doc-agent/);
    assert.doesNotMatch(prompt, /`[^`]*[\\/]tasks`/);
    assert.match(prompt, /"taskDoc": "custom-tasks\/任务单文件名\.md"/);
    assert.match(prompt, /"feedbackDoc": "custom-tasks\/回馈文档文件名\.md"/);
    assert.match(prompt, /执行命令记录规范/);
    assert.match(prompt, /<任务id>\.command\.txt/);
    assert.match(prompt, /示例 1（调用 Codex 命令）：/);
    assert.match(prompt, /codex exec -s workspace-write --skip-git-repo-check/);
    assert.match(prompt, /直接读取默认配置/);
    assert.match(prompt, /示例 2（调用 Agy 命令）：/);
    assert.match(prompt, /lcl-agy-agy_run/);

    const protocolStr = store.generateProtocolJson(customSettings);
    const protocol = JSON.parse(protocolStr);
    assert.match(protocol.commandFilePattern, /custom-tasks.*\{id\}\.command\.txt/);

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('defaultAgent defaults to antigravity and can be customized to codex with agentDefaults', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    // Default value check
    const initial = store.load();
    assert.equal(initial.defaultAgent, 'antigravity');
    assert.ok(initial.agentDefaults);
    assert.equal(initial.agentDefaults.codex?.model, 'gpt-6.1-sol');

    // Save customized defaultAgent and agentDefaults
    const saved = store.save({
      defaultAgent: 'codex',
      agentDefaults: {
        codex: { model: 'gpt-6.1-sol-pro', effort: 'max', permission: 'auto' }
      },
      allowAutoApprovalDefault: true
    });
    assert.equal(saved.defaultAgent, 'codex');
    assert.equal(saved.agentDefaults.codex?.model, 'gpt-6.1-sol-pro');
    assert.equal(saved.agentDefaults.codex?.effort, 'max');

    // Prompt template reflects custom defaultAgent
    const prompt = store.generateAgentPrompt(saved);
    assert.match(prompt, /默认 Agent: codex/);
    assert.match(prompt, /直接读取看板与各 Agent 本地配置的默认配置/);

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('Proxy configuration: normalization, persistence, and environment mapping', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const store = new SettingsStore(settingsFile);

    // 1. Defaults
    const defaults = store.load();
    assert.equal(defaults.proxyEnabled, false);
    assert.equal(defaults.httpProxy, '');
    assert.equal(defaults.httpsProxy, '');
    assert.equal(defaults.allProxy, '');
    assert.equal(defaults.noProxy, 'localhost,127.0.0.1,::1');
    assert.deepEqual(buildProxyEnv(defaults), {});

    // 2. Normalize and save valid proxy
    const saved = store.save({
      proxyEnabled: true,
      httpProxy: '127.0.0.1:7890', // should normalize to http://127.0.0.1:7890
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'socks5://127.0.0.1:10808',
      noProxy: 'localhost,127.0.0.1,example.local'
    });

    assert.equal(saved.proxyEnabled, true);
    assert.equal(saved.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(saved.httpsProxy, 'http://127.0.0.1:7890');
    assert.equal(saved.allProxy, 'socks5://127.0.0.1:10808');
    assert.equal(saved.noProxy, 'localhost,127.0.0.1,example.local');

    // 3. buildProxyEnv produces dual-case environment variables for maximum CLI compatibility
    const env = buildProxyEnv(saved);
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.https_proxy, 'http://127.0.0.1:7890');
    assert.equal(env.ALL_PROXY, 'socks5://127.0.0.1:10808');
    assert.equal(env.all_proxy, 'socks5://127.0.0.1:10808');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,example.local');
    assert.equal(env.no_proxy, 'localhost,127.0.0.1,example.local');

    // 4. When proxy is disabled, buildProxyEnv returns empty
    const disabled = store.save({ proxyEnabled: false });
    assert.deepEqual(buildProxyEnv(disabled), {});

    // 5. formatProxyCommandLine generates valid shell syntax
    const cmd = 'agy "请完成 tasks/T-1-task.md"';
    const cmdFormatted = formatProxyCommandLine(cmd, saved, 'cmd');
    assert.match(cmdFormatted, /^set HTTP_PROXY=http:\/\/127\.0\.0\.1:7890 && set http_proxy=http:\/\/127\.0\.0\.1:7890/);
    assert.match(cmdFormatted, /&& agy "请完成 tasks\/T-1-task\.md"$/);

    const psFormatted = formatProxyCommandLine(cmd, saved, 'powershell');
    assert.match(psFormatted, /^\$env:HTTP_PROXY="http:\/\/127\.0\.0\.1:7890"; \$env:http_proxy="http:\/\/127\.0\.0\.1:7890"/);
    assert.match(psFormatted, /; agy "请完成 tasks\/T-1-task\.md"$/);

    const bashFormatted = formatProxyCommandLine(cmd, saved, 'bash');
    assert.match(bashFormatted, /^HTTP_PROXY="http:\/\/127\.0\.0\.1:7890" http_proxy="http:\/\/127\.0\.0\.1:7890"/);
    assert.match(bashFormatted, /agy "请完成 tasks\/T-1-task\.md"$/);

    // 6. Security & validation: rejects newlines in proxy URL
    assert.throws(() => {
      normalizeProxyUrl('http://127.0.0.1:7890\r\nevil=1');
    }, /换行符/);

    // Clean up
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('chatTimeoutSeconds defaults to 600 and clamps to [30, 3600]', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atb-timeout-'));
    try {
      const store = new SettingsStore(path.join(dir, 'settings.json'));
      const initial = store.load();
      assert.equal(initial.chatTimeoutSeconds, 600);

      assert.equal(store.save({ chatTimeoutSeconds: 5 }).chatTimeoutSeconds, 30);
      assert.equal(store.save({ chatTimeoutSeconds: 99999 }).chatTimeoutSeconds, 3600);
      assert.equal(store.save({ chatTimeoutSeconds: 900 }).chatTimeoutSeconds, 900);

      const reloaded = new SettingsStore(path.join(dir, 'settings.json')).load();
      assert.equal(reloaded.chatTimeoutSeconds, 900);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
