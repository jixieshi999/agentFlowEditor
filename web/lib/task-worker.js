import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { decodeBuffer, killProcessTree } from './safe-exec.js';
import { writeJsonAtomic } from './state-files.js';

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const STATUS_OUTPUT_TAIL_BYTES = 32 * 1024;

function runWorker(configPath) {
  let config;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    config = JSON.parse(raw);
  } finally {
    try { fs.unlinkSync(configPath); } catch {}
  }

  const {
    executable,
    args = [],
    cwd = process.cwd(),
    env = {},
    timeoutMs = 0,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    statusFile,
    stdoutFile = null,
    stderrFile = null
  } = config;

  if (!executable || !statusFile) {
    throw new Error('task-worker 缺少必需配置');
  }

  const startedAt = new Date().toISOString();
  const baseStatus = {
    workerPid: process.pid,
    childPid: null,
    startedAt
  };

  writeJsonAtomic(statusFile, { ...baseStatus, state: 'starting' });

  let stdoutFd = null;
  let stderrFd = null;
  const openLogFd = (filePath) => {
    if (!filePath) return null;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    return fs.openSync(filePath, 'w');
  };
  try {
    stdoutFd = openLogFd(stdoutFile);
    stderrFd = openLogFd(stderrFile);
  } catch {
    // Non-fatal if log file cannot be opened; in-memory tail capture still proceeds
  }

  let child;
  try {
    child = spawn(executable, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    try { if (stdoutFd !== null) fs.closeSync(stdoutFd); } catch {}
    try { if (stderrFd !== null) fs.closeSync(stderrFd); } catch {}
    writeJsonAtomic(statusFile, {
      ...baseStatus,
      state: 'exited',
      exitCode: null,
      signal: null,
      errorType: 'LaunchFailed',
      message: err.message,
      timedOut: false,
      aborted: false,
      truncated: false,
      stdout: '',
      stderr: '',
      finishedAt: new Date().toISOString()
    });
    return;
  }

  baseStatus.childPid = child.pid || null;
  writeJsonAtomic(statusFile, { ...baseStatus, state: 'running' });

  let timedOut = false;
  let aborted = false;
  let truncated = false;
  let totalBytes = 0;
  let finalized = false;
  const stdoutChunks = [];
  const stderrChunks = [];

  function handleChunk(chunk, targetArray, fd) {
    if (truncated) return;
    let slice = chunk;
    if (totalBytes + chunk.length > maxOutputBytes) {
      const allowed = Math.max(0, maxOutputBytes - totalBytes);
      slice = allowed > 0 ? chunk.subarray(0, allowed) : Buffer.alloc(0);
      truncated = true;
    }
    if (slice.length > 0) {
      totalBytes += slice.length;
      targetArray.push(slice);
      if (fd !== null) {
        try { fs.writeSync(fd, slice); } catch {}
      }
    }
  }

  child.stdout?.on('data', (chunk) => handleChunk(chunk, stdoutChunks, stdoutFd));
  child.stderr?.on('data', (chunk) => handleChunk(chunk, stderrChunks, stderrFd));

  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
  }

  const handleStopSignal = () => {
    aborted = true;
    killProcessTree(child.pid);
  };
  process.on('SIGTERM', handleStopSignal);
  process.on('SIGINT', handleStopSignal);

  const finalize = ({ exitCode = null, signal = null, errorType = null, message = null }) => {
    if (finalized) return;
    finalized = true;
    if (timer) clearTimeout(timer);
    process.removeListener('SIGTERM', handleStopSignal);
    process.removeListener('SIGINT', handleStopSignal);
    try { if (stdoutFd !== null) fs.closeSync(stdoutFd); } catch {}
    try { if (stderrFd !== null) fs.closeSync(stderrFd); } catch {}

    const stdoutBuf = Buffer.concat(stdoutChunks);
    const stderrBuf = Buffer.concat(stderrChunks);
    const tailSlice = (buf) => buf.length > STATUS_OUTPUT_TAIL_BYTES ? buf.subarray(buf.length - STATUS_OUTPUT_TAIL_BYTES) : buf;

    writeJsonAtomic(statusFile, {
      ...baseStatus,
      state: 'exited',
      exitCode,
      signal,
      errorType,
      message,
      timedOut,
      aborted,
      truncated,
      stdout: decodeBuffer(tailSlice(stdoutBuf)),
      stderr: decodeBuffer(tailSlice(stderrBuf)),
      finishedAt: new Date().toISOString()
    });
  };

  child.on('error', (err) => {
    finalize({ errorType: 'LaunchFailed', message: err.message });
  });

  child.on('close', (code, signal) => {
    finalize({ exitCode: code, signal });
  });
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun && process.argv[2]) {
  runWorker(process.argv[2]);
}
