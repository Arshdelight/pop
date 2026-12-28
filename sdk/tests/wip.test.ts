import { describe, expect, it } from 'vitest';
import { parseDocument } from '../src/doc.js';
import { createFromDoc } from '../src/store.js';
import { PracticeError } from '../src/errors.js';
import { exportSubtree } from '../src/export.js';
import { computeNodeHash } from '../src/hash.js';
import { parseNodeFromMatter, type ActionNode, type PracticeNode } from '../src/model.js';
import { initWorkspace, loadWorkspace, saveNode } from '../src/store.js';
import { tempDir } from './helpers.js';

/**
 * POP 3.1.0 的 `wip`（§2.3 / §6 / §9.1 / 附录 A12）：根节点上的「未完成」声明——
 * 只允许字面量 `true`（没有 false：缺省即完成，其余值 E_SCHEMA，§6）；只在文档根合法
 * （action 或非根 practice 上是 E_SCHEMA）；为 true 时参与哈希——写完即新版本；
 * 不带它的文档哈希与 3.1.0 之前逐字节一致。
 */

const H1 = 'sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377';
const H2 = 'sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f';
const H3 = 'sha256:95d4872db873283352020393a00381bfda021038ac701a107c33be8cab571d3a';
// 附录 A12：A3 的树在根上带 `wip: true`（由 sdk/scripts/vectors.ts 再生成）
const H12 = 'sha256:968f74b3b65c2658831a10af31cf265022ceffc2dce97294c9b0cb6c9ac0a5af';

/** A12 的 pin 形态（哈希层用——ChildRef 在文档通道要先展开，§9） */
const A12_DOC = {
  type: 'practice', name: 'Make tea', content: '', op: 'seq', wip: true as const,
  children: [{ hash: H1 }, { hash: H2 }],
};

/** 同一棵树的内联形态（A7 的可互换性：内联与 pin 同哈希）——文档通道测试用 */
const A12_INLINE_DOC = {
  type: 'practice', name: 'Make tea', content: '', op: 'seq', wip: true as const,
  children: [
    { type: 'action', name: 'Boil water', content: 'Heat until boiling.' },
    { type: 'action', name: 'Pour', description: 'Fill the cup', content: 'Pour along the wall to 70% full.',
      license: 'CC-BY-4.0', metadata: { 'x-demo': 'teapot' },
      inputs: [{ name: 'hot water', from: H1 }],
      outputs: [{ name: 'cup of tea', spec: '85°C' }] },
  ],
};

function action(name: string, extra: Partial<ActionNode> = {}): ActionNode {
  return { type: 'action', name, content: '', ...extra };
}

function practice(name: string, op: PracticeNode['op'], children: string[], extra: Partial<PracticeNode> = {}): PracticeNode {
  return { type: 'practice', name, content: '', op, children: children.map(h => ({ hash: h })), ...extra };
}

function expectSchemaError(run: () => unknown, match?: RegExp): PracticeError {
  let err: unknown;
  try {
    run();
  } catch (e) {
    err = e;
  }
  expect(err, 'expected a PracticeError').toBeInstanceOf(PracticeError);
  const pe = err as PracticeError;
  expect(pe.code).toBe('E_SCHEMA');
  if (match !== undefined) expect(pe.message).toMatch(match);
  return pe;
}

describe('wip hash participation (POP 3.1.0, §3.2)', () => {
  it('wip: true on the root participates — finishing (dropping the flag) is a new identity', () => {
    expect(computeNodeHash(A12_DOC)).toBe(H12);
    expect(computeNodeHash(A12_DOC)).not.toBe(H3); // 与不带 wip 的同一棵树不同
    // 回到不带：逐字节回到 3.1.0 之前的身份（A3）
    const { wip: _wip, ...without } = A12_DOC;
    expect(computeNodeHash(without)).toBe(H3);
    // 内联与 pin 可互换（A7）：带 wip 的内联形态同哈希
    expect(computeNodeHash(A12_INLINE_DOC)).toBe(H12);
  });

  it('zero drift: a document that never carries wip hashes exactly as before 3.1.0 (A1 byte-for-byte)', () => {
    expect(computeNodeHash({ type: 'action', name: 'Boil water', content: 'Heat until boiling.' })).toBe(H1);
    expect(computeNodeHash({
      type: 'practice', name: 'Make tea', content: '', op: 'seq',
      children: [{ hash: H1 }, { hash: H2 }],
    })).toBe(H3);
  });
});

describe('wip in the document channel (parseDocument / createFromDoc)', () => {
  it('a root practice with wip: true parses; the flag lands on the built node; nodes without it never grow the key', () => {
    const doc = parseDocument(A12_INLINE_DOC);
    expect(doc.rootHash).toBe(H12);
    expect(doc.root.wip).toBe(true);
    const { wip: _wip, ...finished } = A12_INLINE_DOC;
    const plain = parseDocument(finished);
    expect('wip' in plain.root).toBe(false); // 可选字段从不物化（§1 规则 2）
    expect(plain.rootHash).toBe(H3);
  });

  it('only the literal true is legal: false / "true" / 1 / null are each E_SCHEMA (there is no false)', () => {
    for (const bad of [false, 'true', 1, null]) {
      expectSchemaError(
        () => parseDocument({ ...A12_INLINE_DOC, wip: bad }),
        /wip must be the literal true when present/,
      );
    }
  });

  it('wip on an action (even a root action) is E_SCHEMA — it describes a whole practice', () => {
    expectSchemaError(
      () => parseDocument({ name: 'Boil water', content: 'Heat.', wip: true }),
      /action must not carry wip/,
    );
  });

  it('wip on a non-root practice is E_SCHEMA; the message names the path', () => {
    const err = expectSchemaError(
      () => parseDocument({
        type: 'practice', name: 'Outer', content: '', op: 'seq',
        children: [{
          type: 'practice', name: 'Inner', content: '', op: 'seq', wip: true,
          children: [{ name: 'Leaf', content: 'x' }],
        }],
      }),
      /wip is legal only on the root of a document/,
    );
    expect(err.message).toMatch(/\$\.children\[0\]\.wip/);
  });

  it('store round-trip: a wip root persists to frontmatter and loads back under the same hash with the flag intact', () => {
    const dir = tempDir();
    initWorkspace(dir);
    const back = createFromDoc(loadWorkspace(dir), A12_INLINE_DOC);
    expect(back.root).toBe(H12);
    const ws = loadWorkspace(dir);
    expect(ws.parseIssues).toEqual([]);
    expect(ws.nodes.get(H12)?.wip).toBe(true);
    // 完工：去掉标记推一版 → 新哈希，工作区里两版并存（内容寻址，互不覆盖）
    const { wip: _wip, ...finishedDoc } = A12_INLINE_DOC;
    const finished = createFromDoc(ws, finishedDoc);
    expect(finished.root).toBe(H3);
    expect(ws.nodes.get(H3)?.wip).toBeUndefined();
  });
});

describe('wip round-trip fidelity (§1 rule 5)', () => {
  it('export → re-import keeps wip with hash byte-identical; the same tree without wip exports without the key', () => {
    const dir = tempDir();
    initWorkspace(dir);
    const made = createFromDoc(loadWorkspace(dir), A12_INLINE_DOC);
    const ws = loadWorkspace(dir);
    const doc = exportSubtree(ws.nodes.get(made.root)!, ws.nodes) as Record<string, unknown>;
    expect(doc.wip).toBe(true);
    const dir2 = tempDir();
    initWorkspace(dir2);
    expect(createFromDoc(loadWorkspace(dir2), doc).root).toBe(H12);

    // 不带 wip 的同一棵树：导出无 wip 键（不补写字段），哈希回到 A3
    const { wip: _wip, ...finishedDoc } = A12_INLINE_DOC;
    const dir3 = tempDir();
    initWorkspace(dir3);
    const madeFinished = createFromDoc(loadWorkspace(dir3), finishedDoc);
    const ws3 = loadWorkspace(dir3);
    const exported = exportSubtree(ws3.nodes.get(madeFinished.root)!, ws3.nodes) as Record<string, unknown>;
    expect('wip' in exported).toBe(false);
    const dir4 = tempDir();
    initWorkspace(dir4);
    expect(createFromDoc(loadWorkspace(dir4), exported).root).toBe(H3);
  });
});

describe('wip in the stored channel (parseNodeFromMatter)', () => {
  it('a stored practice file is a document root: wip lands and the hash agrees; a wrong value is E_SCHEMA', () => {
    const node = parseNodeFromMatter(
      { type: 'practice', name: 'Make tea', op: 'seq', wip: true, children: [{ hash: H1 }] }, '');
    expect(node.wip).toBe(true);
    expect(computeNodeHash(node)).toBe(computeNodeHash(practice('Make tea', 'seq', [H1], { wip: true })));
    expectSchemaError(
      () => parseNodeFromMatter({ type: 'practice', name: 'P', op: 'seq', wip: false, children: [{ hash: H1 }] }, ''),
      /wip must be the literal true when present/,
    );
    expectSchemaError(
      () => parseNodeFromMatter({ type: 'practice', name: 'P', op: 'seq', wip: 'yes', children: [{ hash: H1 }] }, ''),
      /wip must be the literal true when present/,
    );
  });

  it('an action node file carrying wip is E_SCHEMA (position, not unknown-field)', () => {
    expectSchemaError(
      () => parseNodeFromMatter({ type: 'action', name: 'Boil water', wip: true }, 'Heat.'),
      /action must not carry wip/,
    );
  });

  it('store round-trip via saveNode: wip survives nodeToMarkdown → loadWorkspace under the same hash', () => {
    const dir = tempDir();
    initWorkspace(dir);
    const childH = saveNode(dir, action('Boil water', { content: 'Heat until boiling.' }));
    const root = practice('Make tea', 'seq', [childH], { wip: true });
    const rootH = saveNode(dir, root);
    expect(rootH).toBe(computeNodeHash(root));
    const ws = loadWorkspace(dir);
    expect(ws.parseIssues).toEqual([]);
    expect(ws.nodes.get(rootH)).toEqual(root);
  });
});

describe('Appendix A12 (pop-spec.md, byte-for-byte)', () => {
  it('A12 wip (3.1.0): A3 as a document root carrying the flag', () => {
    expect(computeNodeHash(A12_DOC)).toBe(H12);
  });
});
