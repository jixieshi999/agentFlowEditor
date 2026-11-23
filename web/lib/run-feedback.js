import fs from 'node:fs';
import crypto from 'node:crypto';
import { parseFeedback } from './feedback-parser.js';

const LIMIT = 1024 * 1024;
function segment(file, position, length) {
  const fd = fs.openSync(file, 'r');
  try { const buffer = Buffer.alloc(length); const count = fs.readSync(fd, buffer, 0, length, position); return buffer.subarray(0, count); }
  finally { fs.closeSync(fd); }
}
const digest = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

export function feedbackBaseline(file, card) {
  if (!file || !fs.existsSync(file)) return { size: 0, hash: digest(Buffer.alloc(0)) };
  const size = fs.statSync(file).size;
  const tail = segment(file, Math.max(0, size - LIMIT), Math.min(size, LIMIT));
  return { size, hash: digest(tail), fenceContext: card ? parseFeedback(tail.toString('utf8'), card).fenceContext : null };
}

export function readRunFeedback(file, baseline) {
  if (!baseline) return null;
  if (!fs.existsSync(file)) return { exists: false, readable: false, content: '' };
  try {
    const stat = fs.statSync(file);
    const matching = stat.size >= baseline.size && digest(segment(file, Math.max(0, baseline.size - LIMIT), Math.min(baseline.size, LIMIT))) === baseline.hash;
    const start = matching ? baseline.size : 0;
    const length = Math.min(LIMIT, stat.size - start);
    const prefix = matching && baseline.fenceContext ? `${baseline.fenceContext.symbol.repeat(baseline.fenceContext.length)}\n` : '';
    return { exists: true, readable: true, content: prefix + segment(file, stat.size - length, length).toString('utf8'),
      lastModifiedAt: stat.mtime.toISOString(), truncated: stat.size - start > LIMIT };
  } catch { return { exists: true, readable: false, content: '', error: '反馈文档暂时无法读取' }; }
}
