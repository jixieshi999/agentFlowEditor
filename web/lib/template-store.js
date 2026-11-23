import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeTaskCommandFile } from './command-writer.js';

const RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL']);
const RESERVED_REGEX = /^(COM|LPT)[1-9]$/i;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1F]/;

function remapSchema(schema, tasks, idMap) {
  if (!schema) return undefined;
  const result = structuredClone(schema);
  const rename = id => idMap.get(tasks.find(task => task.originalId === id)?.index) || id;
  if (result.properties) result.properties = Object.fromEntries(Object.entries(result.properties).map(([id, value]) => [rename(id), value]));
  if (result.required) result.required = result.required.map(rename);
  return result;
}

/**
 * 校验批次前缀合法性，严格防路径穿越与保留字注入
 * @param {string} prefix 批次前缀
 * @returns {string} 清洗后的合法前缀
 */
export function validateBatchPrefix(prefix) {
  if (!prefix || typeof prefix !== 'string') {
    throw new Error('批次前缀不能为空');
  }
  const trimmed = prefix.trim();
  if (!trimmed) {
    throw new Error('批次前缀不能为空');
  }
  if (trimmed.length > 64) {
    throw new Error('批次前缀长度不能超过 64 字符');
  }
  if (!/^[a-zA-Z0-9_\-]+$/.test(trimmed)) {
    throw new Error('批次前缀仅允许包含英文字母、数字、下划线(_)和短横线(-)');
  }
  const stem = trimmed.split('.')[0].toUpperCase();
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('.') ||
    trimmed.endsWith(' ') ||
    INVALID_FILENAME_CHARS.test(trimmed) ||
    RESERVED_NAMES.has(stem) ||
    RESERVED_REGEX.test(stem)
  ) {
    throw new Error(`批次前缀 "${trimmed}" 包含系统保留字或非法字符`);
  }
  return trimmed;
}

/**
 * 校验生成的任务 ID 是否符合 Schema 1 规范
 * @param {string} id 任务 ID
 */
export function validateTaskId(id) {
  if (!id || typeof id !== 'string') {
    throw new Error('任务 ID 不能为空');
  }
  const stem = id.split('.')[0].toUpperCase();
  if (
    id === '.' ||
    id === '..' ||
    id.endsWith('.') ||
    id.endsWith(' ') ||
    INVALID_FILENAME_CHARS.test(id) ||
    RESERVED_NAMES.has(stem) ||
    RESERVED_REGEX.test(stem)
  ) {
    throw new Error(`生成的任务 ID "${id}" 包含非法字符或系统保留字`);
  }
}

/**
 * 安全检查：确保目标路径必须严格位于 baseDir 目录内部，杜绝路径穿越
 * @param {string} baseDir 根基准目录
 * @param {string} targetPath 目标文件路径
 */
export function assertSafePathInside(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '') {
    throw new Error(`检测到非法路径穿越尝试: "${targetPath}" 不在安全工作目录内`);
  }
}

export class TemplateStore {
  getTemplatesDir(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') {
      throw new Error('工作目录不能为空');
    }
    return path.join(path.resolve(workDirectory), '.state', 'templates');
  }

  list(workDirectory) {
    try {
      const dir = this.getTemplatesDir(workDirectory);
      if (!fs.existsSync(dir)) {
        return [];
      }
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
      const list = [];
      for (const f of files) {
        try {
          const raw = fs.readFileSync(path.join(dir, f), 'utf8');
          const data = JSON.parse(raw);
          if (data && data.id && data.name) {
            list.push({
              id: data.id,
              name: data.name,
              description: data.description || '',
              taskCount: Array.isArray(data.tasks) ? data.tasks.length : 0,
              createdAt: data.createdAt,
              updatedAt: data.updatedAt
            });
          }
        } catch {}
      }
      list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      return list;
    } catch {
      return [];
    }
  }

  get(workDirectory, templateId) {
    if (!templateId || typeof templateId !== 'string') {
      throw new Error('模板 ID 不能为空');
    }
    // 防路径遍历
    const safeId = path.basename(templateId.trim());
    if (safeId !== templateId.trim()) {
      throw new Error('非法的模板 ID');
    }
    const filePath = path.join(this.getTemplatesDir(workDirectory), `${safeId}.json`);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  }

  create(workDirectory, { name, description = '', selectedTasks = [], parentsMap = {}, includeTaskDocs = false }) {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('模板名称不能为空');
    }
    if (!Array.isArray(selectedTasks) || selectedTasks.length === 0) {
      throw new Error('未选择任何任务卡片，无法保存为模板');
    }

    const cleanName = name.trim();
    const cleanDesc = (description || '').trim();

    // 建立选定任务 ID 集合及索引映射
    const selectedIds = new Set(selectedTasks.map(t => t.id).filter(Boolean));
    const idToIndexMap = new Map();
    selectedTasks.forEach((t, idx) => {
      idToIndexMap.set(t.id, idx);
    });

    const tasksData = [];
    for (let i = 0; i < selectedTasks.length; i++) {
      const task = selectedTasks[i];
      const tid = task.id;

      // 提取上下级关系并仅映射在 selectedIds 范围内的父节点
      const rawParents = Array.isArray(parentsMap[tid])
        ? parentsMap[tid]
        : (Array.isArray(task.parentIds) ? task.parentIds : []);

      const parentIndices = [];
      for (const p of rawParents) {
        if (selectedIds.has(p) && idToIndexMap.has(p)) {
          const pIdx = idToIndexMap.get(p);
          if (pIdx !== i && !parentIndices.includes(pIdx)) {
            parentIndices.push(pIdx);
          }
        }
      }

      let taskDocContent = null;
      if (includeTaskDocs && task.taskDoc) {
        try {
          if (fs.existsSync(task.taskDoc)) {
            const stat = fs.statSync(task.taskDoc);
            // 限制正文大小最大 256KB，防止模板膨胀
            if (stat.isFile() && stat.size <= 262144) {
              taskDocContent = fs.readFileSync(task.taskDoc, 'utf8');
            }
          }
        } catch {}
      }

      tasksData.push({
        index: i,
        originalId: tid,
        title: task.title || `步骤 ${i + 1}`,
        source: task.source || 'custom-agent',
        agent: task.agent || null,
        mode: task.mode || null,
        model: task.model || null,
        effort: task.effort || null,
        permission: task.permission || null,
        totalStages: typeof task.totalStages === 'number' ? task.totalStages : 4,
        tags: Array.isArray(task.tags) ? task.tags : [],
        parentIndices,
        inputSchema: task.inputSchema || null,
        outputSchema: task.outputSchema || null,
        parameterVersion: task.parameterVersion || null,
        inputVersions: task.inputVersions || {},
        requireInputParameters: task.requireInputParameters !== false,
        maxRetries: task.maxRetries,
        retryDelaySeconds: task.retryDelaySeconds,
        taskDocContent
      });
    }

    const tplId = `tpl-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const nowIso = new Date().toISOString();

    const template = {
      id: tplId,
      name: cleanName,
      description: cleanDesc,
      createdAt: nowIso,
      updatedAt: nowIso,
      tasks: tasksData
    };

    const dir = this.getTemplatesDir(workDirectory);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const targetFile = path.join(dir, `${tplId}.json`);
    fs.writeFileSync(targetFile, JSON.stringify(template, null, 2), 'utf8');
    return template;
  }

  update(workDirectory, templateId, { name, description }) {
    const existing = this.get(workDirectory, templateId);
    if (!existing) {
      throw new Error('未找到指定模板');
    }
    if (name !== undefined) {
      if (!name || typeof name !== 'string' || !name.trim()) {
        throw new Error('模板名称不能为空');
      }
      existing.name = name.trim();
    }
    if (description !== undefined) {
      existing.description = String(description || '').trim();
    }
    existing.updatedAt = new Date().toISOString();

    const filePath = path.join(this.getTemplatesDir(workDirectory), `${existing.id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(existing, null, 2), 'utf8');
    return existing;
  }

  delete(workDirectory, templateId) {
    if (!templateId || typeof templateId !== 'string') {
      throw new Error('模板 ID 不能为空');
    }
    const safeId = path.basename(templateId.trim());
    const filePath = path.join(this.getTemplatesDir(workDirectory), `${safeId}.json`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  }

  /**
   * 预览将要根据模板生成的文件列表与卡片对象
   */
  preview(workDirectory, templateId, batchPrefix, taskSubdir = 'tasks') {
    const template = this.get(workDirectory, templateId);
    if (!template) {
      throw new Error('未找到指定模板');
    }

    const prefix = validateBatchPrefix(batchPrefix);
    const resolvedWorkDir = path.resolve(workDirectory);
    const tasksDir = path.join(resolvedWorkDir, taskSubdir || 'tasks');

    const previewCards = [];
    const filesToGenerate = [];
    const conflicts = [];

    const indexToNewIdMap = new Map();
    template.tasks.forEach((t, i) => {
      const cardId = `${prefix}-${String(i + 1).padStart(2, '0')}`;
      validateTaskId(cardId);
      indexToNewIdMap.set(t.index ?? i, cardId);
    });

    for (let i = 0; i < template.tasks.length; i++) {
      const tplTask = template.tasks[i];
      const cardId = indexToNewIdMap.get(tplTask.index ?? i);

      // 上下级关系重映射为新生成卡片的 ID
      const newParentIds = (tplTask.parentIndices || [])
        .map(pIdx => indexToNewIdMap.get(pIdx))
        .filter(Boolean);

      const cardFileName = `${cardId}.json`;
      const taskDocName = `${cardId}-task.md`;
      const feedbackDocName = `${cardId}-feedback.md`;

      const cardFilePath = path.join(tasksDir, cardFileName);
      const taskDocPath = path.join(tasksDir, taskDocName);
      const feedbackDocPath = path.join(tasksDir, feedbackDocName);

      // 路径穿越强校验
      assertSafePathInside(resolvedWorkDir, cardFilePath);
      assertSafePathInside(resolvedWorkDir, taskDocPath);
      assertSafePathInside(resolvedWorkDir, feedbackDocPath);

      // 检测文件冲突
      if (fs.existsSync(cardFilePath)) conflicts.push(cardFilePath);
      if (fs.existsSync(taskDocPath)) conflicts.push(taskDocPath);
      if (fs.existsSync(feedbackDocPath)) conflicts.push(feedbackDocPath);

      filesToGenerate.push(cardFilePath, taskDocPath, feedbackDocPath);

      const relTaskDoc = path.join(taskSubdir || 'tasks', taskDocName).replace(/\\/g, '/');
      const relFeedbackDoc = path.join(taskSubdir || 'tasks', feedbackDocName).replace(/\\/g, '/');

      previewCards.push({
        schema: 1,
        id: cardId,
        title: tplTask.title,
        source: tplTask.source || 'custom-agent',
        taskDoc: relTaskDoc,
        feedbackDoc: relFeedbackDoc,
        doneMarker: `DONE-${cardId}`,
        blockedPrefix: 'BLOCKED:',
        progressPrefix: 'PROGRESS:',
        totalStages: tplTask.totalStages || 4,
        parentIds: newParentIds,
        autoStart: false,
        autoTrigger: newParentIds.length > 0,
        inputSchema: remapSchema(tplTask.inputSchema, template.tasks, indexToNewIdMap),
        outputSchema: tplTask.outputSchema || undefined,
        parameterVersion: tplTask.parameterVersion || undefined,
        inputVersions: Object.fromEntries(Object.entries(tplTask.inputVersions || {}).map(([id, version]) => [indexToNewIdMap.get(template.tasks.find(task => task.originalId === id)?.index) || id, version])),
        requireInputParameters: tplTask.requireInputParameters !== false,
        maxRetries: tplTask.maxRetries,
        retryDelaySeconds: tplTask.retryDelaySeconds,
        agent: tplTask.agent || undefined,
        mode: tplTask.mode || undefined,
        model: tplTask.model || undefined,
        effort: tplTask.effort || undefined,
        permission: tplTask.permission || undefined,
        taskDocContent: tplTask.taskDocContent || null
      });
    }

    return {
      template,
      batchPrefix: prefix,
      filesToGenerate,
      previewCards,
      hasConflicts: conflicts.length > 0,
      conflicts
    };
  }

  /**
   * 执行从模板生成卡片文件、任务单与回馈骨架，并同步层级关系
   */
  instantiate(workDirectory, templateId, batchPrefix, taskSubdir = 'tasks', layoutStore = null) {
    const previewData = this.preview(workDirectory, templateId, batchPrefix, taskSubdir);
    if (previewData.hasConflicts) {
      throw new Error(`文件已存在，为防覆盖已中止生成：\n${previewData.conflicts.join('\n')}`);
    }

    const resolvedWorkDir = path.resolve(workDirectory);
    const tasksDir = path.join(resolvedWorkDir, taskSubdir || 'tasks');
    if (!fs.existsSync(tasksDir)) {
      fs.mkdirSync(tasksDir, { recursive: true });
    }

    const createdFiles = [];
    const newParentsMap = {};
    const newCardIds = [];

    const nowIso = new Date().toISOString();

    for (const card of previewData.previewCards) {
      newCardIds.push(card.id);
      newParentsMap[card.id] = card.parentIds || [];

      // 1. 卡片 JSON
      const cardToSave = {
        schema: 1,
        id: card.id,
        title: card.title,
        source: card.source,
        createdAt: nowIso,
        taskDoc: card.taskDoc,
        feedbackDoc: card.feedbackDoc,
        doneMarker: card.doneMarker,
        blockedPrefix: card.blockedPrefix,
        progressPrefix: card.progressPrefix,
        totalStages: card.totalStages,
        staleAfterMinutes: 30,
        maxWatchHours: 30,
        autoStart: false,
        parentIds: card.parentIds
      };

      if (card.agent) cardToSave.agent = card.agent;
      if (card.mode) cardToSave.mode = card.mode;
      if (card.model) cardToSave.model = card.model;
      if (card.effort) cardToSave.effort = card.effort;
      if (card.permission) cardToSave.permission = card.permission;
      for (const key of ['autoTrigger', 'inputSchema', 'outputSchema', 'parameterVersion', 'inputVersions',
        'requireInputParameters', 'maxRetries', 'retryDelaySeconds']) {
        if (card[key] !== undefined) cardToSave[key] = card[key];
      }

      const cardPath = path.join(tasksDir, `${card.id}.json`);
      fs.writeFileSync(cardPath, JSON.stringify(cardToSave, null, 2), 'utf8');
      createdFiles.push(cardPath);

      // 2. 任务单文件
      const taskDocPath = path.join(resolvedWorkDir, card.taskDoc);
      const taskDocDir = path.dirname(taskDocPath);
      if (!fs.existsSync(taskDocDir)) {
        fs.mkdirSync(taskDocDir, { recursive: true });
      }

      const taskContent = card.taskDocContent
        ? card.taskDocContent
        : `# 任务单：${card.title}\n\n任务 ID：\`${card.id}\`\n\n## 任务目标\n\n请按步骤完成本任务。\n`;
      fs.writeFileSync(taskDocPath, taskContent, 'utf8');
      createdFiles.push(taskDocPath);

      // 3. 回馈文档骨架文件（绝不预写 DONE-）
      const feedbackDocPath = path.join(resolvedWorkDir, card.feedbackDoc);
      const feedbackDocDir = path.dirname(feedbackDocPath);
      if (!fs.existsSync(feedbackDocDir)) {
        fs.mkdirSync(feedbackDocDir, { recursive: true });
      }

      const feedbackContent = `# ${card.title} 回馈\n\n（由执行 Agent 推进并写入 PROGRESS 进度）\n`;
      fs.writeFileSync(feedbackDocPath, feedbackContent, 'utf8');
      createdFiles.push(feedbackDocPath);

      // 4. 预写执行命令文件 <card.id>.command.txt（但不执行）
      try {
        const cmdRes = writeTaskCommandFile(workDirectory, card.id, {
          taskSubdirectory: taskSubdir,
          agent: card.agent || card.source || 'agy',
          model: card.model,
          effort: card.effort,
          permission: card.permission,
          parentIds: card.parentIds || [],
          taskDocRel: card.taskDoc,
          feedbackDocRel: card.feedbackDoc,
          doneMarker: card.doneMarker,
          autoTrigger: true
        });
        if (cmdRes?.filePath) createdFiles.push(cmdRes.filePath);
      } catch {}
    }

    // 5. 同步更新编排布局 (.state/board-layout.json)
    if (layoutStore) {
      try {
        const currentLayout = layoutStore.load(workDirectory);
        const nextOrder = [...currentLayout.order];
        for (const cid of newCardIds) {
          if (!nextOrder.includes(cid)) {
            nextOrder.push(cid);
          }
        }
        const nextParents = { ...currentLayout.parents, ...newParentsMap };
        layoutStore.save(workDirectory, {
          order: nextOrder,
          parents: nextParents
        });
      } catch (err) {
        console.warn('[TemplateStore] 同步布局到 board-layout.json 警告:', err.message);
      }
    }

    return {
      success: true,
      batchPrefix: previewData.batchPrefix,
      createdCount: previewData.previewCards.length,
      createdCards: previewData.previewCards.map(c => c.id),
      createdFiles
    };
  }
}
