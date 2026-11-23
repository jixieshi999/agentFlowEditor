import fs from 'node:fs';
import path from 'node:path';

/**
 * 标签管理与持久化存储服务
 * 数据存放于指定工作目录的 .state/tags.json
 * 结构：{ [taskId: string]: string[] }
 */
export class TagStore {
  /**
   * 规范化单个标签
   */
  normalizeTag(tag) {
    if (typeof tag !== 'string') {
      throw new Error('标签必须为文本内容');
    }
    const trimmed = tag.trim();
    if (!trimmed) {
      throw new Error('标签内容不能为空');
    }
    if (/[\r\n]/.test(trimmed)) {
      throw new Error('标签不能包含换行符');
    }
    if (trimmed.length > 20) {
      throw new Error('标签长度不能超过 20 个字符');
    }
    return trimmed;
  }

  /**
   * 规范化标签列表：去掉空白、验证长度、不区分大小写去重、最多 10 个
   */
  normalizeTags(tags) {
    if (!Array.isArray(tags)) {
      throw new Error('标签列表必须是数组');
    }

    const result = [];
    const seenLower = new Set();

    for (const raw of tags) {
      const normalized = this.normalizeTag(raw);
      const lower = normalized.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        result.push(normalized);
      }
    }

    if (result.length > 10) {
      throw new Error('每张卡片最多添加 10 个标签');
    }

    return result;
  }

  /**
   * 获取 tags.json 文件路径
   */
  getFilePath(workDirectory) {
    return path.join(path.resolve(workDirectory), '.state', 'tags.json');
  }

  /**
   * 读取工作目录下的 .state/tags.json
   */
  load(workDirectory) {
    const filePath = this.getFilePath(workDirectory);
    if (!fs.existsSync(filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return data;
      }
      return {};
    } catch {
      return {};
    }
  }

  /**
   * 保存到 .state/tags.json
   */
  save(workDirectory, data) {
    const filePath = this.getFilePath(workDirectory);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  /**
   * 获取某任务的合并标签列表（合并 card.tags 与 .state/tags.json，不区分大小写去重）
   */
  getTagsForTask(workDirectory, taskId, cardTags = []) {
    const data = this.load(workDirectory);
    const stateTags = Array.isArray(data[taskId]) ? data[taskId] : [];

    const merged = [];
    const seenLower = new Set();

    // 先加入卡片原有 tags
    if (Array.isArray(cardTags)) {
      for (const t of cardTags) {
        if (typeof t === 'string' && t.trim()) {
          const trimmed = t.trim();
          const lower = trimmed.toLowerCase();
          if (!seenLower.has(lower)) {
            seenLower.add(lower);
            merged.push(trimmed);
          }
        }
      }
    }

    // 再合并 state 中的 tags
    for (const t of stateTags) {
      if (typeof t === 'string' && t.trim()) {
        const trimmed = t.trim();
        const lower = trimmed.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          merged.push(trimmed);
        }
      }
    }

    return merged.slice(0, 10);
  }

  /**
   * 更新某任务在 .state/tags.json 中的标签
   */
  setTaskTags(workDirectory, taskId, rawTags) {
    if (!taskId || typeof taskId !== 'string') {
      throw new Error('无效的 taskId');
    }
    const normalized = this.normalizeTags(rawTags);
    const data = this.load(workDirectory);
    data[taskId] = normalized;
    this.save(workDirectory, data);
    return normalized;
  }

  /**
   * 汇总所有有效卡片的标签及其使用次数
   * validTaskIds: 可选的有效任务 ID 集合（若传入则自动忽略已不存在或已删除的卡片）
   * cardTagsMap: 可选的每张卡片本身声明的 tags 字典 { [taskId]: string[] }
   */
  getAllTagsWithCounts(workDirectory, validTaskIds = null, cardTagsMap = null) {
    const data = this.load(workDirectory);
    const validSet = validTaskIds ? new Set([...validTaskIds].map(id => id.toLowerCase())) : null;

    // 收集所有要计算的 taskId
    const taskIdsToProcess = new Set();
    if (validSet) {
      for (const id of validTaskIds) {
        taskIdsToProcess.add(id);
      }
    } else {
      for (const id of Object.keys(data)) {
        taskIdsToProcess.add(id);
      }
      if (cardTagsMap) {
        for (const id of Object.keys(cardTagsMap)) {
          taskIdsToProcess.add(id);
        }
      }
    }

    const tagCounts = new Map(); // key: lowerTag -> { tag: displayTag, count: number }

    for (const taskId of taskIdsToProcess) {
      // 忽略已不存在的卡片
      if (validSet && !validSet.has(taskId.toLowerCase())) {
        continue;
      }

      const cardTags = cardTagsMap ? (cardTagsMap[taskId] || []) : [];
      const tags = this.getTagsForTask(workDirectory, taskId, cardTags);

      for (const tag of tags) {
        const lower = tag.toLowerCase();
        if (!tagCounts.has(lower)) {
          tagCounts.set(lower, { tag, count: 0 });
        }
        tagCounts.get(lower).count += 1;
      }
    }

    const result = Array.from(tagCounts.values());
    result.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.tag.localeCompare(b.tag, 'zh-CN');
    });

    return result;
  }

  /**
   * 全局重命名标签
   */
  renameTag(workDirectory, oldTag, newTag) {
    const cleanOld = this.normalizeTag(oldTag);
    const cleanNew = this.normalizeTag(newTag);
    const oldLower = cleanOld.toLowerCase();
    const newLower = cleanNew.toLowerCase();

    if (oldLower === newLower) {
      return this.load(workDirectory);
    }

    const data = this.load(workDirectory);
    let changed = false;

    for (const [taskId, tags] of Object.entries(data)) {
      if (!Array.isArray(tags)) continue;
      const hasOld = tags.some(t => typeof t === 'string' && t.toLowerCase() === oldLower);
      if (hasOld) {
        const updated = tags.map(t => (t.toLowerCase() === oldLower ? cleanNew : t));
        data[taskId] = this.normalizeTags(updated);
        changed = true;
      }
    }

    if (changed) {
      this.save(workDirectory, data);
    }
    return data;
  }

  /**
   * 全局合并标签：将 sourceTags 合并入 targetTag
   */
  mergeTags(workDirectory, sourceTags, targetTag) {
    if (!Array.isArray(sourceTags) || sourceTags.length === 0) {
      throw new Error('请选择至少一个要合并的源标签');
    }
    const cleanTarget = this.normalizeTag(targetTag);
    const targetLower = cleanTarget.toLowerCase();

    const sourceLowerSet = new Set(
      sourceTags.map(t => this.normalizeTag(t).toLowerCase()).filter(lower => lower !== targetLower)
    );

    if (sourceLowerSet.size === 0) {
      return this.load(workDirectory);
    }

    const data = this.load(workDirectory);
    let changed = false;

    for (const [taskId, tags] of Object.entries(data)) {
      if (!Array.isArray(tags)) continue;
      const hasSource = tags.some(t => typeof t === 'string' && sourceLowerSet.has(t.toLowerCase()));
      if (hasSource) {
        const updated = tags.map(t => (sourceLowerSet.has(t.toLowerCase()) ? cleanTarget : t));
        data[taskId] = this.normalizeTags(updated);
        changed = true;
      }
    }

    if (changed) {
      this.save(workDirectory, data);
    }
    return data;
  }

  /**
   * 全局删除标签
   */
  deleteTag(workDirectory, tagToDelete) {
    const cleanTag = this.normalizeTag(tagToDelete);
    const lower = cleanTag.toLowerCase();

    const data = this.load(workDirectory);
    let changed = false;

    for (const [taskId, tags] of Object.entries(data)) {
      if (!Array.isArray(tags)) continue;
      const originalLen = tags.length;
      const updated = tags.filter(t => typeof t === 'string' && t.toLowerCase() !== lower);
      if (updated.length !== originalLen) {
        data[taskId] = updated;
        changed = true;
      }
    }

    if (changed) {
      this.save(workDirectory, data);
    }
    return data;
  }
}
