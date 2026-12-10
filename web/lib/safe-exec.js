import { spawn, execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from './state-files.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TASK_WORKER_SCRIPT = path.join(__dirname, 'task-worker.js');

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB
const DEFAULT_MAX_CONCURRENT = 5;
const DEFAULT_MAX_ARGS = 100;
const DEFAULT_MAX_ARG_LENGTH = 8192;

// Control characters: ASCII 0x00-0x1F and 0x7F (includes \r, \n, \0, etc.)
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

// Dangerous control characters (excludes \t 0x09, \n 0x0a, \r 0x0d)
const DANGEROUS_CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

// Environment variable whitelist
const ALLOWED_ENV_VARS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'LANG',
  'LC_ALL',
  'GEMINI_CLI_TRUST_WORKSPACE'
];

/**
 * Concurrency Limiter Queue
 */
export class ConcurrencyQueue {
  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT) {
    this.maxConcurrent = maxConcurrent;
    this.activeCount = 0;
    this.queue = [];
  }

  async acquire(signal) {
    if (signal?.aborted) throw new DOMException('执行已取消', 'AbortError');
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount++;
      return;
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve: () => { signal?.removeEventListener('abort', cancel); resolve(); } };
      const cancel = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new DOMException('执行已取消', 'AbortError'));
      };
      this.queue.push(waiter);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  release() {
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      next.resolve();
    } else this.activeCount--;
  }
}

export const defaultQueue = new ConcurrencyQueue(DEFAULT_MAX_CONCURRENT);

/**
 * Validates command arguments against length, count, and control character constraints.
 */
export function validateArgs(args = [], options = {}) {
  if (!Array.isArray(args)) {
    throw new Error('参数必须为数组格式');
  }

  const maxArgs = options.maxArgs || DEFAULT_MAX_ARGS;
  if (args.length > maxArgs) {
    throw new Error(`参数数量 (${args.length}) 超过上限 (${maxArgs})`);
  }

  const maxArgLength = options.maxArgLength || DEFAULT_MAX_ARG_LENGTH;
  const allowMultiline = options.allowMultiline === true || options.allowNewlines === true;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const str = typeof raw === 'string' ? raw : String(raw);

    if (str.length > maxArgLength) {
      throw new Error(`第 ${i + 1} 个参数长度 (${str.length}) 超过上限 (${maxArgLength})`);
    }

    if (allowMultiline) {
      if (DANGEROUS_CONTROL_CHAR_REGEX.test(str)) {
        throw new Error(`第 ${i + 1} 个参数包含非法控制字符，已被安全策略拦截`);
      }
    } else {
      if (CONTROL_CHAR_REGEX.test(str)) {
        throw new Error(`第 ${i + 1} 个参数包含换行或控制字符，已被安全策略拦截`);
      }
    }
  }
}

/**
 * Verifies if the command is allowed by caller-provided whitelist.
 */
export function isCommandWhitelisted(command, whitelist) {
  if (!whitelist) return false;

  const list = Array.isArray(whitelist)
    ? whitelist
    : (whitelist instanceof Set ? Array.from(whitelist) : []);

  if (list.length === 0) return false;

  const target = String(command).trim();
  const targetLower = target.toLowerCase();
  const targetBase = path.basename(targetLower);
  const targetExt = path.extname(targetLower);
  const targetNoExt = targetExt ? targetBase.slice(0, -targetExt.length) : targetBase;

  for (const item of list) {
    const candidate = String(item).trim();
    const candLower = candidate.toLowerCase();
    const candBase = path.basename(candLower);
    const candExt = path.extname(candLower);
    const candNoExt = candExt ? candBase.slice(0, -candExt.length) : candBase;

    if (candLower === targetLower || candBase === targetBase || candNoExt === targetNoExt) {
      return true;
    }
  }

  return false;
}

/**
 * Builds safe environment object passing only whitelisted environment variables.
 */
export function buildSafeEnv(extraEnv = {}) {
  const safeEnv = {};

  for (const key of ALLOWED_ENV_VARS) {
    if (Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key] !== undefined) {
      safeEnv[key] = process.env[key];
    }
  }

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') {
        safeEnv[k] = v;
      }
    }
  }

  return safeEnv;
}

/**
 * Decodes a raw buffer: attempts UTF-8 first (fatal: true), falls back to GBK on invalid bytes.
 */
export function decodeBuffer(buffer) {
  if (!buffer || buffer.length === 0) return '';

  try {
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    return utf8Decoder.decode(buffer);
  } catch {
    try {
      const gbkDecoder = new TextDecoder('gbk');
      return gbkDecoder.decode(buffer);
    } catch {
      return buffer.toString('utf8');
    }
  }
}

/**
 * Locates an executable in PATH or checks direct path.
 */
function findInPath(cmdName, envPath = process.env.PATH) {
  if (path.isAbsolute(cmdName)) {
    // 无扩展名的绝对路径在 Windows 上通常只是 sh 包装脚本（npm 全局目录），
    // Node 无法直接 spawn，优先找同目录下真实可执行的 .exe/.cmd/.bat。
    const givenExt = path.extname(cmdName).toLowerCase();
    if (!['.exe', '.cmd', '.bat', '.com'].includes(givenExt)) {
      for (const ext of ['.exe', '.cmd', '.bat']) {
        if (fs.existsSync(cmdName + ext)) return cmdName + ext;
      }
    }
    if (fs.existsSync(cmdName)) return cmdName;
    for (const ext of ['.exe', '.cmd', '.bat']) {
      if (fs.existsSync(cmdName + ext)) return cmdName + ext;
    }
    return null;
  }

  const dirs = (envPath || '').split(path.delimiter).map(d => d.trim()).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? ['.exe', '.cmd', '.bat', '']
    : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const full = path.join(dir, cmdName + ext);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {}
    }
  }

  return null;
}

/**
 * Resolves npm CLI .cmd file to real Node.js entry script to avoid shell execution.
 */
function parseNpmCmdScript(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const cmdDir = path.dirname(cmdPath);

    // Pattern 1: SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js" or NPX_CLI_JS
    const setMatch = content.match(/SET\s+"[A-Z0-9_]*CLI_JS=([^"\r\n]+\.js)"/i);
    if (setMatch) {
      let scriptRel = setMatch[1].replace(/%~?dp0%?\\?/gi, '');
      const fullPath = path.resolve(cmdDir, scriptRel);
      if (fs.existsSync(fullPath)) return fullPath;
    }

    // Pattern 2: "%_prog%" "%dp0%\node_modules\...\bin\foo.js" or "%NODE_EXE%" "..."
    const execMatches = content.matchAll(/(?:"%_prog%"|%_prog%|"%NODE_EXE%"|%NODE_EXE%|node|%~?dp0\\node\.exe)\s+"?([^"\r\n]+\.js)"?/gi);
    for (const match of execMatches) {
      let scriptRel = match[1].replace(/%~?dp0%?\\?/gi, '');
      const fullPath = path.resolve(cmdDir, scriptRel);
      if (fs.existsSync(fullPath)) return fullPath;
    }

    // Pattern 3: Any reference with %dp0%\... .js (including @ scoped npm packages)
    const generalMatches = content.matchAll(/(?:%~?dp0%?\\|%~?dp0)([@a-zA-Z0-9_./\\-]+\.js)/gi);
    for (const match of generalMatches) {
      const scriptRel = match[1];
      const fullPath = path.resolve(cmdDir, scriptRel);
      if (fs.existsSync(fullPath)) return fullPath;
    }
  } catch {}

  return null;
}

/**
 * Resolves command on Windows: if it's a .cmd wrapper, parse real Node entry script.
 */
export function resolveWindowsCommand(command, userArgs = [], safeEnv = {}) {
  if (process.platform !== 'win32') {
    return { executable: command, finalArgs: userArgs, isCmdFallback: false };
  }

  const resolvedPath = findInPath(command, safeEnv.PATH || process.env.PATH) || command;
  const ext = path.extname(resolvedPath).toLowerCase();

  // If already .exe or without extension that resolves to .exe
  if (ext === '.exe') {
    return { executable: resolvedPath, finalArgs: userArgs, isCmdFallback: false };
  }

  // If .cmd or .bat
  if (ext === '.cmd' || ext === '.bat') {
    const targetJs = parseNpmCmdScript(resolvedPath);
    if (targetJs) {
      // Spawn directly via node.exe with shell: false
      return {
        executable: process.execPath,
        finalArgs: [targetJs, ...userArgs],
        isCmdFallback: false
      };
    }

    // Fallback for non-Node batch files: run through cmd.exe /d /s /c
    // Validate that arguments contain no cmd metacharacters to prevent injection
    const CMD_META_REGEX = /[&|<>^%"';]/;
    for (const arg of userArgs) {
      if (CMD_META_REGEX.test(arg)) {
        throw new Error(`批处理参数包含潜在注入字符 (${arg})，已被安全策略拦截`);
      }
    }

    const comspec = safeEnv.ComSpec || process.env.ComSpec || 'cmd.exe';
    return {
      executable: comspec,
      finalArgs: ['/d', '/s', '/c', resolvedPath, ...userArgs],
      isCmdFallback: true
    };
  }

  return { executable: resolvedPath, finalArgs: userArgs, isCmdFallback: false };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Terminates process tree cleanly across platforms.
 */
export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    const killKnownPid = () => {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    };
    try {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, (error) => {
        // Restricted Windows sessions can deny process-tree enumeration even for our own child.
        if (error) killKnownPid();
      });
    } catch { killKnownPid(); }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readLogOrFallback(logPath, fallbackText) {
  try {
    if (logPath && fs.existsSync(logPath)) {
      return decodeBuffer(fs.readFileSync(logPath));
    }
  } catch {}
  return fallbackText || '';
}

async function safeExecDetachedWorker(executable, finalArgs, safeEnv, options) {
  const statusFile = options.statusFile;
  if (!statusFile) {
    throw new Error('detachedTask 模式需要指定 statusFile');
  }

  const configFile = `${statusFile}.config.json`;
  const maxOutputBytes = options.maxOutputBytes || DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeout !== undefined ? options.timeout : DEFAULT_TIMEOUT_MS;
  const cwd = options.cwd || process.cwd();

  writeJsonAtomic(configFile, {
    executable,
    args: finalArgs,
    cwd,
    env: safeEnv,
    timeoutMs,
    maxOutputBytes,
    statusFile,
    stdoutFile: options.stdoutFile || null,
    stderrFile: options.stderrFile || null
  });

  let worker;
  try {
    worker = spawn(process.execPath, [TASK_WORKER_SCRIPT, configFile], {
      cwd: os.tmpdir(),
      env: buildSafeEnv(),
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: 'ignore'
    });
    worker.unref();
  } catch (err) {
    try { if (fs.existsSync(configFile)) fs.unlinkSync(configFile); } catch {}
    throw err;
  }

  const workerPid = worker.pid;

  return new Promise((resolve, reject) => {
    let settled = false;
    let spawnNotified = false;
    let lastChildPid = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      options.signal?.removeEventListener('abort', onCancel);
      options.detachSignal?.removeEventListener('abort', onDetach);
    };

    const onCancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (lastChildPid) killProcessTree(lastChildPid);
      if (workerPid) killProcessTree(workerPid);
      resolve({
        stdout: readLogOrFallback(options.stdoutFile, ''),
        stderr: readLogOrFallback(options.stderrFile, ''),
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        truncated: false
      });
    };

    const onDetach = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        detached: true,
        pid: lastChildPid || workerPid,
        workerPid,
        statusFile
      });
    };

    options.signal?.addEventListener('abort', onCancel, { once: true });
    options.detachSignal?.addEventListener('abort', onDetach, { once: true });

    if (options.signal?.aborted) {
      onCancel();
      return;
    }
    if (options.detachSignal?.aborted) {
      onDetach();
      return;
    }

    const inspect = () => {
      if (settled) return;
      const status = readJsonSafe(statusFile);
      if (status?.childPid) lastChildPid = status.childPid;

      if (!spawnNotified && status && (status.childPid || status.state === 'exited')) {
        spawnNotified = true;
        try {
          options.onSpawn?.({
            pid: status.childPid || workerPid,
            workerPid,
            statusFile
          });
        } catch (err) {
          onCancel();
          reject(err);
          return;
        }
      }

      if (status?.state === 'exited') {
        settled = true;
        cleanup();
        if (status.errorType === 'LaunchFailed') {
          resolve({
            stdout: '',
            stderr: '',
            exitCode: null,
            signal: null,
            errorType: 'LaunchFailed',
            message: status.message,
            timedOut: false,
            aborted: Boolean(status.aborted),
            truncated: false
          });
          return;
        }
        resolve({
          stdout: readLogOrFallback(options.stdoutFile, status.stdout),
          stderr: readLogOrFallback(options.stderrFile, status.stderr),
          exitCode: status.exitCode ?? null,
          signal: status.signal ?? null,
          timedOut: Boolean(status.timedOut),
          aborted: Boolean(status.aborted),
          truncated: Boolean(status.truncated)
        });
        return;
      }

      if (workerPid && !isProcessAlive(workerPid)) {
        const finalCheck = readJsonSafe(statusFile);
        if (finalCheck?.state === 'exited') {
          inspect();
          return;
        }
        settled = true;
        cleanup();
        resolve({
          stdout: readLogOrFallback(options.stdoutFile, ''),
          stderr: readLogOrFallback(options.stderrFile, ''),
          exitCode: null,
          signal: null,
          errorType: 'LaunchFailed',
          message: '后台任务工作进程意外退出',
          timedOut: false,
          aborted: false,
          truncated: false
        });
      }
    };

    timer = setInterval(inspect, 80);
    timer.unref?.();
    inspect();
  });
}

/**
 * Executes a command safely:
 * - Only uses child_process.spawn with shell: false
 * - Enforces caller-supplied whitelist
 * - Validates arguments (no newlines/control characters, length/count limits)
 * - Restricts inherited environment variables
 * - Resolves Windows .cmd to direct node entry script
 * - Limits timeout and terminates process tree
 * - Limits output buffer size with truncation marker
 * - Controls concurrency
 * - Decodes output with UTF-8 fatal check + GBK fallback
 * - Supports detachedTask mode so tasks survive server restart
 */
export async function safeExec(command, args = [], options = {}) {
  // 1. Whitelist Check
  if (!options.whitelist || !isCommandWhitelisted(command, options.whitelist)) {
    throw new Error(`命令 "${command}" 不在允许的执行白名单中`);
  }

  // 2. Argument Validation
  validateArgs(args, options);

  // 3. Concurrency Limiting
  const queue = options.queue || defaultQueue;
  await queue.acquire(options.signal);

  try {
    const safeEnv = buildSafeEnv(options.env);
    const { executable, finalArgs } = resolveWindowsCommand(command, args, safeEnv);

    if (options.detachedTask === true) {
      return await safeExecDetachedWorker(executable, finalArgs, safeEnv, options);
    }

    return await new Promise((resolve, reject) => {
      if (options.signal?.aborted) return reject(new DOMException('执行已取消', 'AbortError'));

      const spawnOptions = {
        cwd: options.cwd || process.cwd(),
        env: safeEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      };

      let child;
      try {
        child = spawn(executable, finalArgs, spawnOptions);
      } catch (err) {
        return reject(err);
      }

      let timedOut = false;
      let aborted = false;
      let truncated = false;
      let totalBytes = 0;
      const maxOutputBytes = options.maxOutputBytes || DEFAULT_MAX_OUTPUT_BYTES;
      const stdoutChunks = [];
      const stderrChunks = [];

      // Timeout timer
      const timeoutMs = options.timeout !== undefined ? options.timeout : DEFAULT_TIMEOUT_MS;
      const onChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
      const useIdleTimeout = Boolean(onChunk || options.idleTimeout);
      let timer = null;
      let maxTimer = null;
      const clearTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      };
      const triggerTimeout = () => {
        timedOut = true;
        clearTimers();
        killProcessTree(child.pid);
        try {
          child.kill('SIGKILL');
        } catch {}
      };
      const armIdleTimer = () => {
        if (!(timeoutMs > 0)) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(triggerTimeout, timeoutMs);
      };
      const cancel = () => {
        aborted = true;
        clearTimers();
        killProcessTree(child.pid);
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
      try { options.onSpawn?.({ pid: child.pid }); } catch (error) { cancel(); reject(error); }
      if (timeoutMs > 0) {
        armIdleTimer();
        if (useIdleTimeout) {
          const capMs = Math.min(Math.max(timeoutMs * 3, timeoutMs), 3600_000);
          maxTimer = setTimeout(triggerTimeout, capMs);
        }
      }
      const streamStates = onChunk
        ? {
            stdout: { decoder: new StringDecoder('utf8'), partial: '' },
            stderr: { decoder: new StringDecoder('utf8'), partial: '' }
          }
        : null;

      function emitStreamLines(channel, stderr, chunk) {
        if (!onChunk || !streamStates) return;
        const state = streamStates[channel];
        state.partial += state.decoder.write(chunk);
        const lines = state.partial.split('\n');
        state.partial = lines.pop() ?? '';
        for (const raw of lines) {
          const text = raw.replace(/\r$/, '');
          if (!text) continue;
          try { onChunk({ stderr, text }); } catch {}
        }
      }

      function flushStreamRemainder(channel, stderr) {
        if (!onChunk || !streamStates) return;
        const state = streamStates[channel];
        state.partial += state.decoder.end();
        const rem = state.partial.replace(/\r$/, '');
        state.partial = '';
        if (rem) {
          try { onChunk({ stderr, text: rem }); } catch {}
        }
      }

      function handleChunk(chunk, targetArray) {
        if (truncated) return;

        if (totalBytes + chunk.length > maxOutputBytes) {
          const allowed = Math.max(0, maxOutputBytes - totalBytes);
          if (allowed > 0) {
            targetArray.push(chunk.subarray(0, allowed));
            totalBytes += allowed;
          }
          truncated = true;
        } else {
          targetArray.push(chunk);
          totalBytes += chunk.length;
        }
      }

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          if (useIdleTimeout) armIdleTimer();
          handleChunk(chunk, stdoutChunks);
          emitStreamLines('stdout', false, chunk);
        });
      }

      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          if (useIdleTimeout) armIdleTimer();
          handleChunk(chunk, stderrChunks);
          emitStreamLines('stderr', true, chunk);
        });
      }

      child.on('error', (err) => {
        clearTimers();
        options.signal?.removeEventListener('abort', cancel);
        reject(err);
      });

      child.on('close', (code, signal) => {
        clearTimers();
        options.signal?.removeEventListener('abort', cancel);
        flushStreamRemainder('stdout', false);
        flushStreamRemainder('stderr', true);

        const stdoutBuf = Buffer.concat(stdoutChunks);
        const stderrBuf = Buffer.concat(stderrChunks);

        const stdout = decodeBuffer(stdoutBuf);
        const stderr = decodeBuffer(stderrBuf);

        resolve({
          stdout,
          stderr,
          exitCode: code,
          signal,
          timedOut,
          aborted,
          truncated
        });
      });
    });
  } finally {
    queue.release();
  }
}
