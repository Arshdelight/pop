import { describe, expect, it } from 'vitest';
import { parseDocument } from '../src/doc.js';
import { createFromDoc } from '../src/store.js';
import { PracticeError } from '../src/errors.js';
import { exportSubtree } from '../src/export.js';
import { computeNodeHash, computeStrippedHash } from '../src/hash.js';
import { parseNodeFromMatter, type ActionNode, type PNode, type PracticeNode } from '../src/model.js';
import { qualityWarnings } from '../src/quality.js';
import { initWorkspace, loadWorkspace, saveNode } from '../src/store.js';
import { tempDir } from './helpers.js';

/**
 * POP 3.0.0 的 `origin`（改写型来路）：格式校验（E_HASH_FORMAT）、从不验存在、
 * 空数组 ≡ 缺省、集合语义（去重＋码点排序做在解析产物层——存储/展示/哈希三层一致）、
 * stripped hash（去掉 origin 重算的哈希）与两个 W_ 提示码。
 */

const A1_HASH = 'sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377';
const A2_HASH = 'sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f';

function action(name: string, extra: Partial<ActionNode> = {}): ActionNode {
  return { type: 'action', name, content: '', ...extra };
}

function practice(name: string, op: PracticeNode['op'], children: string[], extra: Partial<PracticeNode> = {}): PracticeNode {
  return { type: 'practice', name, content: '', op, children: children.map(h => ({ hash: h })), ...extra };
}

function put(nodes: Map<string, PNode>, n: PNode): string {
  const h = computeNodeHash(n);
  nodes.set(h, n);
  return h;
}

describe('origin validation (POP 3.0.0)', () => {
  it('document form: a well-formed origin lands on the built node — no existence check (it may dangle, §1 rule 5)', () => {
    const doc = parseDocument({ name: 'Pour', content: 'Pour twice.', origin: [A1_HASH] });
    expect(doc.root.origin).toEqual([A1_HASH]);
    // 出处是声明不是依赖：指向不存在/他 hub 的哈希一样合法——没有 E_DANGLING
    const ghost = `sha256:${'9'.repeat(64)}`;
    expect(parseDocument({ name: 'N', content: 'c', origin: [ghost] }).root.origin).toEqual([ghost]);
  });

  it('format-checked only: malformed elements are E_HASH_FORMAT (of any JSON type), a non-array is E_SCHEMA', () => {
    for (const bad of ['not-a-hash', A1_HASH.toUpperCase(), `sha256:${'g'.repeat(64)}`, 42, null]) {
      let err: unknown;
      try {
        parseDocument({ name: 'N', content: 'c', origin: [bad] });
      } catch (e) {
        err = e;
      }
      expect(err, `origin=[${JSON.stringify(bad)}]`).toBeInstanceOf(PracticeError);
      expect((err as PracticeError).code).toBe('E_HASH_FORMAT');
      expect((err as PracticeError).message).toMatch(/sha256:<64 lowercase hex>/);
    }
    let err: unknown;
    try {
      parseDocument({ name: 'N', content: 'c', origin: A1_HASH });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PracticeError);
    expect((err as PracticeError).code).toBe('E_SCHEMA');
  });

  it('document form names the path: $.children[0].origin[i] in the message', () => {
    try {
      parseDocument({ name: 'N', content: 'c', children: [{ name: 'M', content: 'c2', origin: ['nope'] }] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(PracticeError);
      expect((e as PracticeError).message).toMatch(/\$\.children\[0\]\.origin\[0\]/);
    }
  });

  it('stored form: parseNodeFromMatter validates the same way; both node types carry it', () => {
    expect(parseNodeFromMatter({ type: 'action', name: 'N', origin: [A1_HASH] }, 'c').origin).toEqual([A1_HASH]);
    expect(parseNodeFromMatter({ type: 'practice', name: 'P', op: 'seq', children: [{ hash: A1_HASH }], origin: [A2_HASH] }, '').origin).toEqual([A2_HASH]);
    expect(() => parseNodeFromMatter({ type: 'action', name: 'N', origin: ['bad'] }, 'c')).toThrowError(/sha256:<64 lowercase hex>/);
    expect(() => parseNodeFromMatter({ type: 'action', name: 'N', origin: 'nope' }, 'c')).toThrowError(/must be an array/);
  });

  it('empty ≡ absent: an empty array is dropped — no key, and the hash is exactly the origin-free node', () => {
    const doc = parseDocument({ type: 'action', name: 'Boil water', content: 'Heat until boiling.', origin: [] });
    expect('origin' in doc.root).toBe(false);
    expect(doc.rootHash).toBe(A1_HASH);
    const stored = parseNodeFromMatter({ type: 'action', name: 'Boil water', origin: [] }, 'Heat until boiling.');
    expect('origin' in stored).toBe(false);
  });

  it('set semantics: duplicates dropped, elements sorted by code point — same set in any order is the same node', () => {
    const unordered = [A1_HASH, A2_HASH, A1_HASH];
    const canonical = [A2_HASH, A1_HASH]; // 码点序：'7' (0x37) < 'f' (0x66)，A2 在前
    const doc = parseDocument({ name: 'N', content: 'c', origin: unordered });
    expect(doc.root.origin).toEqual(canonical); // 规范形：去重＋码点排序，[A,A,B] 解析为 [A,B]
    expect(computeNodeHash({ type: 'action', name: 'N', content: 'c', origin: unordered }))
      .toBe(computeNodeHash({ type: 'action', name: 'N', content: 'c', origin: canonical }));
  });

  it('store round-trip: a node with origin survives nodeToMarkdown → loadWorkspace under the same hash', () => {
    const dir = tempDir();
    initWorkspace(dir);
    const child = action('Boil water', { content: 'Heat until boiling.', origin: [A2_HASH] });
    const childH = saveNode(dir, child);
    const root = practice('Make tea', 'seq', [childH], { origin: [A1_HASH] });
    const rootH = saveNode(dir, root);
    expect(childH).toBe(computeNodeHash(child));
    const ws = loadWorkspace(dir);
    expect(ws.parseIssues).toEqual([]);
    expect(ws.nodes.get(childH)).toEqual(child);
    expect(ws.nodes.get(rootH)).toEqual(root);
  });

  it('round-trip fidelity (§1 rule 5): export → re-import keeps every field with hash byte-identical', () => {
    const nodes = new Map<string, PNode>();
    const childH = put(nodes, action('Boil water', { content: 'Heat.', origin: [A2_HASH] }));
    const rootH = put(nodes, practice('Make tea', 'seq', [childH], { origin: [A1_HASH] }));
    const doc = exportSubtree(nodes.get(rootH)!, nodes);
    expect((doc.children as Record<string, unknown>[])[0].origin).toEqual([A2_HASH]);
    expect(doc.origin).toEqual([A1_HASH]);
    const dir = tempDir();
    initWorkspace(dir);
    const back = createFromDoc(loadWorkspace(dir), doc);
    expect(back.root).toBe(rootH);
  });
});

describe('computeStrippedHash (POP 3.0.0, §3.2)', () => {
  it('an origin-free node strips to itself; an origin-carrying node strips to its bare-content hash', () => {
    const bare = action('Pour', { content: 'Pour twice.' });
    const derived = { ...bare, origin: [A2_HASH] };
    expect(computeStrippedHash(bare)).toBe(computeNodeHash(bare)); // 无 origin：返回自身哈希
    expect(computeStrippedHash(derived)).toBe(computeNodeHash(bare)); // 去掉 origin 按同一 payload 规则重算
    expect(computeStrippedHash(derived)).not.toBe(computeNodeHash(derived));
    expect(computeStrippedHash({ ...bare, origin: [] })).toBe(computeNodeHash(bare)); // 空 origin ≡ 无
  });

  it('works on practices too (same payload rule for both node types)', () => {
    const childH = computeNodeHash(action('Boil water', { content: 'Heat.' }));
    const bare = practice('Make tea', 'seq', [childH]);
    const derived = { ...bare, origin: [A1_HASH] };
    expect(computeStrippedHash(derived)).toBe(computeNodeHash(bare));
  });

  it('Appendix A10 (3.0.0): A2 derived by modification, origin = A2 — hash and stripped hash, byte-for-byte', () => {
    const A10 = {
      type: 'action', name: 'Pour', description: 'Fill the cup',
      content: 'Pour twice along the wall.',
      license: 'CC-BY-4.0',
      metadata: { 'x-demo': 'teapot' },
      origin: [A2_HASH],
      inputs: [{ name: 'hot water', from: A1_HASH }],
      outputs: [{ name: 'cup of tea', spec: '85°C' }],
    } as const;
    expect(computeNodeHash(A10)).toBe('sha256:6158b8ba75b0168f437b1e8d6dd53df39359655717b7cf788864057d8c156792');
    expect(computeStrippedHash(A10)).toBe('sha256:98aa91257e5c06626d58f7ae6b5d50dfa3ab3319e92ae516cc1f833b490b0f93');
  });

  it('Appendix A11 (3.0.0): origin is a set — [A2,A1] ≡ [A1,A2]; empty ≡ absent hashes exactly as A1', () => {
    const A11 = { type: 'action', name: 'Boil water', content: 'Heat until boiling.', origin: [A2_HASH, A1_HASH] } as const;
    expect(computeNodeHash(A11)).toBe('sha256:f9444c3fa59df8e945a3e64f2843475d3a492e218dab12412c79c5604390877f');
    expect(computeNodeHash({ ...A11, origin: [A1_HASH, A2_HASH] })).toBe(computeNodeHash(A11));
    expect(computeNodeHash({ ...A11, origin: [] })).toBe(A1_HASH);
  });

  it('zero drift: a document that never carries origin hashes as before 3.0.0 (A1 byte-for-byte)', () => {
    expect(computeNodeHash({ type: 'action', name: 'Boil water', content: 'Heat until boiling.' })).toBe(A1_HASH);
  });
});

describe('W_ORIGIN_REDUNDANT / W_METADATA_VOLATILE (POP 3.0.0, non-blocking)', () => {
  it('W_ORIGIN_REDUNDANT: the stripped hash matches an origin element — a verbatim copy should be the parent', () => {
    const nodes = new Map<string, PNode>();
    const parentH = put(nodes, action('Pour', { content: 'Pour along the wall.' }));
    const copyH = put(nodes, action('Pour', { content: 'Pour along the wall.', origin: [parentH] })); // 内容未改
    expect(qualityWarnings([copyH], nodes).filter(w => w.code === 'W_ORIGIN_REDUNDANT')).toHaveLength(1);
    // 改写过的内容不报（stripped 与父亲不同）；不带 origin 的节点不报
    const changedH = put(nodes, action('Pour', { content: 'Pour twice along the wall.', origin: [parentH] }));
    expect(qualityWarnings([changedH], nodes).filter(w => w.code === 'W_ORIGIN_REDUNDANT')).toHaveLength(0);
    expect(qualityWarnings([parentH], nodes).filter(w => w.code === 'W_ORIGIN_REDUNDANT')).toHaveLength(0);
  });

  it('W_METADATA_VOLATILE: timestamp-like / counter-like / local-path values — obvious cases only', () => {
    const cases: Array<{ metadata: Record<string, unknown>; hits: boolean }> = [
      { metadata: { 'x-built': '2026-12-18' }, hits: true },
      { metadata: { 'x-built': '2026-12-18T10:30:00Z' }, hits: true },
      { metadata: { 'x-epoch': 1734500000 }, hits: true },
      { metadata: { 'x-millis': 1734500000000 }, hits: true },
      { metadata: { 'x-count': 5 }, hits: true },
      { metadata: { 'x-views': 12 }, hits: true },
      { metadata: { 'x-src': '/home/user/notes.md' }, hits: true },
      { metadata: { 'x-src': 'D:\\work\\notes.md' }, hits: true },
      { metadata: { 'x-version': 2 }, hits: false }, // 裸整数可能是版本号——键名不说是计数就不报
      { metadata: { 'x-spec': '85°C water' }, hits: false },
      { metadata: { 'x-note': 'kettle, not microwave' }, hits: false },
    ];
    for (const { metadata, hits } of cases) {
      const nodes = new Map<string, PNode>();
      const h = put(nodes, action('N', { content: 'something long enough', metadata }));
      const w = qualityWarnings([h], nodes).find(x => x.code === 'W_METADATA_VOLATILE');
      expect(w !== undefined, `metadata=${JSON.stringify(metadata)}`).toBe(hits);
      if (w !== undefined) expect(w.message).toMatch(/part of identity/);
    }
  });

  it('both codes are advisory: a warned document still parses and hashes like any other (W_ never blocks)', () => {
    const bare = action('Pour', { content: 'Pour along the wall.' });
    const copy = action('Pour', { content: 'Pour along the wall.', origin: [computeNodeHash(bare)], metadata: { 'x-at': '2026-12-18' } });
    expect(computeNodeHash(copy)).toMatch(/^sha256:[0-9a-f]{64}$/); // W_ 永不参与哈希、永不拦门
    expect(qualityWarnings([computeNodeHash(copy)], new Map([[computeNodeHash(copy), copy]]))).not.toHaveLength(0);
  });
});
