// All consumers (monitor, scheduler, canvas, parameters) use this effective graph.
// Explicit layout entries override imported card/chain parents without changing cards.
export function buildTaskGraph(cards = [], chains = [], layout = {}) {
  const ids = new Map(cards.filter(c => c?.id).map(c => [c.id.toLowerCase(), c.id]));
  const canonical = id => ids.get(String(id).toLowerCase()) || String(id).trim();
  const parentsMap = Object.create(null);
  const parameterFlags = new Map();
  const add = (child, parent) => {
    if (!child || !parent) return;
    child = canonical(child); parent = canonical(parent);
    if (!ids.has(child.toLowerCase())) return;
    parentsMap[child] ||= [];
    if (!parentsMap[child].includes(parent)) parentsMap[child].push(parent);
  };
  for (const card of cards) {
    parentsMap[card.id] = [];
    for (const parent of [...(card.dependsOn || []), ...(card.parentIds || [])]) add(card.id, parent);
  }
  for (const chain of chains) {
    if (chain.enabled === false) continue;
    const links = Array.isArray(chain.links) ? chain.links
      : (chain.taskIds || []).slice(1).map((to, i) => ({ from: chain.taskIds[i], to }));
    for (const link of links) {
      add(link.to, link.from);
      const key = `${canonical(link.from)}\0${canonical(link.to)}`;
      parameterFlags.set(key, (parameterFlags.get(key) || false) || link.passParameters !== false);
    }
  }
  for (const [child, parents] of Object.entries(layout?.parents || {})) {
    const id = canonical(child);
    if (!ids.has(id.toLowerCase())) continue;
    parentsMap[id] = [];
    for (const parent of Array.isArray(parents) ? parents : []) add(id, parent);
  }
  const links = [];
  for (const [to, parents] of Object.entries(parentsMap)) {
    for (const from of parents) links.push({ from, to, passParameters: parameterFlags.get(`${from}\0${to}`) !== false });
  }
  const remaining = new Set(ids.values());
  const order = [];
  while (remaining.size) {
    const ready = [...remaining].filter(id => !parentsMap[id].some(p => remaining.has(p)));
    if (!ready.length) break;
    for (const id of ready) { remaining.delete(id); order.push(id); }
  }
  return { parentsMap, links, order: [...order, ...remaining], cycleTaskIds: [...remaining] };
}

export function assertAcyclicGraph(graph) {
  if (graph.cycleTaskIds.length) throw new Error('连接会形成循环上下级依赖，已取消');
}
