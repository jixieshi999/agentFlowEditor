import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './state-files.js';

/** Stores per-task overrides in .state/task-exec-settings.json. */
export class TaskExecStore {
  getPath(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') throw new Error('工作目录不能为空');
    return path.join(path.resolve(workDirectory), '.state', 'task-exec-settings.json');
  }

  parse(raw) {
    if (raw === null) return {};
    try {
      const value = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {}
    throw new Error('执行设置覆盖文件不是有效的 JSON 对象');
  }

  read(workDirectory) {
    try { return fs.readFileSync(this.getPath(workDirectory)); }
    catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
  }

  loadAll(workDirectory) {
    try { return this.parse(this.read(workDirectory)); }
    catch { return {}; }
  }

  get(workDirectory, taskId) {
    if (!taskId || typeof taskId !== 'string') return null;
    const all = this.loadAll(workDirectory);
    const id = taskId.trim();
    return Object.hasOwn(all, id) ? all[id] : null;
  }

  prepareSave(raw, taskId, settings = {}) {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('任务 ID 不能为空');
    const cleanId = taskId.trim();
    const all = this.parse(raw);
    const previous = Object.hasOwn(all, cleanId) ? all[cleanId] : null;
    const text = value => typeof value === 'string' ? value.trim() || null : null;
    const permission = text(settings.permission);
    if (permission === 'auto' && settings.riskConfirmed !== true) {
      throw new Error('选择全部自动批准 (auto) 属于高危操作，必须确认已了解安全风险');
    }
    const fields = {
      agent: text(settings.agent),
      mode: text(settings.mode) || 'cli',
      model: text(settings.model),
      effort: text(settings.effort),
      permission,
      riskConfirmed: permission === 'auto' && settings.riskConfirmed === true
    };
    if (previous?.updatedAt && Object.entries(fields).every(([key, value]) => previous[key] === value)) {
      return { value: previous, bytes: raw };
    }
    const value = { ...previous, ...fields, updatedAt: new Date().toISOString() };
    Object.defineProperty(all, cleanId, { value, enumerable: true, configurable: true, writable: true });
    return { value, bytes: Buffer.from(JSON.stringify(all, null, 2)) };
  }

  save(workDirectory, taskId, settings = {}) {
    const raw = this.read(workDirectory);
    const prepared = this.prepareSave(raw, taskId, settings);
    if (prepared.bytes !== raw) writeJsonAtomic(this.getPath(workDirectory), this.parse(prepared.bytes));
    return prepared.value;
  }

  delete(workDirectory, taskId) {
    if (!taskId || typeof taskId !== 'string') return false;
    const cleanId = taskId.trim();
    const all = this.parse(this.read(workDirectory));
    if (!Object.hasOwn(all, cleanId)) return false;
    delete all[cleanId];
    writeJsonAtomic(this.getPath(workDirectory), all);
    return true;
  }
}
