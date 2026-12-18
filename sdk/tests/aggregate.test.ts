import { describe, expect, it } from 'vitest';
import { aggregateView } from '../src/aggregate.js';
import { computeNodeHash } from '../src/hash.js';
import type { ActionNode, PNode, PracticeNode } from '../src/model.js';

const FAKE = `sha256:${'a'.repeat(64)}`;
const FAKE2 = `sha256:${'b'.repeat(64)}`;
const GHOST = `sha256:${'d'.repeat(64)}`;

function action(name: string, extra: Partial<ActionNode> = {}): ActionNode {
  return { type: 'action', name, content: '', ...extra };
}

function practice(name: string, op: PracticeNode['op'], children: string[], extra: Partial<PracticeNode> = {}): PracticeNode {
  return {
    type: 'practice', name, content: '', op,
    children: children.map(h => ({ hash: h })),
    ...extra,
  };
}

/** Index a node under its computed hash — how every workspace and test fixture addresses nodes */
function put(nodes: Map<string, PNode>, n: PNode): string {
  const h = computeNodeHash(n);
  nodes.set(h, n);
  return h;
}

function fixture(): Map<string, PNode> {
  const nodes = new Map<string, PNode>();
  const boilH = put(nodes, action('Boil water', { attachments: [{ name: 'photo', hash: FAKE }] }));
  const rinseH = put(nodes, action('Rinse cup'));
  const gaiwanH = put(nodes, action('Gaiwan brew'));
  const glassH = put(nodes, action('Glass brew'));
  const prepH = put(nodes, practice('Prep', 'par', [boilH, rinseH]));
  const pickH = put(nodes, practice('Pick', 'choice', [gaiwanH, glassH]));
  const repeatH = put(nodes, practice('Repeat rinse', 'loop', [rinseH], { loop: { mode: 'count', count: 3 } }));
  put(nodes, practice('Make tea', 'seq', [prepH, pickH, repeatH]));
  return nodes;
}

describe('aggregateView', () => {
  it('declared inputs/outputs ride the aggregate view with provenance (needs and productions are visible to readers and search)', () => {
    const nodes = new Map<string, PNode>();
    const boilH = put(nodes, action('Boil water', { outputs: [{ name: 'boiling water', spec: '100°C' }] }));
    const pourH = put(nodes, action('Pour', {
      inputs: [{ name: 'boiling water', from: boilH }],
      outputs: [{ name: 'cup of tea', spec: '85°C' }],
    }));
    const p = put(nodes, practice('Make tea', 'seq', [boilH, pourH]));
    const v = aggregateView(p, nodes);
    expect(v.outputs).toEqual([
      { name: 'boiling water', spec: '100°C', refHash: boilH },
      { name: 'cup of tea', spec: '85°C', refHash: pourH },
    ]);
    expect(v.inputs).toEqual([{ name: 'boiling water', refHash: pourH }]);
  });

  it('unwired inputs (no from) still appear as declared needs, even though they generate no flow edge', () => {
    const nodes = new Map<string, PNode>();
    const prepH = put(nodes, action('Prep', { inputs: [{ name: 'PBS buffer', spec: 'pH 7.4' }] }));
    const p = put(nodes, practice('Stain', 'seq', [prepH]));
    const v = aggregateView(p, nodes);
    expect(v.flow).toEqual([]);
    expect(v.inputs).toEqual([{ name: 'PBS buffer', spec: 'pH 7.4', refHash: prepH }]);
  });

  it('set op: directory view aggregates no declared flows either', () => {
    const nodes = new Map<string, PNode>();
    const aH = put(nodes, action('A', { outputs: [{ name: 'thing' }] }));
    const bH = put(nodes, action('B', { inputs: [{ name: 'thing' }] }));
    const collectionH = put(nodes, practice('Collection', 'set', [aH, bH]));
    const v = aggregateView(collectionH, nodes);
    expect(v.inputs).toEqual([]);
    expect(v.outputs).toEqual([]);
  });

  it('action view: single step + own attachments', () => {
    const nodes = fixture();
    const boil = [...nodes.values()].find(n => n.name === 'Boil water')!;
    const boilH = computeNodeHash(boil);
    const v = aggregateView(boilH, nodes);
    expect(v.steps).toHaveLength(1);
    expect(v.steps[0]).toMatchObject({ name: 'Boil water', refHash: boilH });
    expect(v.attachments).toEqual([{ name: 'photo', hash: FAKE, refHash: boilH }]);
  });

  it('seq/par/choice/loop annotations land on the first step of the subtree', () => {
    const nodes = fixture();
    const tea = [...nodes.values()].find(n => n.name === 'Make tea')!;
    const v = aggregateView(computeNodeHash(tea), nodes);
    expect(v.steps.map(s => s.name)).toEqual(['Boil water', 'Rinse cup', 'Gaiwan brew', 'Glass brew', 'Rinse cup']);
    expect(v.steps.find(s => s.name === 'Boil water')!.note).toContain('parallel');
    expect(v.steps.find(s => s.name === 'Gaiwan brew')!.note).toContain('choose one');
    const rinseNotes = v.steps.filter(s => s.name === 'Rinse cup').map(s => s.note ?? '');
    expect(rinseNotes.some(n => n.includes('parallel'))).toBe(true);
    expect(rinseNotes.some(n => n.includes('repeat 3 times'))).toBe(true);
  });

  it('attachments deduplicated by hash+name (same blob under a different name = different use, kept)', () => {
    const nodes = new Map<string, PNode>();
    const a1 = put(nodes, action('A-one', { attachments: [{ name: 'photo', hash: FAKE }] }));
    const a2 = put(nodes, action('A-two', { attachments: [{ name: 'photo', hash: FAKE }] })); // same blob+name → deduped
    const a3 = put(nodes, action('A-three', { attachments: [{ name: 'screenshot', hash: FAKE }] })); // same blob, different name → kept
    const a4 = put(nodes, action('A-four', { attachments: [{ name: 'photo', hash: FAKE2 }] })); // different blob → kept
    const p = put(nodes, practice('P', 'seq', [a1, a2, a3, a4]));
    const v = aggregateView(p, nodes);
    expect(v.attachments).toEqual([
      { name: 'photo', hash: FAKE, refHash: a1 },
      { name: 'screenshot', hash: FAKE, refHash: a3 },
      { name: 'photo', hash: FAKE2, refHash: a4 },
    ]);
  });

  it('flow: inputs.from edges are derived bottom-up, keyed by hash', () => {
    const nodes = fixture();
    const tap = `sha256:${'c'.repeat(64)}`;
    const boil = [...nodes.values()].find(n => n.name === 'Boil water') as ActionNode;
    boil.inputs = [{ name: 'cold water', from: tap }];
    const tea = [...nodes.values()].find(n => n.name === 'Make tea')!;
    const v = aggregateView(computeNodeHash(tea), nodes);
    const edge = v.flow.find(f => f.name === 'cold water')!;
    expect(edge.fromHash).toBe(tap);
    expect(edge.toHash).toBe(computeNodeHash(boil));
  });

  it('until loop: renders the predicate instead of inventing a count', () => {
    const nodes = new Map<string, PNode>();
    const rinseH = put(nodes, action('Rinse cup'));
    const probe = put(nodes, practice('Probe', 'loop', [rinseH], { loop: { mode: 'until', until: 'the wash runs clear and foam-free' } }));
    const v = aggregateView(probe, nodes);
    expect(v.steps[0].note).toContain('repeat until: the wash runs clear and foam-free');
  });

  it('mixed-depth tree (par branch first): numbering monotonic, depths correct', () => {
    // make2: seq[ prep(par)[a1, a2], b ] — a1/a2 deeper than b
    const nodes = new Map<string, PNode>();
    const a1 = put(nodes, action('A-one'));
    const a2 = put(nodes, action('A-two'));
    const b = put(nodes, action('B'));
    const prep = put(nodes, practice('Prep', 'par', [a1, a2]));
    const make2 = put(nodes, practice('Mixed', 'seq', [prep, b]));
    const v = aggregateView(make2, nodes);
    const a1s = v.steps.find(s => s.name === 'A-one')!;
    const a2s = v.steps.find(s => s.name === 'A-two')!;
    const bs = v.steps.find(s => s.name === 'B')!;
    expect(a1s.depth - bs.depth).toBe(1); // A-one/A-two deeper than B
    expect(a2s.depth - bs.depth).toBe(1);
    expect(a1s.note).toBe('parallel');
    expect(a2s.note).toBe('parallel');
  });

  it('set op: directory view — children as entries, no execution aggregation', () => {
    const nodes = fixture();
    const tea = [...nodes.values()].find(n => n.name === 'Make tea')!;
    const teaH = computeNodeHash(tea);
    const boilH = computeNodeHash([...nodes.values()].find(n => n.name === 'Boil water')!);
    const deployH = put(nodes, practice('Deploy', 'seq', [boilH], { description: 'Deploy summary' }));
    const collectionH = put(nodes, practice('Collection', 'set', [teaH, deployH]));
    const v = aggregateView(collectionH, nodes);
    expect(v.steps).toEqual([
      { refHash: teaH, name: 'Make tea', depth: 0 },
      { refHash: deployH, name: 'Deploy', depth: 0, description: 'Deploy summary' },
    ]);
    expect(v.flow).toEqual([]);
    expect(v.attachments).toEqual([]); // no subtree attachment aggregation
  });

  it('twins: the same child hash on two paths renders as two steps (sharing is legal)', () => {
    const nodes = new Map<string, PNode>();
    const rinse = put(nodes, action('Rinse cup'));
    const p = put(nodes, practice('Double', 'seq', [rinse, rinse]));
    const v = aggregateView(p, nodes);
    expect(v.steps.map(s => s.refHash)).toEqual([rinse, rinse]);
  });

  it('dangling reference → missing placeholder (read tolerance), view still produced', () => {
    const nodes = new Map<string, PNode>();
    const bad = put(nodes, practice('Bad', 'seq', [GHOST]));
    const v = aggregateView(bad, nodes);
    expect(v.missing).toEqual([{ hash: GHOST, parentHash: bad, parentName: 'Bad' }]);
    expect(v.steps).toHaveLength(1);
    expect(v.steps[0].missing).toBe(true);
    expect(v.steps[0].refHash).toBe(GHOST);
  });

  it('set op: missing child yields a missing directory entry, present siblings untouched', () => {
    const nodes = new Map<string, PNode>();
    const here = put(nodes, practice('Here', 'seq', [put(nodes, action('A'))]));
    const dirNode = put(nodes, practice('Dir', 'set', [here, GHOST]));
    const v = aggregateView(dirNode, nodes);
    expect(v.steps.map(s => s.missing)).toEqual([undefined, true]);
    expect(v.steps[0].name).toBe('Here');
    expect(v.missing).toHaveLength(1);
  });

  it('nonexistent node raises E_NOT_FOUND', () => {
    expect(() => aggregateView(GHOST, new Map())).toThrowError(/does not exist/);
  });
});

/**
 * 选择相对推导（§7，POP 3.0.0）：读根之下有 choice 时，「要什么／出什么」相对一份选择
 * 推导——给了选择整体只沿被选分支；没给选择两张表不得呈现（并集是推断），并报告还差
 * 哪些选择。选择是读时上下文：不存储、不进哈希、不进文档。
 */
describe('selection-relative aggregation (POP 3.0.0)', () => {
  /** 玻璃壶分支：需买入、出「glass of tea」；盖碗分支：出「gaiwan tea」、附照片 */
  function choiceFixture(): { nodes: Map<string, PNode>; rootH: string; pickH: string; gaiwanH: string; glassH: string } {
    const nodes = new Map<string, PNode>();
    const boilH = put(nodes, action('Boil water', { outputs: [{ name: 'boiling water' }] }));
    const gaiwanH = put(nodes, action('Gaiwan brew', {
      inputs: [{ name: 'boiling water', from: boilH }],
      outputs: [{ name: 'gaiwan tea' }],
      attachments: [{ name: 'photo', hash: FAKE }],
    }));
    const glassH = put(nodes, action('Glass brew', {
      inputs: [{ name: 'boiling water', from: boilH }],
      outputs: [{ name: 'glass of tea' }],
    }));
    const pickH = put(nodes, practice('Pick', 'choice', [gaiwanH, glassH]));
    const rootH = put(nodes, practice('Make tea', 'seq', [boilH, pickH]));
    return { nodes, rootH, pickH, gaiwanH, glassH };
  }

  it('zero change: a document without choice nodes reads exactly as before — both tables present, no choicesNeeded', () => {
    const nodes = new Map<string, PNode>();
    const boilH = put(nodes, action('Boil water', { outputs: [{ name: 'boiling water' }] }));
    const pourH = put(nodes, action('Pour', { inputs: [{ name: 'boiling water', from: boilH }], outputs: [{ name: 'cup of tea' }] }));
    const p = put(nodes, practice('Make tea', 'seq', [boilH, pourH]));
    const v = aggregateView(p, nodes);
    expect(v.externalInputs).toEqual([]); // 与 2.x 逐字段一致（空数组也在）
    expect(v.finalOutputs).toEqual([{ name: 'cup of tea', spec: undefined, refHash: pourH }]);
    expect('choicesNeeded' in v).toBe(false);
    expect('choicesNeeded' in aggregateView(boilH, nodes)).toBe(false);
  });

  it('a made selection: the whole view follows only the selected branch (steps, attachments, flow, both tables)', () => {
    const { nodes, rootH, pickH, gaiwanH, glassH } = choiceFixture();
    const v = aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: gaiwanH }] });
    expect(v.steps.map(s => s.name)).toEqual(['Boil water', 'Gaiwan brew']);
    expect(v.steps.find(s => s.name === 'Gaiwan brew')!.note).toBeUndefined(); // 被选分支是要走的路，不是备选
    expect(v.attachments.map(a => a.name)).toEqual(['photo']);
    expect(v.finalOutputs).toEqual([{ name: 'gaiwan tea', refHash: gaiwanH }]);
    expect(v.externalInputs).toEqual([]); // boiling water 由树内的 Boil water 供给
    expect('choicesNeeded' in v).toBe(false);

    const other = aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: glassH }] });
    expect(other.steps.map(s => s.name)).toEqual(['Boil water', 'Glass brew']);
    expect(other.attachments).toEqual([]);
    expect(other.finalOutputs).toEqual([{ name: 'glass of tea', refHash: glassH }]);
  });

  it('no selection: steps stay full (each branch marked "choose one"), both tables omitted, the choice reported', () => {
    const { nodes, rootH, pickH, gaiwanH, glassH } = choiceFixture();
    const v = aggregateView(rootH, nodes);
    expect(v.steps.map(s => s.name)).toEqual(['Boil water', 'Gaiwan brew', 'Glass brew']); // 步骤照旧全量
    expect(v.steps.find(s => s.name === 'Gaiwan brew')!.note).toContain('choose one');
    expect(v.attachments.map(a => a.name)).toEqual(['photo']);
    expect('externalInputs' in v).toBe(false); // 两张表缺省——替它猜并集是推断
    expect('finalOutputs' in v).toBe(false);
    expect(v.choicesNeeded).toEqual([{
      nodeHash: pickH,
      name: 'Pick',
      branches: [{ branchHash: gaiwanH, name: 'Gaiwan brew' }, { branchHash: glassH, name: 'Glass brew' }],
    }]);
    // 同一子树 + 同一选择 → 同一视图（读法参数，不进身份）
    const again = aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: gaiwanH }] });
    expect(again).toEqual(aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: gaiwanH }] }));
  });

  it('choices inside branches the walk never takes are not required; ones on the taken path still are', () => {
    const nodes = new Map<string, PNode>();
    const aH = put(nodes, action('A', { outputs: [{ name: 'a' }] }));
    const bH = put(nodes, action('B', { outputs: [{ name: 'b' }] }));
    const cH = put(nodes, action('C', { outputs: [{ name: 'c' }] }));
    const innerH = put(nodes, practice('Inner', 'choice', [bH, cH])); // 只在被选分支里
    const lonelyH = put(nodes, practice('Lonely', 'choice', [aH, bH])); // 只在没被选的分支里
    const leftH = put(nodes, practice('Left', 'seq', [aH, innerH]));
    const rightH = put(nodes, practice('Right', 'seq', [lonelyH]));
    const outerH = put(nodes, practice('Outer', 'choice', [leftH, rightH]));
    const v = aggregateView(outerH, nodes, { choices: [{ nodeHash: outerH, branchHash: leftH }] });
    expect(v.steps.map(s => s.name)).toEqual(['A', 'B', 'C']); // 只走了 Left
    expect('finalOutputs' in v).toBe(false); // Inner 未决 → 两表仍然不呈现
    expect(v.choicesNeeded!.map(c => c.nodeHash)).toEqual([innerH]); // Lonely 没走到，不要求选
    // 选完 Inner：两表沿嵌套选择产出（Left 内没有 flow 边，A 与 B 的产出都是最终产出）
    const done = aggregateView(outerH, nodes, {
      choices: [{ nodeHash: outerH, branchHash: leftH }, { nodeHash: innerH, branchHash: bH }],
    });
    expect(done.finalOutputs.map(d => d.name)).toEqual(['a', 'b']);
    expect('choicesNeeded' in done).toBe(false);
  });

  it('a root-level choice works the same way (the read root itself is a choice)', () => {
    const nodes = new Map<string, PNode>();
    const aH = put(nodes, action('A', { outputs: [{ name: 'a' }] }));
    const bH = put(nodes, action('B', { outputs: [{ name: 'b' }] }));
    const pickH = put(nodes, practice('Pick', 'choice', [aH, bH]));
    const noSel = aggregateView(pickH, nodes);
    expect(noSel.steps.map(s => s.name)).toEqual(['A', 'B']);
    expect('finalOutputs' in noSel).toBe(false);
    const sel = aggregateView(pickH, nodes, { choices: [{ nodeHash: pickH, branchHash: bH }] });
    expect(sel.steps.map(s => s.name)).toEqual(['B']);
    expect(sel.finalOutputs).toEqual([{ name: 'b', spec: undefined, refHash: bH }]);
  });

  it('a bad selection is a local parameter error — E_NO_SUCH_BRANCH (not in the spec §6 table)', () => {
    const { nodes, rootH, pickH, gaiwanH } = choiceFixture();
    const boilH = computeNodeHash([...nodes.values()].find(n => n.name === 'Boil water')!);
    // 不存在的节点
    expect(() => aggregateView(rootH, nodes, { choices: [{ nodeHash: GHOST, branchHash: gaiwanH }] }))
      .toThrowError(/E_NO_SUCH_BRANCH|not a choice node/);
    // 存在但不是 choice 节点
    expect(() => aggregateView(rootH, nodes, { choices: [{ nodeHash: boilH, branchHash: gaiwanH }] }))
      .toThrowError(/not a choice node/);
    // 不是该 choice 的直接分支
    expect(() => aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: boilH }] }))
      .toThrowError(/not a direct branch/);
    // 文档不含 choice 时传 choices 同样是参数错误
    expect(() => aggregateView(rootH, nodes, { choices: [{ nodeHash: GHOST, branchHash: GHOST }] }))
      .toThrowError(/not a choice node/);
    const err = (() => {
      try {
        aggregateView(rootH, nodes, { choices: [{ nodeHash: pickH, branchHash: boilH }] });
      } catch (e) {
        return e as PracticeError;
      }
      throw new Error('should have thrown');
    })();
    expect(err.code).toBe('E_NO_SUCH_BRANCH');
  });
});
