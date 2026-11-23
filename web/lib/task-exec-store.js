import fs from 'node:fs';
import path from 'node:path';

/**
 * 任务级执行参数覆盖存储（.state/task-exec-settings.json）
 * 严格保持卡片文件只读，仅在此应用状态文件中记录用户的单次参数调整
 */
export class TaskExecStore {
  getPath(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') {
      throw new Error('工作目录不能为空');
    }
    return path.join(path.resolve(workDirectory), '.state', 'task-exec-settings.json');
  }

  loadAll(workDirectory) {
    try {
      const filePath = this.getPath(workDirectory);
      if (!fs.existsSync(filePath)) return {};
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed;
      }
      return {};
    } catch {
      return {};
    }
  }

  get(workDirectory, taskId) {
    if (!taskId || typeof taskId !== 'string') return null;
    const all = this.loadAll(workDirectory);
    return all[taskId.trim()] || null;
  }

  save(workDirectory, taskId, settings = {}) {
    if (!taskId || typeof taskId !== 'string' || !taskId.trim()) {
      throw new Error('任务 ID 不能为空');
    }
    const cleanId = taskId.trim();

    // 校验高危权限 riskConfirmed 约束
    if (settings.permission === 'auto' && settings.riskConfirmed !== true) {
      throw new Error('选择全部自动批准 (auto) 属于高危操作，必须确认已了解安全风险');
    }

    const all = this.loadAll(workDirectory);
    const updated = {
      agent: typeof settings.agent === 'string' && settings.agent.trim() ? settings.agent.trim() : null,
      mode: typeof settings.mode === 'string' && settings.mode.trim() ? settings.mode.trim() : 'cli',
      model: typeof settings.model === 'string' && settings.model.trim() ? settings.model.trim() : null,
      effort: typeof settings.effort === 'string' && settings.effort.trim() ? settings.effort.trim() : null,
      permission: typeof settings.permission === 'string' && settings.permission.trim() ? settings.permission.trim() : null,
      riskConfirmed: settings.permission === 'auto' ? Boolean(settings.riskConfirmed) : false,
      updatedAt: new Date().toISOString()
    };

    all[cleanId] = updated;

    const filePath = this.getPath(workDirectory);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(all, null, 2), 'utf8');
    return updated;
  }

  delete(workDirectory, taskId) {
    if (!taskId || typeof taskId !== 'string') return false;
    const cleanId = taskId.trim();
    const all = this.loadAll(workDirectory);
    if (!(cleanId in all)) return false;

    delete all[cleanId];
    const filePath = this.getPath(workDirectory);
    try {
      fs.writeFileSync(filePath, JSON.stringify(all, null, 2), 'utf8');
      return true;
    } catch {
      return false;
    }
  }
}
