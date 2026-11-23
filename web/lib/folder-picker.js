import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

let pendingDialog = null;

export function pickDirectoryDialog({ platform = process.platform, execFileFn = execFile, timeout = 120000 } = {}) {
  if (pendingDialog) return pendingDialog;
  pendingDialog = new Promise(resolve => {
    let command, args;
    if (platform === 'win32') {
      const script = readFileSync(new URL('./windows-folder-dialog.ps1', import.meta.url), 'utf8');
      command = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    } else if (platform === 'darwin') {
      command = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "请选择任务监控工作目录")'];
    } else {
      command = 'zenity';
      args = ['--file-selection', '--directory', '--title=请选择任务监控工作目录'];
    }

    execFileFn(command, args, { timeout, encoding: 'utf8', windowsHide: true }, (error, stdout = '', stderr = '') => {
      if (error) {
        const canceled = !error.killed && ((platform === 'linux' && error.code === 1)
          || (platform === 'darwin' && String(stderr).includes('(-128)')));
        return resolve(canceled ? { success: false, canceled: true } : {
          success: false, canceled: false,
          error: error.killed || error.code === 'ETIMEDOUT' ? '目录选择超时，请重试或手动输入路径' : '无法打开系统目录选择器，请重试或手动输入绝对路径'
        });
      }

      let selected = String(stdout).replace(/^\uFEFF/, '').trim();
      if (platform === 'win32') {
        try {
          const result = JSON.parse(selected);
          if (result.canceled === true) return resolve({ success: false, canceled: true });
          selected = result.success === true && typeof result.path === 'string' ? result.path : '';
        } catch { selected = ''; }
      }
      if (!selected) return resolve({ success: false, canceled: false, error: '目录选择器未返回有效结果，请重试或手动输入路径' });
      const resolved = path.resolve(selected);
      resolve({ success: true, path: resolved, name: path.basename(resolved) || resolved });
    });
  }).finally(() => { pendingDialog = null; });
  return pendingDialog;
}
