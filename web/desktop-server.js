import path from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from './server.js';

function readDirectoryOptions(args) {
  const options = {};
  const flags = new Map([['--workdir', 'workDir'], ['--data-dir', 'dataDir']]);
  for (let index = 0; index < args.length; index += 2) {
    const option = flags.get(args[index]);
    const value = args[index + 1];
    if (!option || !value || value.startsWith('--')) throw new Error('Invalid desktop directory option');
    options[option] = path.resolve(value);
  }
  return options;
}

// In desktop mode stdin is the shell's lifetime pipe. In particular, the server
// must not start until the Windows shell has attached it to the process job.
const lifetime = createInterface({ input: process.stdin, crlfDelay: Infinity });
let instance;
let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  lifetime.close();
  process.stdin.pause();
  if (instance) {
    try {
      await instance.close({ preserveDetached: false });
    } catch {
      process.exitCode = 1;
      console.error('Desktop Web service shutdown failed');
    }
  }
}

lifetime.once('close', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
lifetime.once('line', async (line) => {
  try {
    if (line !== 'start') throw new Error('Invalid desktop start message');
    instance = createServer({ ...readDirectoryOptions(process.argv.slice(2)), port: 0, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      instance.server.once('error', reject);
      instance.startPromise.then(resolve, reject);
    });
    if (stopping) return;
    const address = instance.server.address();
    if (!address || address.address !== '127.0.0.1') throw new Error('Expected the loopback address');
    process.stdout.write(`AFE_DESKTOP_READY ${address.port}\n`);
  } catch {
    process.exitCode = 1;
    console.error('Desktop Web service startup failed');
    await stop();
  }
});
