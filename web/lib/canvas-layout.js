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

function normalizeGraphInputs(tasks = [], parentsMap = {}, customOrder = []) {
  const validTaskMap = new Map();
  for (const t of tasks) {
    if (t && t.id) {
      validTaskMap.set(t.id, t);
    }
  }

  // 过滤 parentsMap，剔除不存在或已删除的父节点，杜绝断链导致的异常
  const validParentsMap = {};
  const childrenMap = {};
  for (const id of validTaskMap.keys()) {
    validParentsMap[id] = [];
    childrenMap[id] = [];
  }

  for (const [childId, parents] of Object.entries(parentsMap || {})) {
    if (validTaskMap.has(childId) && Array.isArray(parents)) {
      const cleaned = Array.from(new Set(parents.filter(p => validTaskMap.has(p) && p !== childId)));
      validParentsMap[childId] = cleaned;
      for (const p of cleaned) {
        childrenMap[p].push(childId);
      }
    }
  }

  const orderIndexMap = new Map();
  if (Array.isArray(customOrder)) {
    customOrder.forEach((id, idx) => {
      if (!orderIndexMap.has(id)) orderIndexMap.set(id, idx);
    });
  }
  let fallbackIdx = orderIndexMap.size;
  for (const id of validTaskMap.keys()) {
    if (!orderIndexMap.has(id)) {
      orderIndexMap.set(id, fallbackIdx++);
    }
  }

  return { validTaskMap, validParentsMap, childrenMap, orderIndexMap };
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

  const { validTaskMap, validParentsMap, orderIndexMap } = normalizeGraphInputs(tasks, parentsMap, customOrder);

  // 计算每个节点的层级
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

  // 构建层级桶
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

  // 层级按 0, 1, 2... 递增排序；同层内按 customOrder 排序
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
 * 按无向连通分量聚类任务卡片，将“已连接链路块”与“未连线孤立卡片”分离。
 *
 * @param {Array<{ id: string, [key: string]: any }>} tasks
 * @param {Record<string, string[]>} parentsMap
 * @param {string[]} [customOrder]
 * @returns {{
 *   clusters: Array<{
 *     id: string,
 *     tasks: Array<any>,
 *     edges: Array<{ from: string, to: string }>,
 *     layerOfTask: Record<string, number>,
 *     maxLayer: number,
 *     isLinear: boolean
 *   }>,
 *   isolatedTasks: Array<any>,
 *   validParentsMap: Record<string, string[]>
 * }}
 */
export function computeConnectedComponents(tasks = [], parentsMap = {}, customOrder = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { clusters: [], isolatedTasks: [], validParentsMap: {} };
  }

  const { validTaskMap, validParentsMap, childrenMap, orderIndexMap } = normalizeGraphInputs(tasks, parentsMap, customOrder);
  const sortedIds = Array.from(validTaskMap.keys()).sort((a, b) => (orderIndexMap.get(a) ?? 999999) - (orderIndexMap.get(b) ?? 999999));

  const visited = new Set();
  const isolatedTasks = [];
  const rawClusters = [];

  for (const startId of sortedIds) {
    if (visited.has(startId)) continue;
    const hasLinks = validParentsMap[startId].length > 0 || childrenMap[startId].length > 0;
    if (!hasLinks) {
      visited.add(startId);
      isolatedTasks.push(validTaskMap.get(startId));
      continue;
    }

    const compIds = [];
    const queue = [startId];
    visited.add(startId);

    while (queue.length > 0) {
      const curr = queue.shift();
      compIds.push(curr);
      const neighbors = [...validParentsMap[curr], ...childrenMap[curr]];
      neighbors.sort((a, b) => (orderIndexMap.get(a) ?? 999999) - (orderIndexMap.get(b) ?? 999999));
      for (const n of neighbors) {
        if (!visited.has(n)) {
          visited.add(n);
          queue.push(n);
        }
      }
    }

    const compTasks = compIds
      .sort((a, b) => (orderIndexMap.get(a) ?? 999999) - (orderIndexMap.get(b) ?? 999999))
      .map(id => validTaskMap.get(id));

    const { layers, layerOfTask } = computeHierarchicalLayers(compTasks, validParentsMap, customOrder);
    const orderedTasks = layers.flatMap(l => l.tasks);
    const edges = [];
    let isLinear = true;

    for (const t of orderedTasks) {
      const ps = validParentsMap[t.id] || [];
      const cs = childrenMap[t.id] || [];
      if (ps.length > 1 || cs.length > 1) isLinear = false;
      for (const p of ps) {
        edges.push({ from: p, to: t.id });
      }
    }

    const minOrder = Math.min(...orderedTasks.map(t => orderIndexMap.get(t.id) ?? 999999));
    rawClusters.push({
      tasks: orderedTasks,
      edges,
      layerOfTask,
      maxLayer: layers.length > 0 ? layers[layers.length - 1].layerIndex : 0,
      isLinear,
      minOrder
    });
  }

  rawClusters.sort((a, b) => a.minOrder - b.minOrder);
  const clusters = rawClusters.map((cluster, idx) => ({
    id: `cluster-${idx + 1}`,
    tasks: cluster.tasks,
    edges: cluster.edges,
    layerOfTask: cluster.layerOfTask,
    maxLayer: cluster.maxLayer,
    isLinear: cluster.isLinear
  }));

  return { clusters, isolatedTasks, validParentsMap };
}

/**
 * 为连通分量或任务列表计算 S 形（蛇形折返）坐标布局。
 * 单链按每行 columnsPerRow 列从左到右、下一行从右到左折返排列；
 * 若某层存在多个并行分支，则在同一槽位内垂直紧凑堆叠并自动撑开行高防止重叠。
 *
 * @param {Array<{ id: string, [key: string]: any }>} tasks
 * @param {Record<string, string[]>} parentsMap
 * @param {object} [options]
 * @returns {{
 *   nodes: Array<{ id: string, task: any, x: number, y: number, width: number, height: number, stepIndex: number, bandIndex: number, colIndex: number, stackIndex: number, dir: 'ltr'|'rtl', layerIndex: number }>,
 *   width: number,
 *   height: number,
 *   columnsPerRow: number,
 *   bands: number
 * }}
 */
export function computeSerpentineLayout(tasks = [], parentsMap = {}, options = {}) {
  const columnsPerRow = Math.max(1, Math.min(8, Math.floor(Number(options.columnsPerRow) || 4)));
  const cardWidth = Number(options.cardWidth) || 236;
  const cardHeight = Number(options.cardHeight) || 116;
  const gapX = Number(options.gapX) || 44;
  const gapY = Number(options.gapY) || 48;
  const stackGap = Number(options.stackGap) || 18;
  const offsetX = Number(options.offsetX) || 0;
  const offsetY = Number(options.offsetY) || 0;

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { nodes: [], width: 0, height: 0, columnsPerRow, bands: 0 };
  }

  const { layers, validParentsMap } = computeHierarchicalLayers(tasks, parentsMap, options.customOrder || []);
  const hasEdges = Object.values(validParentsMap).some(list => list.length > 0);

  // 若完全无连线且只有一层，按单卡片步长折行排布，避免全部垂直挤在一列
  const stepBuckets = (!hasEdges && layers.length === 1)
    ? layers[0].tasks.map((t, idx) => ({ layerIndex: idx, tasks: [t] }))
    : layers;

  const bandMeta = new Map();
  const slotPlacements = [];

  stepBuckets.forEach((bucket, stepIndex) => {
    const bandIndex = Math.floor(stepIndex / columnsPerRow);
    const posInBand = stepIndex % columnsPerRow;
    const dir = bandIndex % 2 === 1 ? 'rtl' : 'ltr';
    const effectiveCols = Math.min(columnsPerRow, stepBuckets.length);
    const colIndex = dir === 'rtl' ? (effectiveCols - 1 - posInBand) : posInBand;
    const stackCount = bucket.tasks.length;
    const slotHeight = stackCount * cardHeight + Math.max(0, stackCount - 1) * stackGap;

    const prevMax = bandMeta.get(bandIndex) || 0;
    if (slotHeight > prevMax) bandMeta.set(bandIndex, slotHeight);

    slotPlacements.push({
      stepIndex,
      bandIndex,
      colIndex,
      dir,
      layerIndex: bucket.layerIndex,
      tasks: bucket.tasks
    });
  });

  const bandYStart = new Map();
  let cursorY = offsetY;
  const totalBands = bandMeta.size;
  for (let b = 0; b < totalBands; b++) {
    bandYStart.set(b, cursorY);
    cursorY += (bandMeta.get(b) || cardHeight) + gapY;
  }

  const nodes = [];
  let maxRight = 0;
  let maxBottom = 0;

  for (const slot of slotPlacements) {
    const baseY = bandYStart.get(slot.bandIndex) ?? offsetY;
    const bandHeight = bandMeta.get(slot.bandIndex) ?? cardHeight;
    const slotHeight = slot.tasks.length * cardHeight + Math.max(0, slot.tasks.length - 1) * stackGap;
    // 槽位在所属蛇形带内垂直居中对齐，使主干连线更平直
    const startY = baseY + Math.round((bandHeight - slotHeight) / 2);
    const x = offsetX + slot.colIndex * (cardWidth + gapX);

    slot.tasks.forEach((task, stackIndex) => {
      const y = startY + stackIndex * (cardHeight + stackGap);
      nodes.push({
        id: task.id,
        task,
        x,
        y,
        width: cardWidth,
        height: cardHeight,
        stepIndex: slot.stepIndex,
        bandIndex: slot.bandIndex,
        colIndex: slot.colIndex,
        stackIndex,
        dir: slot.dir,
        layerIndex: slot.layerIndex
      });
      maxRight = Math.max(maxRight, x + cardWidth - offsetX);
      maxBottom = Math.max(maxBottom, y + cardHeight - offsetY);
    });
  }

  return {
    nodes,
    width: maxRight,
    height: maxBottom,
    columnsPerRow,
    bands: totalBands
  };
}

/**
 * 为连通分量计算“扇形分支（左父右子扇出）”坐标布局。
 * 同一父节点的多个子任务按垂直对称扇面展开，父节点垂直居中于其子节点跨度。
 *
 * @param {Array<{ id: string, [key: string]: any }>} tasks
 * @param {Record<string, string[]>} parentsMap
 * @param {object} [options]
 * @returns {{
 *   nodes: Array<{ id: string, task: any, x: number, y: number, width: number, height: number, layerIndex: number }>,
 *   width: number,
 *   height: number
 * }}
 */
export function computeFanOutLayout(tasks = [], parentsMap = {}, options = {}) {
  const cardWidth = Number(options.cardWidth) || 236;
  const cardHeight = Number(options.cardHeight) || 116;
  const gapX = Number(options.gapX) || 64;
  const gapY = Number(options.gapY) || 24;
  const offsetX = Number(options.offsetX) || 0;
  const offsetY = Number(options.offsetY) || 0;

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { nodes: [], width: 0, height: 0 };
  }

  const { layers, validParentsMap } = computeHierarchicalLayers(tasks, parentsMap, options.customOrder || []);
  const childrenMap = {};
  for (const t of tasks) {
    if (t?.id) childrenMap[t.id] = [];
  }
  for (const [childId, parents] of Object.entries(validParentsMap)) {
    for (const p of parents) {
      if (childrenMap[p]) childrenMap[p].push(childId);
    }
  }

  // 按父节点顺序做重心排序，减少跨层交叉
  const yCenter = new Map();
  const rowUnit = cardHeight + gapY;

  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    if (li > 0) {
      layer.tasks.sort((a, b) => {
        const pa = validParentsMap[a.id] || [];
        const pb = validParentsMap[b.id] || [];
        const avgA = pa.length ? pa.reduce((sum, id) => sum + (yCenter.get(id) ?? 0), 0) / pa.length : 999999;
        const avgB = pb.length ? pb.reduce((sum, id) => sum + (yCenter.get(id) ?? 0), 0) / pb.length : 999999;
        return avgA - avgB;
      });
    }
    layer.tasks.forEach((t, idx) => {
      const preferred = (validParentsMap[t.id] || []).length
        ? (validParentsMap[t.id].reduce((sum, id) => sum + (yCenter.get(id) ?? idx * rowUnit), 0) / validParentsMap[t.id].length)
        : idx * rowUnit;
      yCenter.set(t.id, idx === 0 ? preferred : Math.max(preferred, yCenter.get(layer.tasks[idx - 1].id) + rowUnit));
    });
  }

  // 从右向左回溯，使父节点垂直居中对其子节点扇面
  for (let li = layers.length - 2; li >= 0; li--) {
    const layer = layers[li];
    layer.tasks.forEach((t) => {
      const children = childrenMap[t.id] || [];
      if (children.length > 0) {
        const ys = children.map(cid => yCenter.get(cid)).filter(v => v !== undefined);
        if (ys.length > 0) {
          yCenter.set(t.id, (Math.min(...ys) + Math.max(...ys)) / 2);
        }
      }
    });
    // 同层防重叠压缩调整
    for (let i = 1; i < layer.tasks.length; i++) {
      const prevId = layer.tasks[i - 1].id;
      const currId = layer.tasks[i].id;
      if (yCenter.get(currId) < yCenter.get(prevId) + rowUnit) {
        yCenter.set(currId, yCenter.get(prevId) + rowUnit);
      }
    }
  }

  const allY = Array.from(yCenter.values());
  const minY = allY.length ? Math.min(...allY) : 0;

  const nodes = [];
  let maxRight = 0;
  let maxBottom = 0;

  for (const layer of layers) {
    const x = offsetX + layer.layerIndex * (cardWidth + gapX);
    for (const t of layer.tasks) {
      const y = offsetY + Math.round((yCenter.get(t.id) ?? 0) - minY);
      nodes.push({
        id: t.id,
        task: t,
        x,
        y,
        width: cardWidth,
        height: cardHeight,
        layerIndex: layer.layerIndex
      });
      maxRight = Math.max(maxRight, x + cardWidth - offsetX);
      maxBottom = Math.max(maxBottom, y + cardHeight - offsetY);
    }
  }

  return { nodes, width: maxRight, height: maxBottom };
}

/**
 * 清洗自由布局坐标映射，剔除已不存在的任务 ID 与非法数值
 *
 * @param {Array<{ id: string }>} cards
 * @param {Record<string, { x: number, y: number }>} [rawPositions]
 * @returns {Record<string, { x: number, y: number }>}
 */
export function pruneLayoutPositions(cards = [], rawPositions = null) {
  if (!rawPositions || typeof rawPositions !== 'object' || Array.isArray(rawPositions)) {
    return {};
  }
  const existingIds = new Set((cards || []).map(c => c?.id).filter(Boolean));
  const cleaned = {};
  for (const [id, pos] of Object.entries(rawPositions)) {
    if (!existingIds.has(id) || !pos || typeof pos !== 'object') continue;
    const x = Number(pos.x);
    const y = Number(pos.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      cleaned[id] = { x: Math.round(x), y: Math.round(y) };
    }
  }
  return cleaned;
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
