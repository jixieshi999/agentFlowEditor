import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.js';
import { SettingsStore } from '../lib/settings-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Auth & Security Integration Tests', () => {
  let serverInstance = null;
  let testPort = 0;
  let testDataDir = '';
  let correctPassword = '';

  before(async () => {
    testDataDir = path.join(os.tmpdir(), `atb-auth-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    // Initialize server with isolated data directory
    serverInstance = createServer({
      port: 0,
      dataDir: testDataDir
    });

    await serverInstance.startPromise;
    testPort = serverInstance.server.address().port;

    // Load generated password from settings file
    const loaded = serverInstance.settingsStore.load();
    correctPassword = loaded.accessPassword;
    assert.ok(correctPassword, 'Password should be automatically generated on first startup');
    assert.ok(correctPassword.length >= 16, 'Password should have sufficient length');
  });

  after(async () => {
    if (serverInstance) {
      await serverInstance.close();
    }
    if (testDataDir && fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  test('SettingsStore generates and persists accessPassword automatically', () => {
    const rawFile = JSON.parse(fs.readFileSync(path.join(testDataDir, 'settings.json'), 'utf8'));
    assert.equal(rawFile.accessPassword, correctPassword);
    assert.equal(rawFile.allowLan, false);
  });

  test('GET /api/settings masks accessPassword and never exposes plaintext', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/settings`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.accessPassword, undefined, 'Plaintext accessPassword must never be returned');
    assert.equal(body.accessPasswordMasked, '********');
  });

  test('Protected endpoint returns 401 when unauthenticated', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/auth/protected-test`);
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.match(body.error, /未授权/);
  });

  test('GET /api/auth/status returns false when unauthenticated', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/auth/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.loggedIn, false);
  });

  test('POST /api/auth/login fails with wrong password and triggers rate limiting after multiple failures', async () => {
    // Attempt with incorrect password
    const failRes1 = await fetch(`http://127.0.0.1:${testPort}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password-1' })
    });
    assert.equal(failRes1.status, 401);

    // Fail 4 more times to reach 5 consecutive failures
    for (let i = 2; i <= 5; i++) {
      await fetch(`http://127.0.0.1:${testPort}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: `wrong-password-${i}` })
      });
    }

    // 6th attempt should be rate limited (429)
    const rateLimitedRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: correctPassword })
    });
    assert.equal(rateLimitedRes.status, 429);
    const rateLimitBody = await rateLimitedRes.json();
    assert.match(rateLimitBody.error, /登录失败次数过多/);

    // Reset rate limiter for subsequent tests
    serverInstance.loginAttempts.clear();
  });

  test('POST /api/auth/login succeeds with correct password and sets HttpOnly cookie', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: correctPassword })
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);

    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie, 'Must set cookie');
    assert.match(setCookie, /agent_token=[a-f0-9]{64}/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    // Extract cookie value
    const match = setCookie.match(/agent_token=([^;]+)/);
    const token = match[1];

    // GET /api/auth/status with cookie
    const statusRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/status`, {
      headers: { Cookie: `agent_token=${token}` }
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.loggedIn, true);

    // Calling protected endpoint with cookie
    const protectedRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/protected-test`, {
      headers: { Cookie: `agent_token=${token}` }
    });
    assert.equal(protectedRes.status, 200);
    const protectedBody = await protectedRes.json();
    assert.equal(protectedBody.success, true);

    // POST /api/auth/logout clears session
    const logoutRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: `agent_token=${token}` }
    });
    assert.equal(logoutRes.status, 200);

    // Status after logout should be false
    const afterLogoutStatus = await fetch(`http://127.0.0.1:${testPort}/api/auth/status`, {
      headers: { Cookie: `agent_token=${token}` }
    });
    const afterLogoutBody = await afterLogoutStatus.json();
    assert.equal(afterLogoutBody.loggedIn, false);
  });

  test('GET /api/auth/password and POST /api/auth/reset-password work for localhost', async () => {
    // View password
    const pwdRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/password`);
    assert.equal(pwdRes.status, 200);
    const pwdBody = await pwdRes.json();
    assert.equal(pwdBody.password, correctPassword);

    // Reset password
    const resetRes = await fetch(`http://127.0.0.1:${testPort}/api/auth/reset-password`, {
      method: 'POST'
    });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.ok(resetBody.password);
    assert.notEqual(resetBody.password, correctPassword);

    // Verify new password is saved
    const newLoaded = serverInstance.settingsStore.load();
    assert.equal(newLoaded.accessPassword, resetBody.password);
    correctPassword = resetBody.password;
  });

  test('Server listening host: defaults to 127.0.0.1; binds to 0.0.0.0 when allowLan is true', async () => {
    // By default, serverInstance listened on 127.0.0.1
    const addrDefault = serverInstance.server.address();
    assert.equal(addrDefault.address, '127.0.0.1');

    // Create a server with allowLan: true in settings
    const lanDir = path.join(os.tmpdir(), `atb-lan-test-${Date.now()}`);
    fs.mkdirSync(lanDir, { recursive: true });
    fs.writeFileSync(
      path.join(lanDir, 'settings.json'),
      JSON.stringify({ workDirectory: process.cwd(), allowLan: true }, null, 2),
      'utf8'
    );

    const lanServer = createServer({ port: 0, dataDir: lanDir });
    await lanServer.startPromise;
    const addrLan = lanServer.server.address();
    assert.equal(addrLan.address, '0.0.0.0');

    await lanServer.close();
    fs.rmSync(lanDir, { recursive: true, force: true });
  });

  test('Auth modal UI structure and CSS positioning rules are properly defined and centered', () => {
    const htmlPath = path.resolve(__dirname, '../public/index.html');
    const cssPath = path.resolve(__dirname, '../public/css/style.css');

    const html = fs.readFileSync(htmlPath, 'utf8');
    const css = fs.readFileSync(cssPath, 'utf8');

    // HTML elements verification
    assert.match(html, /id="modal-auth"[^>]*class="[^"]*modal-overlay/);
    assert.match(html, /class="modal-box"/);
    assert.match(html, /id="input-auth-password"/);
    assert.match(html, /id="btn-toggle-auth-pwd"/);
    assert.match(html, /id="auth-error-msg"/);
    assert.match(html, /class="auth-modal-tip"/);

    // CSS rules verification: modal-overlay must be fixed, centered and prominent
    assert.match(css, /\.modal-overlay\s*\{[^}]*position:\s*fixed/s);
    assert.match(css, /\.modal-overlay\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.modal-overlay\s*\{[^}]*align-items:\s*center/s);
    assert.match(css, /\.modal-overlay\s*\{[^}]*justify-content:\s*center/s);
    assert.match(css, /\.modal-overlay\s*\{[^}]*backdrop-filter/s);

    // CSS rules verification: modal-box must have opaque surface and shadow
    assert.match(css, /\.modal-box\s*\{[^}]*background-color:\s*var\(--bg-surface\)/s);
    assert.match(css, /\.modal-box\s*\{[^}]*box-shadow/s);

    // #modal-auth should have higher z-index than settings modal (which is 60/70)
    assert.match(css, /#modal-auth\s*\{[^}]*z-index:\s*95/s);
  });
});
