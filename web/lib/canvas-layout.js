/**
 * 编排画布算法模块（纯函数）
 * 提供环检测、DAG 拓扑分层与布局数据合并过滤
 */

/**
 * 检测在 parentsMap 中添加 fromParentId -> toChildId 有向边是否会产生直接或间接环
 *
 * @param {Record<string, string[]>} parentsMap 子节点到父节点列表的映射 { [childId]: [parentId, ...] }
 * @param {string} fromParentId 拟添加的父节点 ID
 * @param {string} toChildId 拟添加的子节点 ID
 * @returns {boolean} true 表示会产生环（非法操作）；false 表示无环（安全）
 */
export function wouldCreateCycle(parentsMap = {}, fromParentId, toChildId) {
  if (!fromParentId || !toChildId) return false;
  if (fromParentId === toChildId) return true;

  const safeMap = parentsMap && typeof parentsMap === 'object' ? parentsMap : {};
  const visited = new Set();
  const queue = [fromParentId];

  while (queue.length > 0) {
    const curr = queue.shift();
    if (curr === toChildId) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);

    const parents = safeMap[curr] || [];
    for (const p of parents) {
      if (p === toChildId) return true;
      if (!visited.has(p)) {
        queue.push(p);
      }
    }
  }

  return false;
}

/**
 * 计算任务节点的拓扑分层（从根节点第 0 层依次向后排列）
 *
 * @param {Array<{ id: string, [key: string]: any }>} tasks 当前存在的任务卡片列表
 * @param {Record<string, string[]>} parentsMap 子节点 -> 父节点列表的映射
 * @param {string[]} [customOrder] 自定义顺序数组
 * @returns {{
 *   layers: Array<{ layerIndex: number, tasks: Array<any> }>,
 *   layerOfTask: Record<string, number>,
 *   validParentsMap: Record<string, string[]>
 * }}
 */
export function computeHierarchicalLayers(tasks = [], parentsMap = {}, customOrder = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { layers: [], layerOfTask: {}, validParentsMap: {} };
  }

  const validTaskMap = new Map();
  for (const t of tasks) {
    if (t && t.id) {
      validTaskMap.set(t.id, t);
    }
  }

  // 1. 过滤 parentsMap，剔除不存在或已删除的父节点，杜绝断链导致的异常
  const validParentsMap = {};
  for (const [childId, parents] of Object.entries(parentsMap || {})) {
    if (validTaskMap.has(childId) && Array.isArray(parents)) {
      validParentsMap[childId] = parents.filter(p => validTaskMap.has(p) && p !== childId);
    }
  }

  // 确保所有任务都有 entry
  for (const id of validTaskMap.keys()) {
    if (!validParentsMap[id]) {
      validParentsMap[id] = [];
    }
  }

  // 2. 递归或迭代计算每个节点的层级
  const layerOfTask = {};
  const visiting = new Set();

  function getLayer(id) {
    if (id in layerOfTask) return layerOfTask[id];
    if (visiting.has(id)) {
      // 容错防环：若存在历史异常环，断开环并作为根节点
      return 0;
    }

    visiting.add(id);
    const parents = validParentsMap[id] || [];

    if (parents.length === 0) {
      layerOfTask[id] = 0;
      visiting.delete(id);
      return 0;
    }

    let maxParentLayer = 0;
    for (const p of parents) {
      const pl = getLayer(p);
      if (pl > maxParentLayer) {
        maxParentLayer = pl;
      }
    }

    const myLayer = maxParentLayer + 1;
    layerOfTask[id] = myLayer;
    visiting.delete(id);
    return myLayer;
  }

  for (const id of validTaskMap.keys()) {
    getLayer(id);
  }

  // 3. 构建层级桶
  const layerBuckets = new Map();
  for (const [id, layerIdx] of Object.entries(layerOfTask)) {
    if (!layerBuckets.has(layerIdx)) {
      layerBuckets.set(layerIdx, []);
    }
    const taskObj = validTaskMap.get(id);
    if (taskObj) {
      layerBuckets.get(layerIdx).push(taskObj);
    }
  }

  // 4. 层级按 0, 1, 2... 递增排序；同层内按 customOrder 排序
  const orderIndexMap = new Map();
  if (Array.isArray(customOrder)) {
    customOrder.forEach((id, idx) => {
      orderIndexMap.set(id, idx);
    });
  }

  const sortedLayerIndices = Array.from(layerBuckets.keys()).sort((a, b) => a - b);
  const layers = sortedLayerIndices.map(layerIndex => {
    const layerTasks = layerBuckets.get(layerIndex) || [];
    layerTasks.sort((a, b) => {
      const idxA = orderIndexMap.has(a.id) ? orderIndexMap.get(a.id) : 999999;
      const idxB = orderIndexMap.has(b.id) ? orderIndexMap.get(b.id) : 999999;
      if (idxA !== idxB) return idxA - idxB;
      return 0;
    });
    return { layerIndex, tasks: layerTasks };
  });

  return {
    layers,
    layerOfTask,
    validParentsMap
  };
}

/**
 * 合并卡片中的初始 parentIds 与 .state/board-layout.json 中的自定义布局数据
 * 过滤已删除任务 ID，确保安全性与只读原则
 *
 * @param {Array<any>} cards 卡片数组
 * @param {object} [savedLayout] 从 board-layout.json 读取的数据
 * @returns {{
 *   tasks: Array<any>,
 *   parentsMap: Record<string, string[]>,
 *   order: string[]
 * }}
 */
export function mergeLayout(cards = [], savedLayout = null) {
  if (!Array.isArray(cards)) {
    return { tasks: [], parentsMap: {}, order: [] };
  }

  const existingIds = new Set(cards.map(c => c.id).filter(Boolean));
  const parentsMap = {};

  // 1. 优先读取 savedLayout.parents；若无记录则降级读取 card.parentIds
  const savedParents = savedLayout?.parents && typeof savedLayout.parents === 'object'
    ? savedLayout.parents
    : null;

  for (const card of cards) {
    if (!card || !card.id) continue;
    const cid = card.id;

    if (savedParents && cid in savedParents) {
      const list = Array.isArray(savedParents[cid]) ? savedParents[cid] : [];
      parentsMap[cid] = list.filter(p => existingIds.has(p) && p !== cid);
    } else if (Array.isArray(card.parentIds)) {
      parentsMap[cid] = card.parentIds.filter(p => existingIds.has(p) && p !== cid);
    } else {
      parentsMap[cid] = [];
    }
  }

  // 2. 处理顺序
  const savedOrder = Array.isArray(savedLayout?.order) ? savedLayout.order : [];
  const validOrder = savedOrder.filter(id => existingIds.has(id));

  // 未在 savedOrder 里的卡片，排在后面
  const orderedIds = new Set(validOrder);
  const fullOrder = [...validOrder];
  for (const card of cards) {
    if (card && card.id && !orderedIds.has(card.id)) {
      fullOrder.push(card.id);
      orderedIds.add(card.id);
    }
  }

  const tasksMap = new Map(cards.map(c => [c.id, c]));
  const orderedTasks = fullOrder.map(id => tasksMap.get(id)).filter(Boolean);

  return {
    tasks: orderedTasks,
    parentsMap,
    order: fullOrder
  };
}
