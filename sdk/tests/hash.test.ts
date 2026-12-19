import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { computeContentHash, computeNodeHash, computeStrippedHash, stableStringify } from '../src/hash.js';
import type { ActionNode } from '../src/model.js';

const FAKE = `sha256:${'a'.repeat(64)}`;
const FAKE2 = `sha256:${'b'.repeat(64)}`;

// Appendix A vectors (pop-spec.md, byte-for-byte) */
const A1 = { type: 'action', name: 'Boil water', content: 'Heat until boiling.' } as const;
const H1 = 'sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377';
const A2 = {
  type: 'action', name: 'Pour', description: 'Fill the cup',
  content: 'Pour along the wall to 70% full.',
  license: 'CC-BY-4.0',
  metadata: { 'x-demo': 'teapot' },
  inputs: [{ name: 'hot water', from: H1 }],
  outputs: [{ name: 'cup of tea', spec: '85°C' }],
} as const;
const H2 = 'sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f';
const H3 = 'sha256:95d4872db873283352020393a00381bfda021038ac701a107c33be8cab571d3a';

function action(partial: Partial<ActionNode> = {}): ActionNode {
  return { type: 'action', name: 'X', content: 'b', ...partial };
}

describe('computeNodeHash', () => {
  it('key order does not affect the hash', () => {
    const n1 = action({ attachments: [{ name: 'x', hash: FAKE }] });
    const n2 = action({ attachments: [{ hash: FAKE, name: 'x' } as unknown as { name: string; hash: string }] });
    expect(computeNodeHash(n1)).toBe(computeNodeHash(n2));
  });

  it('children contribute their hash (Merkle): a different child pin changes the parent hash', () => {
    const p1 = { type: 'practice', name: 'P', content: 'b', op: 'seq', children: [{ hash: FAKE }] } as const;
    const p2 = { type: 'practice', name: 'P', content: 'b', op: 'seq', children: [{ hash: FAKE2 }] } as const;
    expect(computeNodeHash(p1)).not.toBe(computeNodeHash(p2));
  });

  it('child order participates (seq is ordered)', () => {
    const p1 = { type: 'practice', name: 'P', content: '', op: 'seq', children: [{ hash: FAKE }, { hash: FAKE2 }] } as const;
    const p2 = { type: 'practice', name: 'P', content: '', op: 'seq', children: [{ hash: FAKE2 }, { hash: FAKE }] } as const;
    expect(computeNodeHash(p1)).not.toBe(computeNodeHash(p2));
  });

  it('a child pin carrying anything beyond hash is rejected loudly (§8)', () => {
    const p = { type: 'practice', name: 'P', content: '', op: 'seq', children: [{ hash: FAKE, name: 'x' }] } as const;
    expect(() => computeNodeHash(p)).toThrowError(/E_HASH_FORMAT|pin/);
  });

  it('keys sort by Unicode code point, not UTF-16 code units (astral-plane keys keep code-point order)', () => {
    // U+FFFF is a BMP character, U+1F600 (😀) is astral: code-point order puts U+FFFF first.
    // JavaScript's default sort (UTF-16 code units, surrogate 0xD83D < 0xFFFF) would reverse them.
    const canonical = stableStringify({ '\u{1F600}': 'a', '\uFFFF': 'b' });
    expect(canonical.indexOf('\uFFFF')).toBeGreaterThan(0);
    expect(canonical.indexOf('\uFFFF')).toBeLessThan(canonical.indexOf('\u{1F600}'));
  });

  it('empty ≡ absent is enforced by the hash itself (total function): empties never fork identity', () => {
    expect(computeNodeHash(action({ description: '' }))).toBe(computeNodeHash(action()));
    expect(computeNodeHash(action({ description: '   ' }))).toBe(computeNodeHash(action()));
    expect(computeNodeHash(action({ license: '' }))).toBe(computeNodeHash(action()));
    expect(computeNodeHash(action({ inputs: [] }))).toBe(computeNodeHash(action()));
    expect(computeNodeHash(action({ outputs: [] }))).toBe(computeNodeHash(action()));
  });

  it('metadata values are arbitrary JSON and participate in the hash (recursive canonical serialization)', () => {
    const m1 = action({ metadata: { 'x-tools': ['Bash', 'Read'] } });
    const m2 = action({ metadata: { 'x-tools': ['Read', 'Bash'] } }); // arrays are ordered — order matters
    expect(computeNodeHash(m1)).not.toBe(computeNodeHash(m2));
    const m3 = action({ metadata: { 'x-flags': { verbose: true, quiet: false } } });
    const m4 = action({ metadata: { 'x-flags': { quiet: false, verbose: true } } }); // key order irrelevant, recursively
    expect(computeNodeHash(m3)).toBe(computeNodeHash(m4));
  });

  it('content participates trimmed', () => {
    expect(computeNodeHash(action({ content: '\n  hello  \n' }))).toBe(computeNodeHash(action({ content: 'hello' })));
    expect(computeNodeHash(action({ content: 'hello' }))).not.toBe(computeNodeHash(action({ content: 'world' })));
  });

  it('hash format is the sha256 prefix + 64 hex digits', () => {
    expect(computeNodeHash(action())).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('inputs/outputs participate in the content hash (identity is content)', () => {
    const base = action();
    const withFlow: ActionNode = { ...base, outputs: [{ name: 'hot water', spec: '85°C' }] };
    expect(computeNodeHash(base)).not.toBe(computeNodeHash(withFlow));
  });

  it("attachment url does not participate in the node hash (§5) — only name/hash/mime/size do", () => {
    const a1 = action({ attachments: [{ name: 'x', hash: FAKE, mime: 'image/png', size: 10, url: 'https://a.example.com/x.png' }] });
    const a2 = action({ attachments: [{ name: 'x', hash: FAKE, mime: 'image/png', size: 10, url: 'https://b.example.com/x.png' }] });
    expect(computeNodeHash(a1)).toBe(computeNodeHash(a2));
  });

  it('attachment hash participates in the node hash (changed bytes → changed identity)', () => {
    const a1 = action({ attachments: [{ name: 'x', hash: FAKE }] });
    const a2 = action({ attachments: [{ name: 'x', hash: FAKE2 }] });
    expect(computeNodeHash(a1)).not.toBe(computeNodeHash(a2));
  });
});

describe('Appendix A vectors (pop-spec.md, byte-for-byte)', () => {
  it('A1 minimal action', () => {
    expect(computeNodeHash(A1)).toBe(H1);
  });

  it('A2 full-field action (description + license + metadata + inputs + outputs; from = A1 hash)', () => {
    expect(computeNodeHash(A2)).toBe(H2);
  });

  it('A3 practice pinning A1/A2 (children contribute their hashes)', () => {
    expect(computeNodeHash({
      type: 'practice', name: 'Make tea', content: '', op: 'seq',
      children: [{ hash: H1 }, { hash: H2 }],
    })).toBe(H3);
  });

  it('A4 equivalence: whitespace around A1 content leaves the hash unchanged (trim rule)', () => {
    expect(computeNodeHash({ ...A1, content: '  Heat until boiling.  ' })).toBe(H1);
  });

  it('A5 blob vector: photo-bytes (UTF-8, 11 bytes)', () => {
    // sha256 of the literal bytes — protocol-independent, unchanged across versions
    expect(`sha256:${createHash('sha256').update('photo-bytes').digest('hex')}`)
      .toBe('sha256:dac6f451810bc38390a3b6e278d686b332a77cf21b2ea95145ad73722b77035d');
  });

  it('A6 stableStringify', () => {
    expect(stableStringify({ b: 1, a: undefined, c: [2, { d: null }] })).toBe('{"b":1,"c":[2,{"d":null}]}');
  });

  it('A7 pin ↔ inline interchangeability: A3 written with A1/A2 inlined hashes identically', () => {
    expect(computeNodeHash({
      type: 'practice', name: 'Make tea', content: '', op: 'seq',
      children: [A1, A2],
    })).toBe(H3);
  });

  it('A8 Merkle: editing a descendant content changes the root hash (the root covers the whole tree)', () => {
    const h8 = computeNodeHash({
      type: 'practice', name: 'Make tea', content: '', op: 'seq',
      children: [A1, { ...A2, content: 'Pour along the wall to 80% full.' }],
    });
    expect(h8).not.toBe(H3);
    expect(h8).toBe('sha256:1974200356cf6d553ff2fce2305460c3c20d6f6e46155180070eb0fc5e62488f');
  });

  it('A9 notice (2.2.0): the field participates; whitespace-only hashes as A1', () => {
    const h9 = computeNodeHash({ ...A1, notice: 'Do not overfill the kettle.' });
    expect(h9).toBe('sha256:25d75b54fd0f28bcacb61644c325cb12c4c2df665e389d89d0410b9949455a41');
    expect(computeNodeHash({ ...A1, notice: '  ' })).toBe(H1);
  });
});

describe('computeContentHash (POP 3.0.0 §9.1 update-discovery exclusion key)', () => {
  // 接线只差 from 的两版：改写别的步骤时下游只跟着换接线——同一个步骤，不算更新
  const wired = action({ name: 'Pour', content: 'Pour along the wall.', inputs: [{ name: 'hot water', from: FAKE }] });

  it('two nodes differing only in inputs[].from share the content hash (rewiring is not a rewrite)', () => {
    const rewired = { ...wired, inputs: [{ name: 'hot water', from: FAKE2 }] };
    expect(computeNodeHash(wired)).not.toBe(computeNodeHash(rewired)); // 节点哈希不同（接线参与身份）
    expect(computeContentHash(wired)).toBe(computeContentHash(rewired)); // 步骤本体相同
    expect(computeContentHash(wired)).not.toBe(computeNodeHash(wired));
  });

  it('a real content difference still shows: changed content or flows change the content hash', () => {
    expect(computeContentHash(wired)).not.toBe(computeContentHash({ ...wired, content: 'Pour twice along the wall.' }));
    expect(computeContentHash(wired)).not.toBe(computeContentHash({ ...wired, outputs: [{ name: 'cup of tea' }] }));
    expect(computeContentHash(wired)).not.toBe(computeContentHash({ ...wired, inputs: [{ name: 'cold water', from: FAKE }] })); // 接线换了个流名是内容变化
  });

  it('origin does not participate either: differing only in the provenance declaration is the same step', () => {
    expect(computeContentHash(wired)).toBe(computeContentHash({ ...wired, origin: [FAKE] }));
    expect(computeContentHash({ ...wired, origin: [FAKE] })).not.toBe(computeNodeHash({ ...wired, origin: [FAKE] }));
  });

  it('an origin-free node with no wiring hashes exactly like its stripped hash', () => {
    const fromless = action({ name: 'Pour', content: 'Pour along the wall.', inputs: [{ name: 'hot water' }] }); // 接线无 from
    expect(computeContentHash(fromless)).toBe(computeStrippedHash(fromless));
    const bare = action(); // 无 origin 无 inputs
    expect(computeContentHash(bare)).toBe(computeStrippedHash(bare));
    expect(computeContentHash(bare)).toBe(computeNodeHash(bare));
  });

  it('a practice node: the content hash is its stripped hash (nothing to unwire)', () => {
    const child = computeNodeHash(action());
    const derived = { type: 'practice', name: 'Make tea', content: 'b', op: 'seq', children: [{ hash: child }], origin: [FAKE] } as const;
    expect(computeContentHash(derived)).toBe(computeStrippedHash(derived));
    expect(computeContentHash(derived)).not.toBe(computeNodeHash(derived));
    const bare = { type: 'practice', name: 'Make tea', content: 'b', op: 'seq', children: [{ hash: child }] } as const;
    expect(computeContentHash(bare)).toBe(computeStrippedHash(bare));
  });

  it('pure: the input node is not mutated', () => {
    const node: ActionNode = { ...wired, origin: [FAKE], inputs: [{ name: 'hot water', from: FAKE }] };
    const before = JSON.stringify(node);
    computeContentHash(node);
    expect(JSON.stringify(node)).toBe(before);
  });
});
