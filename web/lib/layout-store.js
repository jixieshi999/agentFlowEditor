import fs from 'node:fs';
import path from 'node:path';
import { wouldCreateCycle } from './canvas-layout.js';

/**
 * 编排布局与上下级关系存储（.state/board-layout.json）
 * 严格保持卡片文件只读，仅记录用户在看板画布上的拖动排序与层级连线
 */
export class LayoutStore {
  getPath(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') {
      throw new Error('工作目录不能为空');
    }
    return path.join(path.resolve(workDirectory), '.state', 'board-layout.json');
  }

  load(workDirectory) {
    try {
      const filePath = this.getPath(workDirectory);
      if (!fs.existsSync(filePath)) {
        return { order: [], parents: {} };
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return this.normalize(parsed);
    } catch {
      return { order: [], parents: {} };
    }
  }

  save(workDirectory, layout = {}) {
    const normalized = this.normalize(layout);

    // 全局防环强校验
    const parents = normalized.parents;
    const testMap = {};
    for (const [childId, parentList] of Object.entries(parents)) {
      for (const p of parentList) {
        if (wouldCreateCycle(testMap, p, childId)) {
          throw new Error(`检测到循环上下级依赖（环）："${p}" 与 "${childId}"，操作已被拦截`);
        }
        if (!testMap[childId]) testMap[childId] = [];
        testMap[childId].push(p);
      }
    }

    const filePath = this.getPath(workDirectory);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const toWrite = {
      order: normalized.order,
      parents: normalized.parents,
      updatedAt: new Date().toISOString()
    };
    if (normalized.positions) toWrite.positions = normalized.positions;
    if (normalized.layoutMode) toWrite.layoutMode = normalized.layoutMode;

    fs.writeFileSync(filePath, JSON.stringify(toWrite, null, 2), 'utf8');
    return toWrite;
  }

  normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { order: [], parents: {} };
    }

    const order = Array.isArray(raw.order)
      ? raw.order.map(x => String(x || '').trim()).filter(Boolean)
      : [];

    const parents = {};
    if (raw.parents && typeof raw.parents === 'object' && !Array.isArray(raw.parents)) {
      for (const [childId, list] of Object.entries(raw.parents)) {
        const cleanChild = String(childId || '').trim();
        if (!cleanChild) continue;
        if (Array.isArray(list)) {
          const cleanParents = list
            .map(p => String(p || '').trim())
            .filter(p => Boolean(p) && p !== cleanChild);
          parents[cleanChild] = Array.from(new Set(cleanParents));
        } else {
          parents[cleanChild] = [];
        }
      }
    }

    const result = { order, parents };

    if (raw.positions && typeof raw.positions === 'object' && !Array.isArray(raw.positions)) {
      const positions = {};
      for (const [taskId, pos] of Object.entries(raw.positions)) {
        const cleanId = String(taskId || '').trim();
        if (!cleanId || !pos || typeof pos !== 'object') continue;
        const x = Number(pos.x);
        const y = Number(pos.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          positions[cleanId] = { x: Math.round(x), y: Math.round(y) };
        }
      }
      if (Object.keys(positions).length > 0) {
        result.positions = positions;
      }
    }

    if (typeof raw.layoutMode === 'string') {
      const mode = raw.layoutMode.trim();
      if (['serpentine', 'fan', 'layered', 'freeform'].includes(mode)) {
        result.layoutMode = mode;
      }
    }

    return result;
  }
}
