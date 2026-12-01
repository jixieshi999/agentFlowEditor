import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../desktop-server.js', import.meta.url));

test('desktop service waits for its parent, serves the dashboard on a loopback port and exits on EOF', { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'afe-desktop-'));
  const workDir = path.join(root, 'workspace with spaces');
  const dataDir = path.join(root, 'isolated-settings');
  await mkdir(workDir);
  await mkdir(dataDir);
  await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workDirectory: workDir, allowLan: true }));

  const children = [];
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });

  function launch() {
    const child = spawn(process.execPath, [entry, '--workdir', workDir, '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child.stdin.on('error', () => {});
    const output = createInterface({ input: child.stdout });
    const closed = once(child, 'close');
    const ready = new Promise((resolve, reject) => {
      output.on('line', (line) => {
        const match = /^AFE_DESKTOP_READY (\d+)$/.exec(line);
        if (match) resolve(Number(match[1]));
      });
      closed.then(([code]) => reject(new Error(`Desktop service exited with code ${code} before readiness`)), reject);
    });
    ready.catch(() => {});
    children.push({ child, closed });
    return { child, closed, ready };
  }

  const abandoned = launch();
  abandoned.child.stdin.end();
  assert.deepEqual(await abandoned.closed, [0, null]);
  await assert.rejects(abandoned.ready, /before readiness/);

  const service = launch();
  service.child.stdin.write('start\n');
  const port = await service.ready;
  assert.ok(port > 0 && port < 65536);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(origin, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /id="tab-workspace-tasks"/);
  const settings = await fetch(`${origin}/api/settings`, { signal: AbortSignal.timeout(3000) }).then((result) => result.json());
  assert.equal(settings.workDirectory, workDir);
  service.child.stdin.end();
  assert.deepEqual(await service.closed, [0, null]);
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(3000) }));
});
