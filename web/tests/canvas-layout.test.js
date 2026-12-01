import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  wouldCreateCycle,
  computeHierarchicalLayers,
  computeConnectedComponents,
  computeSerpentineLayout,
  computeFanOutLayout,
  mergeLayout,
  pruneLayoutPositions
} from '../lib/canvas-layout.js';
import { LayoutStore } from '../lib/layout-store.js';
import { parseCard } from '../lib/card-parser.js';
import { SettingsStore } from '../lib/settings-store.js';
import { createServer } from '../server.js';

describe('Canvas Layout Pure Function Algorithms', () => {
  describe('wouldCreateCycle', () => {
    test('invalid or empty inputs return false', () => {
      assert.equal(wouldCreateCycle({}, '', 'B'), false);
      assert.equal(wouldCreateCycle({}, 'A', ''), false);
      assert.equal(wouldCreateCycle(null, 'A', 'B'), false);
    });

    test('self loop (A -> A) is immediately detected as cycle', () => {
      assert.equal(wouldCreateCycle({}, 'A', 'A'), true);
      assert.equal(wouldCreateCycle({ A: ['B'] }, 'A', 'A'), true);
    });

    test('direct cycle (A -> B, then trying B -> A) is detected', () => {
      // Existing: B's parent is A (A -> B)
      const parentsMap = { B: ['A'] };
      // Proposing: A's parent is B (B -> A) => Cycle!
      assert.equal(wouldCreateCycle(parentsMap, 'B', 'A'), true);
      // Valid connection: C's parent is B (B -> C) => Safe
      assert.equal(wouldCreateCycle(parentsMap, 'B', 'C'), false);
    });

    test('multi-hop indirect cycle (A -> B -> C -> D, then trying D -> A) is detected', () => {
      const parentsMap = {
        B: ['A'],
        C: ['B'],
        D: ['C']
      };
      // Proposing: A's parent is D (D -> A) => Cycle A->B->C->D->A!
      assert.equal(wouldCreateCycle(parentsMap, 'D', 'A'), true);
      // Proposing: A's parent is C (C -> A) => Cycle A->B->C->A!
      assert.equal(wouldCreateCycle(parentsMap, 'C', 'A'), true);
      // Valid: E's parent is D => Safe
      assert.equal(wouldCreateCycle(parentsMap, 'D', 'E'), false);
    });

    test('diamond DAG without cycles is permitted', () => {
      // A -> B, A -> C, B -> D, C -> D (D has multiple parents B and C)
      const parentsMap = {
        B: ['A'],
        C: ['A'],
        D: ['B', 'C']
      };
      // Safe: E's parent is D
      assert.equal(wouldCreateCycle(parentsMap, 'D', 'E'), false);
      // Cycle: A's parent is D (D -> A)
      assert.equal(wouldCreateCycle(parentsMap, 'D', 'A'), true);
    });
  });

  describe('computeHierarchicalLayers', () => {
    test('returns empty layers for empty task list', () => {
      const res = computeHierarchicalLayers([], {});
      assert.deepEqual(res.layers, []);
      assert.deepEqual(res.layerOfTask, {});
    });

    test('isolated tasks without parents are placed in layer 0', () => {
      const tasks = [
        { id: 'task-1', title: 'Task 1' },
        { id: 'task-2', title: 'Task 2' }
      ];
      const res = computeHierarchicalLayers(tasks, {});
      assert.equal(res.layers.length, 1);
      assert.equal(res.layers[0].layerIndex, 0);
      assert.equal(res.layers[0].tasks.length, 2);
      assert.equal(res.layerOfTask['task-1'], 0);
      assert.equal(res.layerOfTask['task-2'], 0);
    });

    test('computes sequential layers: A (0) -> B (1) -> C (2)', () => {
      const tasks = [
        { id: 'task-A', title: 'A' },
        { id: 'task-B', title: 'B' },
        { id: 'task-C', title: 'C' }
      ];
      const parentsMap = {
        'task-B': ['task-A'],
        'task-C': ['task-B']
      };
      const res = computeHierarchicalLayers(tasks, parentsMap);
      assert.equal(res.layers.length, 3);
      assert.equal(res.layerOfTask['task-A'], 0);
      assert.equal(res.layerOfTask['task-B'], 1);
      assert.equal(res.layerOfTask['task-C'], 2);
    });

    test('multiple parents: layer is max(parent layers) + 1', () => {
      const tasks = [
        { id: 'root-1' }, // 0
        { id: 'root-2' }, // 0
        { id: 'child-1' }, // parent: root-1 => 1
        { id: 'join-task' } // parents: [child-1 (1), root-2 (0)] => 2
      ];
      const parentsMap = {
        'child-1': ['root-1'],
        'join-task': ['child-1', 'root-2']
      };
      const res = computeHierarchicalLayers(tasks, parentsMap);
      assert.equal(res.layerOfTask['root-1'], 0);
      assert.equal(res.layerOfTask['root-2'], 0);
      assert.equal(res.layerOfTask['child-1'], 1);
      assert.equal(res.layerOfTask['join-task'], 2);
    });

    test('dangling / deleted parents are automatically pruned', () => {
      const tasks = [
        { id: 'task-live' }
      ];
      const parentsMap = {
        'task-live': ['deleted-parent-xyz']
      };
      const res = computeHierarchicalLayers(tasks, parentsMap);
      // Since deleted-parent-xyz does not exist in tasks, it is pruned and task-live becomes layer 0
      assert.equal(res.layerOfTask['task-live'], 0);
      assert.deepEqual(res.validParentsMap['task-live'], []);
    });

    test('respects customOrder within each layer', () => {
      const tasks = [
        { id: 't1' },
        { id: 't2' },
        { id: 't3' }
      ];
      const customOrder = ['t3', 't1', 't2'];
      const res = computeHierarchicalLayers(tasks, {}, customOrder);
      const layer0Ids = res.layers[0].tasks.map(t => t.id);
      assert.deepEqual(layer0Ids, ['t3', 't1', 't2']);
    });
  });

  describe('mergeLayout', () => {
    test('falls back to card.parentIds if no saved layout exists', () => {
      const cards = [
        { id: 't1', parentIds: [] },
        { id: 't2', parentIds: ['t1'] }
      ];
      const merged = mergeLayout(cards, null);
      assert.deepEqual(merged.parentsMap['t1'], []);
      assert.deepEqual(merged.parentsMap['t2'], ['t1']);
      assert.deepEqual(merged.order, ['t1', 't2']);
    });

    test('savedLayout overrides card.parentIds', () => {
      const cards = [
        { id: 't1', parentIds: [] },
        { id: 't2', parentIds: ['t1'] } // Initial: t2 parent is t1
      ];
      const savedLayout = {
        order: ['t2', 't1'],
        parents: {
          't1': ['t2'], // Overridden: t1 parent is t2
          't2': []
        }
      };
      const merged = mergeLayout(cards, savedLayout);
      assert.deepEqual(merged.parentsMap['t1'], ['t2']);
      assert.deepEqual(merged.parentsMap['t2'], []);
      assert.deepEqual(merged.order, ['t2', 't1']);
    });

    test('prunes non-existent / deleted task IDs from savedLayout', () => {
      const cards = [
        { id: 'live-1' },
        { id: 'live-2' }
      ];
      const savedLayout = {
        order: ['ghost-task', 'live-2', 'another-ghost', 'live-1'],
        parents: {
          'live-1': ['ghost-parent'],
          'ghost-child': ['live-2']
        }
      };
      const merged = mergeLayout(cards, savedLayout);
      // ghost-parent was pruned
      assert.deepEqual(merged.parentsMap['live-1'], []);
      // ghost-child not in cards
      assert.equal(merged.parentsMap['ghost-child'], undefined);
      // ghost IDs filtered from order
      assert.deepEqual(merged.order, ['live-2', 'live-1']);
    });
  });
});

describe('LayoutStore Unit Tests', () => {
  let tmpDir;
  let layoutStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-layout-test-'));
    layoutStore = new LayoutStore();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('load returns empty structure when file does not exist', () => {
    const layout = layoutStore.load(tmpDir);
    assert.deepEqual(layout, { order: [], parents: {} });
  });

  test('save writes valid json into .state/board-layout.json', () => {
    const toSave = {
      order: ['a', 'b'],
      parents: {
        'b': ['a']
      }
    };
    const saved = layoutStore.save(tmpDir, toSave);
    assert.deepEqual(saved.order, ['a', 'b']);
    assert.deepEqual(saved.parents, { b: ['a'] });
    assert.ok(saved.updatedAt);

    // Verify written file
    const loaded = layoutStore.load(tmpDir);
    assert.deepEqual(loaded.order, ['a', 'b']);
    assert.deepEqual(loaded.parents, { b: ['a'] });
  });

  test('save rejects cyclic dependencies with clear error message', () => {
    const cyclicLayout = {
      order: ['a', 'b'],
      parents: {
        'a': ['b'],
        'b': ['a']
      }
    };
    assert.throws(() => {
      layoutStore.save(tmpDir, cyclicLayout);
    }, /检测到循环上下级依赖（环）/);
  });
});

describe('Card Parser with parentIds', () => {
  const baseCard = {
    schema: 1,
    id: 'test-card',
    title: 'Test Title',
    source: 'custom-agent',
    feedbackDoc: 'feedback.md',
    doneMarker: 'DONE-test'
  };

  test('parseCard preserves optional parentIds when valid', () => {
    const raw = {
      ...baseCard,
      id: 'task-with-parents',
      parentIds: ['parent-1', 'parent-2']
    };
    const parsed = parseCard(JSON.stringify(raw), 'C:/fake/tasks/task-with-parents.json', 'C:/fake');
    assert.ok(parsed.card);
    assert.deepEqual(parsed.card.parentIds, ['parent-1', 'parent-2']);
  });

  test('parseCard defaults parentIds to empty array when absent', () => {
    const rawNoParents = {
      ...baseCard,
      id: 'task-no-parents'
    };
    const parsed = parseCard(JSON.stringify(rawNoParents), 'C:/fake/tasks/task-no-parents.json', 'C:/fake');
    assert.ok(parsed.card);
    assert.deepEqual(parsed.card.parentIds, []);
  });

  test('parseCard rejects non-array parentIds with validation error', () => {
    const rawInvalidParents = {
      ...baseCard,
      id: 'task-invalid-parents',
      parentIds: 'not-an-array'
    };
    const parsed = parseCard(JSON.stringify(rawInvalidParents), 'C:/fake/tasks/task-invalid-parents.json', 'C:/fake');
    assert.equal(parsed.card, null);
    assert.match(parsed.error, /parentIds 必须为字符串数组/);
  });
});

describe('Canvas Layout HTTP Endpoints', () => {
  let tmpWorkDir;
  let tmpDataDir;
  let serverInstance;
  let baseUrl;
  let settingsStore;
  const testPassword = 'test-secret-password-123';

  beforeEach(async () => {
    tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-http-work-'));
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-http-data-'));

    // Create tasks directory and 2 sample cards
    const tasksDir = path.join(tmpWorkDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });

    const card1 = {
      schema: 1,
      id: 'http-task-1',
      title: 'HTTP Task 1',
      source: 'test',
      feedbackDoc: 'fb1.md',
      doneMarker: 'DONE-1',
      createdAt: new Date().toISOString(),
      parentIds: []
    };
    const card2 = {
      schema: 1,
      id: 'http-task-2',
      title: 'HTTP Task 2',
      source: 'test',
      feedbackDoc: 'fb2.md',
      doneMarker: 'DONE-2',
      createdAt: new Date().toISOString(),
      parentIds: ['http-task-1']
    };

    fs.writeFileSync(path.join(tasksDir, 'http-task-1.json'), JSON.stringify(card1), 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'http-task-2.json'), JSON.stringify(card2), 'utf8');

    const settingsFilePath = path.join(tmpDataDir, 'settings.json');
    settingsStore = new SettingsStore(settingsFilePath);
    settingsStore.save({
      workDirectory: tmpWorkDir,
      refreshIntervalSeconds: 10,
      accessPassword: testPassword
    });

    serverInstance = createServer({
      port: 0,
      dataDir: tmpDataDir,
      workDir: tmpWorkDir,
      silent: true
    });

    await serverInstance.startPromise;
    const testPort = serverInstance.server.address().port;
    baseUrl = `http://127.0.0.1:${testPort}`;
  });

  afterEach(async () => {
    if (serverInstance) {
      await serverInstance.close();
    }
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {}
  });

  test('GET /api/layout returns hierarchical layers based on cards (public read)', async () => {
    const res = await fetch(`${baseUrl}/api/layout`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.ok(Array.isArray(data.layers));
    assert.equal(data.layerOfTask['http-task-1'], 0);
    assert.equal(data.layerOfTask['http-task-2'], 1);
  });

  test('PUT /api/layout updates layout and returns new hierarchy when authenticated', async () => {
    const payload = {
      order: ['http-task-2', 'http-task-1'],
      parents: {
        'http-task-2': []
      }
    };
    const putRes = await fetch(`${baseUrl}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify(payload)
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.success, true);
    assert.deepEqual(putData.order, ['http-task-2', 'http-task-1']);
    assert.equal(putData.layerOfTask['http-task-2'], 0);

    // Verify persistence via GET
    const getRes = await fetch(`${baseUrl}/api/layout`);
    const getData = await getRes.json();
    assert.deepEqual(getData.layout.order, ['http-task-2', 'http-task-1']);
    assert.ok(Array.isArray(getData.clusters));
    assert.ok(Array.isArray(getData.isolatedTasks));

    // Verify PUT/GET with freeform positions and layoutMode
    const posRes = await fetch(`${baseUrl}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({
        order: ['http-task-1', 'http-task-2'],
        parents: { 'http-task-2': ['http-task-1'] },
        positions: { 'http-task-1': { x: 40, y: 60 }, 'http-task-2': { x: 320, y: 60 } },
        layoutMode: 'freeform'
      })
    });
    assert.equal(posRes.status, 200);
    const posData = await posRes.json();
    assert.deepEqual(posData.positions, { 'http-task-1': { x: 40, y: 60 }, 'http-task-2': { x: 320, y: 60 } });
    assert.equal(posData.layoutMode, 'freeform');
    assert.equal(posData.clusters.length, 1);
    assert.equal(posData.isolatedTasks.length, 0);
  });

  test('PUT /api/layout rejects cyclic dependencies with status 400', async () => {
    const cyclicPayload = {
      parents: {
        'http-task-1': ['http-task-2'],
        'http-task-2': ['http-task-1']
      }
    };
    const res = await fetch(`${baseUrl}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify(cyclicPayload)
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /循环上下级依赖/);
  });

  test('PUT /api/layout enforces access password when configured', async () => {
    // Request without auth token => 401
    const unauthRes = await fetch(`${baseUrl}/api/layout`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: ['http-task-1'] })
    });
    assert.equal(unauthRes.status, 401);

    // Request with correct token => 200
    const authRes = await fetch(`${baseUrl}/api/layout`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-access-token': testPassword
      },
      body: JSON.stringify({ order: ['http-task-1'] })
    });
    assert.equal(authRes.status, 200);
  });
});

describe('Connected Components, Serpentine & Fan-Out Layouts', () => {
  test('computeConnectedComponents separates connected chains from isolated tasks', () => {
    const tasks = [
      { id: 'iso-1' },
      { id: 'A' },
      { id: 'B' },
      { id: 'C' },
      { id: 'iso-2' },
      { id: 'X' },
      { id: 'Y' }
    ];
    const parentsMap = { B: ['A'], C: ['B'], Y: ['X'] };
    const { clusters, isolatedTasks } = computeConnectedComponents(tasks, parentsMap, ['iso-1', 'A', 'B', 'C', 'iso-2', 'X', 'Y']);

    assert.equal(clusters.length, 2);
    assert.deepEqual(clusters[0].tasks.map(t => t.id), ['A', 'B', 'C']);
    assert.equal(clusters[0].isLinear, true);
    assert.deepEqual(clusters[1].tasks.map(t => t.id), ['X', 'Y']);
    assert.deepEqual(isolatedTasks.map(t => t.id), ['iso-1', 'iso-2']);
  });

  test('computeSerpentineLayout wraps long chains in S-shape (LTR row 0, RTL row 1)', () => {
    const tasks = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].map(id => ({ id }));
    const parentsMap = { T2: ['T1'], T3: ['T2'], T4: ['T3'], T5: ['T4'], T6: ['T5'] };
    const layout = computeSerpentineLayout(tasks, parentsMap, {
      columnsPerRow: 3,
      cardWidth: 200,
      cardHeight: 100,
      gapX: 40,
      gapY: 50
    });

    assert.equal(layout.bands, 2);
    assert.equal(layout.nodes.length, 6);
    const byId = Object.fromEntries(layout.nodes.map(n => [n.id, n]));

    // Row 0 LTR: T1 (col 0) -> T2 (col 1) -> T3 (col 2)
    assert.equal(byId.T1.dir, 'ltr');
    assert.equal(byId.T1.colIndex, 0);
    assert.equal(byId.T2.colIndex, 1);
    assert.equal(byId.T3.colIndex, 2);
    assert.equal(byId.T1.y, byId.T3.y);

    // Row 1 RTL: T4 wraps directly below T3 at col 2, then T5 -> col 1, T6 -> col 0
    assert.equal(byId.T4.dir, 'rtl');
    assert.equal(byId.T4.colIndex, 2);
    assert.equal(byId.T4.x, byId.T3.x);
    assert.ok(byId.T4.y > byId.T3.y);
    assert.equal(byId.T5.colIndex, 1);
    assert.equal(byId.T6.colIndex, 0);
    assert.equal(byId.T6.x, byId.T1.x);
  });

  test('computeSerpentineLayout stacks parallel branch nodes in same slot without vertical overlap', () => {
    const tasks = ['A', 'B1', 'B2', 'C', 'D'].map(id => ({ id }));
    const parentsMap = { B1: ['A'], B2: ['A'], C: ['B1', 'B2'], D: ['C'] };
    const layout = computeSerpentineLayout(tasks, parentsMap, {
      columnsPerRow: 3,
      cardWidth: 200,
      cardHeight: 100,
      gapX: 40,
      gapY: 50,
      stackGap: 20
    });
    const byId = Object.fromEntries(layout.nodes.map(n => [n.id, n]));
    assert.equal(byId.B1.x, byId.B2.x);
    assert.ok(byId.B2.y >= byId.B1.y + 120);
    // Row 1 (D) starts below the tallest stacked slot in row 0
    assert.ok(byId.D.y >= byId.B2.y + 100 + 50);
  });

  test('computeFanOutLayout spreads children vertically and centers parent', () => {
    const tasks = ['Root', 'C1', 'C2', 'C3'].map(id => ({ id }));
    const parentsMap = { C1: ['Root'], C2: ['Root'], C3: ['Root'] };
    const layout = computeFanOutLayout(tasks, parentsMap, {
      cardWidth: 200,
      cardHeight: 100,
      gapX: 60,
      gapY: 20
    });
    const byId = Object.fromEntries(layout.nodes.map(n => [n.id, n]));
    assert.equal(byId.Root.x, 0);
    assert.equal(byId.C1.x, 260);
    assert.equal(byId.C1.x, byId.C2.x);
    assert.equal(byId.Root.y, byId.C2.y);
    assert.ok(byId.C1.y < byId.C2.y && byId.C2.y < byId.C3.y);
  });

  test('LayoutStore persists optional positions and layoutMode and prunes invalid entries', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-pos-test-'));
    try {
      const store = new LayoutStore();
      const saved = store.save(tmpDir, {
        order: ['A', 'B'],
        parents: { B: ['A'] },
        positions: { A: { x: 10.6, y: 20.2 }, BAD: { x: 'nan', y: 5 } },
        layoutMode: 'freeform'
      });
      assert.deepEqual(saved.positions, { A: { x: 11, y: 20 } });
      assert.equal(saved.layoutMode, 'freeform');
      const loaded = store.load(tmpDir);
      assert.deepEqual(loaded.positions, { A: { x: 11, y: 20 } });
      assert.equal(loaded.layoutMode, 'freeform');

      const pruned = pruneLayoutPositions([{ id: 'A' }], { A: { x: 11, y: 20 }, GHOST: { x: 99, y: 99 } });
      assert.deepEqual(pruned, { A: { x: 11, y: 20 } });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
