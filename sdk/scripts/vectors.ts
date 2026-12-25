/** Regenerate Appendix A vectors (run: npx tsx scripts/vectors.ts) */
import { computeNodeHash, computeStrippedHash, stableStringify } from '../src/hash.js';
import { canonicalOrigin } from '../src/model.js';
import { createHash } from 'node:crypto';

const A1 = { type: 'action', name: 'Boil water', content: 'Heat until boiling.' } as const;
const H1 = computeNodeHash(A1);

const A2 = {
  type: 'action', name: 'Pour', description: 'Fill the cup',
  content: 'Pour along the wall to 70% full.',
  license: 'CC-BY-4.0',
  metadata: { 'x-demo': 'teapot' },
  inputs: [{ name: 'hot water', from: H1 }],
  outputs: [{ name: 'cup of tea', spec: '85°C' }],
} as const;
const H2 = computeNodeHash(A2);

const A3 = {
  type: 'practice', name: 'Make tea', content: '', op: 'seq',
  children: [{ hash: H1 }, { hash: H2 }],
} as const;
const H3 = computeNodeHash(A3);

const A7 = {
  type: 'practice', name: 'Make tea', content: '', op: 'seq',
  children: [A1, A2],
} as const;
const H7 = computeNodeHash(A7);

const A8 = {
  type: 'practice', name: 'Make tea', content: '', op: 'seq',
  children: [A1, { ...A2, content: 'Pour along the wall to 80% full.' }],
} as const;
const H8 = computeNodeHash(A8);

const A4a = computeNodeHash({ ...A1, content: '  Heat until boiling.  ' });

const A9 = { ...A1, notice: 'Do not overfill the kettle.' } as const;
const H9 = computeNodeHash(A9);
const A9blank = computeNodeHash({ ...A1, notice: '  ' });

// POP 3.0.0: A10 — A2's Pour derived by modification, origin = the parent hash (A2).
// The vector also asserts the stripped hash: the same node without origin.
const A10 = { ...A2, content: 'Pour twice along the wall.', origin: [H2] } as const;
const H10 = computeNodeHash(A10);
const H10stripped = computeStrippedHash(A10);

// POP 3.0.0: A11 — origin is a set: order does not affect the hash; empty ≡ absent (≡ A1)
const A11 = { ...A1, origin: [H2, H1] } as const;
const H11 = computeNodeHash(A11);
const H11swapped = computeNodeHash({ ...A1, origin: [H1, H2] });
const H11empty = computeNodeHash({ ...A1, origin: [] });

// POP 3.1.0: A12 — wip on the document root: participates in the hash; the same
// tree without the flag hashes exactly as A3 (absent ≡ finished)
const A12 = { ...A3, wip: true } as const;
const H12 = computeNodeHash(A12);

console.log('A1 (minimal action)      =', H1);
console.log('A2 (full action, from=H1)=', H2);
console.log('A3 (practice, pins)      =', H3);
console.log('A7 (inline ≡ A3?)        =', H7, H7 === H3 ? '✓ equal' : '✗ MISMATCH');
console.log('A8 (descendant edited)   =', H8, H8 !== H3 ? '✓ differs (Merkle)' : '✗ MISMATCH');
console.log('A9 (notice)              =', H9, H9 !== H1 ? '✓ differs from A1' : '✗ MISMATCH');
console.log('A9 blank notice ≡ A1?    =', A9blank, A9blank === H1 ? '✓ equal' : '✗ MISMATCH');
console.log('A4 (trim ≡ A1?)          =', A4a, A4a === H1 ? '✓ equal' : '✗ MISMATCH');
console.log('A5 (blob photo-bytes)    =', `sha256:${createHash('sha256').update('photo-bytes').digest('hex')}`);
console.log('A6 (stableStringify)     =', stableStringify({ b: 1, a: undefined, c: [2, { d: null }] }));
console.log('A10 (origin, 3.0.0)      =', H10);
console.log('A10 stripped hash        =', H10stripped, H10stripped === H10 ? '✗ stripped must differ' : '✓ differs from A10');
console.log('A10 stripped = bare node?=',
  H10stripped === computeNodeHash({ ...A2, content: 'Pour twice along the wall.' }) ? '✓ yes' : '✗ MISMATCH');
console.log('A11 (origin is a set)    =', H11);
console.log('A11 [A2,A1] ≡ [A1,A2]?   =', H11swapped, H11 === H11swapped ? '✓ equal' : '✗ MISMATCH');
console.log('A11 canonical order      =', JSON.stringify(canonicalOrigin([H2, H1, H1])));
console.log('A11 empty origin ≡ A1?   =', H11empty, H11empty === H1 ? '✓ equal' : '✗ MISMATCH');
console.log('A12 (wip, 3.1.0)         =', H12);
console.log('A12 vs A3                =', H12 !== H3 ? '✓ differs (wip participates)' : '✗ MISMATCH');
