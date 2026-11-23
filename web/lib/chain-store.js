import fs from 'node:fs';
import path from 'node:path';

/**
 * Stores user-owned task chains in the work directory's .state folder.
 * Task cards remain read-only; only this application-owned file is changed.
 */
export class ChainStore {
  load(workDirectory) {
    const filePath = this.getPath(workDirectory);
    if (!filePath || !fs.existsSync(filePath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return normalizeChains(raw);
    } catch {
      return [];
    }
  }

  save(workDirectory, chains) {
    const normalized = normalizeChains(chains);
    const filePath = this.getPath(workDirectory);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2), 'utf8');
    return normalized;
  }

  getPath(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') {
      throw new Error('工作目录不能为空');
    }
    return path.join(path.resolve(workDirectory), '.state', 'chains.json');
  }
}

export function normalizeChains(input) {
  const source = Array.isArray(input) ? input : (Array.isArray(input?.chains) ? input.chains : []);
  const seen = new Set();
  const result = [];

  for (const raw of source.slice(0, 100)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = cleanId(raw.id) || `chain-${Date.now().toString(36)}-${result.length}`;
    if (seen.has(id)) continue;
    const taskIds = [];
    const seenTaskIds = new Set();
    if (Array.isArray(raw.taskIds)) {
      for (const value of raw.taskIds) {
        const taskId = cleanId(value);
        const key = taskId?.toLowerCase();
        if (taskId && !seenTaskIds.has(key) && taskIds.length < 200) {
          seenTaskIds.add(key);
          taskIds.push(taskId);
        }
      }
    }
    const links = normalizeLinks(raw.links, taskIds);
    for (const link of links) {
      if (!taskIds.some(id => id.toLowerCase() === link.from.toLowerCase())) taskIds.push(link.from);
      if (!taskIds.some(id => id.toLowerCase() === link.to.toLowerCase())) taskIds.push(link.to);
    }
    result.push({
      id,
      name: cleanName(raw.name) || `串联 ${result.length + 1}`,
      taskIds,
      links,
      enabled: raw.enabled !== false,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null
    });
    seen.add(id);
  }
  return result;
}

function normalizeLinks(input, taskIds) {
  const source = Array.isArray(input) ? input : [];
  const links = [];
  const seen = new Set();
  for (const raw of source.slice(0, 500)) {
    if (!raw || typeof raw !== 'object') continue;
    const from = cleanId(raw.from);
    const to = cleanId(raw.to);
    if (!from || !to || from.toLowerCase() === to.toLowerCase()) continue;
    const key = `${from.toLowerCase()}\u0000${to.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({
      from,
      to,
      passParameters: raw.passParameters !== false
    });
  }
  // Legacy chains only have an ordered taskIds list.
  if (links.length === 0 && Array.isArray(taskIds)) {
    for (let index = 1; index < taskIds.length; index += 1) {
      const from = taskIds[index - 1];
      const to = taskIds[index];
      if (from && to && from.toLowerCase() !== to.toLowerCase()) {
        links.push({ from, to, passParameters: true });
      }
    }
  }
  return links;
}

function cleanId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.length > 128) return null;
  if (/[<>:"/\\|?*\x00-\x1F]/.test(trimmed) || trimmed.endsWith('.') || trimmed.endsWith(' ')) return null;
  return trimmed;
}

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\r\n]/g, ' ');
  return trimmed.slice(0, 120) || null;
}
