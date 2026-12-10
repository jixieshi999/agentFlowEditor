import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  safeExec,
  validateArgs,
  isCommandWhitelisted,
  decodeBuffer,
  buildSafeEnv,
  resolveWindowsCommand
} from '../lib/safe-exec.js';

describe('SafeExec Tests', () => {
  test('Whitelist enforcement: rejects commands not in whitelist', async () => {
    assert.equal(isCommandWhitelisted('calc', ['node', 'git']), false);
    assert.equal(isCommandWhitelisted('node', ['node', 'git']), true);
    assert.equal(isCommandWhitelisted('node.exe', ['node']), true);

    await assert.rejects(
      async () => {
        await safeExec('calc', [], { whitelist: ['node', 'git'] });
      },
      /不在允许的执行白名单中/
    );

    await assert.rejects(
      async () => {
        await safeExec('node', [], { whitelist: [] });
      },
      /不在允许的执行白名单中/
    );
  });

  test('Argument validation: blocks newlines, control characters, and excess length', () => {
    // Normal args pass
    assert.doesNotThrow(() => {
      validateArgs(['--help', '-v', 'param=123']);
    });

    // Control character / newline rejection
    assert.throws(() => {
      validateArgs(['arg1\nmalicious']);
    }, /包含换行或控制字符/);

    assert.throws(() => {
      validateArgs(['arg1\rmalicious']);
    }, /包含换行或控制字符/);

    assert.throws(() => {
      validateArgs(['null\x00byte']);
    }, /包含换行或控制字符/);

    // Max count limit
    const manyArgs = Array(105).fill('arg');
    assert.throws(() => {
      validateArgs(manyArgs, { maxArgs: 100 });
    }, /参数数量 \(105\) 超过上限/);

    // Max length limit
    assert.throws(() => {
      validateArgs(['a'.repeat(200)], { maxArgLength: 100 });
    }, /参数长度 \(200\) 超过上限/);

    // Multiline allowance: permits \r, \n, \t when allowMultiline: true
    assert.doesNotThrow(() => {
      validateArgs(['line1\nline2\r\nwith\ttabs'], { allowMultiline: true });
    });

    // Multiline allowance: still rejects dangerous control characters like null byte
    assert.throws(() => {
      validateArgs(['line1\nnull\x00byte'], { allowMultiline: true });
    }, /包含非法控制字符/);
  });

  test('Injection parameters are treated as plain text without shell execution', async () => {
    const injectionArgs = [
      '& calc',
      '; rm -rf /',
      '$(whoami)',
      '| whoami',
      '&& echo injected',
      '> test.txt'
    ];

    for (const injected of injectionArgs) {
      const res = await safeExec(
        'node',
        ['-e', 'console.log(process.argv[1])', injected],
        { whitelist: ['node'], timeout: 5000 }
      );
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), injected);
    }
  });

  test('Timeout terminates the child process tree and sets timedOut flag', async () => {
    const res = await safeExec(
      'node',
      ['-e', 'setInterval(() => {}, 1000)'],
      { whitelist: ['node'], timeout: 300 }
    );
    assert.equal(res.timedOut, true);
  });

  test('Output size limit truncates buffer and marks truncated flag', async () => {
    const res = await safeExec(
      'node',
      ['-e', 'console.log("A".repeat(5000))'],
      { whitelist: ['node'], maxOutputBytes: 128, timeout: 5000 }
    );
    assert.equal(res.truncated, true);
    assert.ok(res.stdout.length <= 128);
  });

  test('Buffer decoding: handles UTF-8 and falls back to GBK without corrupting', () => {
    // Normal UTF-8
    const utf8Buf = Buffer.from('你好世界 Hello World', 'utf8');
    assert.equal(decodeBuffer(utf8Buf), '你好世界 Hello World');

    // GBK encoded bytes for "中文测试"
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
    assert.equal(decodeBuffer(gbkBytes), '中文测试');
  });

  test('Environment sanitization: filters sensitive variables from child environment', async () => {
    process.env.__TEST_SECRET_KEY_12345 = 'super-secret-value';

    const safeEnv = buildSafeEnv();
    assert.equal(safeEnv.__TEST_SECRET_KEY_12345, undefined);
    assert.ok(safeEnv.PATH || safeEnv.Path);

    const res = await safeExec(
      'node',
      ['-e', 'console.log(process.env.__TEST_SECRET_KEY_12345 || "not-found")'],
      { whitelist: ['node'], timeout: 5000 }
    );

    assert.equal(res.stdout.trim(), 'not-found');
    delete process.env.__TEST_SECRET_KEY_12345;
  });

  test('Windows npm CLI resolution: executes wrapper scripts via direct node.exe without shell', async () => {
    // If running on Windows, test with real npm or custom mock .cmd
    if (process.platform === 'win32') {
      const res = await safeExec('npm', ['--version'], { whitelist: ['npm'], timeout: 10000 });
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
    } else {
      const resolved = resolveWindowsCommand('node', ['--version']);
      assert.equal(resolved.isCmdFallback, false);
    }
  });

  test('无扩展名的绝对路径会解析到同目录的 .cmd（npm sh 包装脚本）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `afe-safeexec-${process.pid}-`));
    try {
      const bare = path.join(dir, 'fakecli');
      fs.writeFileSync(bare, '#!/bin/sh\nexit 0\n', 'utf8');
      fs.writeFileSync(`${bare}.cmd`, '@echo off\r\n', 'utf8');

      const resolved = resolveWindowsCommand(bare, ['--version']);
      if (process.platform === 'win32') {
        const used = [resolved.executable, ...resolved.finalArgs].join(' ');
        assert.ok(used.includes(`${bare}.cmd`), `应使用 .cmd 兄弟文件，实际解析为: ${used}`);
      } else {
        assert.equal(resolved.executable, bare, '非 Windows 平台不应改写路径');
      }
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  test('Idle timeout resets on streaming output chunks and completes without premature timeout', async () => {
    const chunks = [];
    const res = await safeExec(
      'node',
      ['-e', 'console.log("tick-0"); let i=0; const t=setInterval(()=>{ console.log("tick-"+(++i)); if(i===5){ clearInterval(t); } }, 700);'],
      {
        whitelist: ['node'],
        timeout: 2200,
        idleTimeout: true,
        onChunk: ({ text }) => chunks.push(text)
      }
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 0);
    assert.ok(chunks.length >= 6);
  });
});
