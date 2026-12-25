import { PracticeError } from './errors.js';

export type Op = 'seq' | 'par' | 'choice' | 'loop' | 'set';
export const OPS: readonly Op[] = ['seq', 'par', 'choice', 'loop', 'set'];

/**
 * Attachment: content-addressed blob pointer (action leaves only).
 * Bytes live in blobs/<first 2 hex>/<hex> outside the node file — the tree
 * stays lightweight; attachment identity is carried by the hash:
 * changed bytes → changed hash → changed pointer → changed node identity.
 */
export interface Attachment {
  name: string;
  /** sha256 of the attachment bytes (sha256:<64 hex>), same format as a node hash */
  hash: string;
  /** Display hint (e.g. image/png); not enforced by the protocol */
  mime?: string;
  /** Byte count, for display and pre-checks */
  size?: number;
  /** Optional external fetch path (http/https): bytes are hosted outside the blob channel; does NOT participate in the node hash — verification is by `hash` (fetch → recompute sha256 → compare) */
  url?: string;
}

/** Flow entry: input = consumed (from names the producing node by hash), output = produced */
export interface FlowItem {
  name: string;
  /** Spec, human-readable, never used in matching */
  spec?: string;
  /** Inputs only: the producing node's hash; absent means it is prepared externally */
  from?: string;
}

/** ChildRef (§2.3): a pinned reference to an already-stored POP — the hash is the whole address */
export interface ChildRef {
  hash: string;
}

export interface CountLoop {
  mode: 'count';
  count: number;
}

/** The until predicate is natural language, never evaluated — the protocol is a document format; judgment rests with humans/agents (same level as flow specs) */
export interface UntilLoop {
  mode: 'until';
  until: string;
}

export type LoopConfig = CountLoop | UntilLoop;

export interface ActionNode {
  type: 'action';
  /** Human-readable label — also the only name a node has; renaming changes identity (name is content) */
  name: string;
  description?: string;
  /** 注意事项与踩坑（可选，POP 2.2.0）：该节点上容易出问题的地方与规避做法。与 content 同为散文，
   *  但角色独立——读者与渲染方可以单独把它提出来；空串 ≡ 缺省（不参与哈希） */
  notice?: string;
  content: string;
  /** Reuse terms: license name or a bundled license file reference */
  license?: string;
  /** Extension bag: vendor-specific properties the spec does not define (keys should be x-<vendor>-<name>) */
  metadata?: Record<string, unknown>;
  /** 改写型来路（POP 3.0.0）：本内容改写自哪些节点（sha256 全哈希）。作者声明的谱系，参与哈希；
   *  只验格式（E_HASH_FORMAT）从不验存在（§1 规则 5）；≥1 个元素、空数组 ≡ 缺省；集合语义
   *  （§3.2 去重＋码点排序）。原样副本不写它——原样副本就是原节点（同哈希） */
  origin?: string[];
  attachments?: Attachment[];
  inputs?: FlowItem[];
  outputs?: FlowItem[];
}

export interface PracticeNode {
  type: 'practice';
  name: string;
  description?: string;
  /** 注意事项与踩坑（可选，POP 2.2.0）：作用于整棵子树的提醒，语义同 action */
  notice?: string;
  content: string;
  license?: string;
  metadata?: Record<string, unknown>;
  /** 改写型来路（POP 3.0.0）：语义同 action（§2.1）——只有 practice 自身字段（组合方式、自身散文）
   *  改写自别的节点才写；只因子孙变化不写（谱系落在变了的那个子孙上，§2.3 约束） */
  origin?: string[];
  op: Op;
  /** Containment pins: each child addressed by its own node hash (the pin is the address — content addressing) */
  children: ChildRef[];
  loop?: LoopConfig;
  /** 未完成（可选，POP 3.1.0）：作者自己声明这篇实践还没写完。只允许字面量 `true`——没有 `false`，
   *  缺省即完成；参与哈希（写完即新版本）。只在文档根节点合法（§2.3）——存储形态里每个节点
   *  文件都是根，practice 可带；action 上是 E_SCHEMA */
  wip?: true;
}

export type PNode = ActionNode | PracticeNode;

/**
 * Lexicographic comparison over Unicode code POINTS (spec §3.1). JavaScript's
 * default sort compares UTF-16 code units, which orders astral-plane characters
 * (emoji, rare scripts) differently — a silent identity fork between a JS
 * implementation and one comparing UTF-8 bytes (byte order ≡ code point order).
 */
export function compareByCodePoint(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const aRes = ai.next();
    const bRes = bi.next();
    if (aRes.done && bRes.done) return 0;
    if (aRes.done) return -1;
    if (bRes.done) return 1;
    const d = aRes.value.codePointAt(0)! - bRes.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}

/**
 * `origin` 的集合语义（§3.2，POP 3.0.0）：去重＋码点排序——同一组父亲换序是同一个节点，
 * 同一父亲写两遍不改变来路。解析产物（parseNodeFromMatter／parseDocument/createFromDoc）
 * 落成规范形，存储、展示、哈希三层一致；哈希层同样先规范化（幂等——哈希是全函数，
 * 未规范化的输入与它的规范形同哈希）。
 */
export function canonicalOrigin(origin: readonly string[]): string[] {
  return [...new Set(origin)].sort(compareByCodePoint);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Frontmatter top-level field → file line number (1-based). fmText is the raw
 * YAML text without the --- fences; its line i (0-based) maps to file line
 * i+2 (line 1 is the fence). No line number when the field is not found — never guess.
 */
function lineOf(fmText: string | undefined, field: string): number | undefined {
  if (fmText === undefined) return undefined;
  const idx = fmText.split('\n').findIndex(l => l.startsWith(`${field}:`));
  return idx === -1 ? undefined : idx + 2;
}

function schemaErr(message: string, fmText: string | undefined, field: string): PracticeError {
  const line = lineOf(fmText, field);
  return new PracticeError('E_SCHEMA', message, line === undefined ? undefined : { line });
}

/** E_OP/E_LOOP carry line info like schema errors but their own codes (§6) */
function codedErr(code: string, message: string, fmText: string | undefined, field: string): PracticeError {
  const line = lineOf(fmText, field);
  return new PracticeError(code, message, line === undefined ? undefined : { line });
}

function requireString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new PracticeError('E_SCHEMA', `${field} must be a non-empty string`);
  }
  return v;
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/**
 * A field that is present but has the wrong JSON type is an error, never a
 * silent drop (§8: dropped fields fork hashes; a wrong-typed value the author
 * wrote must not quietly vanish from the hashed document). Empty/whitespace-only
 * string stays ≡ absent (§1 rule 2). No coercion: converting numbers to strings
 * would bake a cross-language-unstable transformation into identity.
 */
export function presentString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new PracticeError('E_SCHEMA', `${field} must be a string when present (got ${Array.isArray(v) ? 'array' : typeof v})`);
  }
  return v.trim() === '' ? undefined : v;
}

/** §3.2 "sha256:" + 64 hex — the address prefix and its full-form grammar */
export const HASH_PREFIX = "sha256:";
export const HASH_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Resource guards (spec §6: implementation policy, like blob size §5). Recursion
 * is how every layer walks trees and JSON values, so unbounded nesting would
 * surface as a stack RangeError instead of a typed error — beyond these limits
 * the document is refused with E_SCHEMA, never silently truncated.
 */
export const MAX_NODE_DEPTH = 100;
export const MAX_JSON_DEPTH = 100;

export function isHashFormat(v: unknown): v is string {
  return typeof v === 'string' && HASH_RE.test(v);
}

/**
 * JSON citizenship (§2.1: metadata values are JSON). Returns a description of
 * the first violation, or undefined. YAML natives — unquoted dates parsed into
 * Date objects, .nan/.inf into NaN/Infinity — are NOT JSON and must be rejected
 * here: the canonical serializer would silently collapse them (a Date hashes
 * as {}, NaN as null), breaking "same hash ⇒ same content".
 */
export function jsonValueViolation(v: unknown, where: string, depth = 0): string | undefined {
  if (depth > MAX_JSON_DEPTH) {
    return `${where}: nesting exceeds ${MAX_JSON_DEPTH} levels — too deeply nested to hash (refused, spec §6)`;
  }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? undefined : `${where}: non-finite number (.nan/.inf are not JSON — quote them as strings)`;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const r = jsonValueViolation(v[i], `${where}[${i}]`, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  if (typeof v === 'object') {
    // Only plain objects are JSON — a Date (unquoted YAML date) has no enumerable
    // properties and would otherwise pass as "empty object", collapsing in the hash
    const ctor = (v as object).constructor;
    if (ctor !== undefined && ctor !== Object) {
      return `${where}: a ${ctor.name} is not a JSON value — quote date-like strings`;
    }
    for (const [k, val] of Object.entries(v)) {
      const r = jsonValueViolation(val, `${where}.${k}`, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  return `${where}: ${typeof v} is not a JSON value (quote date-like strings)`;
}

export function parseAttachmentItem(item: unknown, prefix = 'attachments'): Attachment {
  if (!isRecord(item)) throw new PracticeError('E_SCHEMA', `${prefix} items must be objects`);
  rejectUnknownKeys(item, ['name', 'hash', 'mime', 'size', 'url'], prefix);
  const name = requireString(item.name, `${prefix}.name`);
  if (!isHashFormat(item.hash)) {
    throw new PracticeError('E_SCHEMA', `${prefix}["${name}"].hash must be sha256:<64 hex>`);
  }
  if (item.size !== undefined && (typeof item.size !== 'number' || !Number.isInteger(item.size) || item.size < 0)) {
    throw new PracticeError('E_SCHEMA', `${prefix}["${name}"].size must be a non-negative integer (bytes)`);
  }
  const a: Attachment = { name, hash: item.hash };
  const mime = presentString(item.mime, `${prefix}["${name}"].mime`);
  if (mime !== undefined) a.mime = mime;
  if (item.size !== undefined) a.size = item.size;
  if (item.url !== undefined) {
    // No trimming: urls are preserved verbatim (§5.1) — edge whitespace fails validation instead of being rewritten
    if (typeof item.url !== 'string' || !/^https?:\/\/\S+$/i.test(item.url)) {
      throw new PracticeError('E_SCHEMA', `${prefix}["${name}"].url must be an http(s) URL`);
    }
    a.url = item.url;
  }
  return a;
}

/** §8: an implementation must reject fields it does not recognize — silently dropping them forks hashes */
export function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      // POP 2.0 把 revisions/refines 移出文档（历史归仓库层，spec §9.1）；旧格式文档走到这里
      // 时给出指向迁移工具的专属提示，而不是泛泛的 §8 说教。
      const legacy = k === 'revisions' || k === 'refines';
      throw new PracticeError('E_SCHEMA', `${what}: unknown field "${k}" (allowed: ${allowed.join(', ')})`, {
        hint: legacy
          ? `"${k}" was removed in POP 2.0 — history lives in the repository layer (spec §9.1); strip it with \`practi fix\``
          : 'spec §8: unrecognized fields must be rejected, not dropped — dropped fields fork hashes',
      });
    }
  }
}

function parseAttachments(v: unknown, fmText?: string): Attachment[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw schemaErr('attachments must be an array', fmText, 'attachments');
  return v.map((item, i) => parseAttachmentItem(item, `attachments[${i}]`));
}

/**
 * Inline media references (spec §5.1): ![caption](attachment-name) inside content.
 * Names resolve against this node's attachment list (node-local, unique per node);
 * bytes always travel via the blob channel. Fenced code blocks are not prose —
 * their contents are never scanned; inline code spans (`…`) are code the same way
 * (documentation showing the media syntax itself must not be treated as a reference).
 * An empty target `![]()` matches nothing and is reported (E_MEDIA_REF at the
 * caller) rather than silently skipped.
 */
export function extractMediaRefs(content: string): string[] {
  return [...content
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '')
    .matchAll(/!\[[^\]]*\]\(([^)]*)\)/g)].map(m => m[1]);
}

/** Stored-form children: every entry is a {hash} pin (inline children exist only in documents, §1) */
function parseChildren(v: unknown, fmText?: string): ChildRef[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw schemaErr('children must be a non-empty array of { hash } pins', fmText, 'children');
  }
  return v.map((item, i) => {
    if (!isRecord(item)) throw new PracticeError('E_SCHEMA', `children[${i}] must be { hash } objects`);
    rejectUnknownKeys(item, ['hash'], `children[${i}]`);
    if (!isHashFormat(item.hash)) {
      throw new PracticeError('E_HASH_FORMAT', `children[${i}].hash must be sha256:<64 hex>`);
    }
    return { hash: item.hash };
  });
}

export function parseFlowItem(item: unknown, kind: 'inputs' | 'outputs', i: number): FlowItem {
  if (!isRecord(item)) throw new PracticeError('E_SCHEMA', `${kind}[${i}] must be objects`);
  rejectUnknownKeys(item, ['name', 'spec', 'from'], `${kind}[${i}]`);
  const name = requireString(item.name, `${kind}[${i}].name`);
  const spec = presentString(item.spec, `${kind}[${i}].spec`);
  const from = presentString(item.from, `${kind}[${i}].from`);
  if (kind === 'outputs' && from !== undefined) {
    throw new PracticeError('E_SCHEMA', `outputs[${i}] must not carry from (only inputs declare a source)`);
  }
  if (from !== undefined && !isHashFormat(from)) {
    throw new PracticeError('E_HASH_FORMAT', `${kind}[${i}].from must be a node hash (sha256:<64 hex>) — "@name" labels are document-form authoring sugar, resolved before storage`);
  }
  const f: FlowItem = { name };
  if (spec !== undefined) f.spec = spec;
  if (from !== undefined) f.from = from;
  return f;
}

function parseFlowList(v: unknown, kind: 'inputs' | 'outputs', fmText?: string): FlowItem[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw schemaErr(`${kind} must be an array`, fmText, kind);
  return v.map((item, i) => parseFlowItem(item, kind, i));
}

function parseLoop(v: unknown, fmText?: string): LoopConfig | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) throw codedErr('E_LOOP', 'loop must be { mode: count, count } or { mode: until, until }', fmText, 'loop');
  if (v.mode === 'until') {
    rejectUnknownKeys(v, ['mode', 'until'], 'loop');
    const until = presentString(v.until, 'loop.until');
    if (until === undefined) throw codedErr('E_LOOP', 'an until loop requires a non-empty until predicate', fmText, 'loop');
    return { mode: 'until', until };
  }
  // Unknown keys are rejected before the value checks — same order as the document channel (§8 first)
  rejectUnknownKeys(v, ['mode', 'count'], 'loop');
  if (v.mode !== 'count' || !Number.isInteger(v.count) || (v.count as number) < 1) {
    throw codedErr('E_LOOP', 'a count loop must be { mode: count, count: integer ≥1 }', fmText, 'loop');
  }
  return { mode: 'count', count: v.count as number };
}

/** Extension bag: vendor-specific properties the spec does not define (keys should be x-<vendor>-<name>); values are arbitrary JSON (lists/objects included — they participate in the hash via the recursive canonical serialization); empty object ≡ absent */
function parseMetadata(v: unknown, fmText?: string): Record<string, unknown> | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) throw schemaErr('metadata must be an object', fmText, 'metadata');
  for (const [k, val] of Object.entries(v)) {
    const violation = jsonValueViolation(val, `metadata["${k}"]`);
    if (violation !== undefined) throw schemaErr(violation, fmText, 'metadata');
  }
  return v as Record<string, unknown>;
}

const NODE_FIELDS = [
  'type', 'name', 'description', 'notice', 'license', 'metadata', 'origin',
  'attachments', 'inputs', 'outputs', 'op', 'children', 'loop', 'wip',
] as const;

/**
 * `origin`（POP 3.0.0，§2.1）：改写型来路——本内容改写自哪些节点的哈希。
 * 校验只查格式：`string[]`、每元素 `sha256:` + 64 位小写 hex，违规 `E_HASH_FORMAT`（§6）；
 * 从不验存在——出处是声明不是依赖，父亲可以在别的 hub、已被清理、还没推送（§1 规则 5）。
 * ≥1 个元素，空数组经 §1 规则 2 落为缺省（不落键）。规范化（§3.2 集合语义）：
 * 去重＋码点排序后落节点——重复元素不报错（[A,A,B] 解析为 [A,B]）。
 */
export function parseOriginField(v: unknown, where: string, fmText?: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw schemaErr(`${where}: origin must be an array of node hashes`, fmText, 'origin');
  for (let i = 0; i < v.length; i++) {
    if (!isHashFormat(v[i])) {
      throw codedErr('E_HASH_FORMAT', `${where}[${i}] must be a node hash (sha256:<64 lowercase hex>)`, fmText, 'origin');
    }
  }
  if (v.length === 0) return undefined; // empty ≡ absent（§1 规则 2）
  return canonicalOrigin(v as string[]);
}

/**
 * `wip`（POP 3.1.0，§2.3）：只允许字面量 `true`——没有 `false`，缺省即「就所写内容而言已完成」；
 * 其余任何值都是 E_SCHEMA（§6），工具不可能把它写掉还分叉哈希。位置校验在调用方：
 * 文档形态只有根 practice 可带（§2.3）；存储形态每个节点文件都是根，practice 可带、action 拒收。
 */
export function parseWipField(v: unknown, where: string, fmText?: string): true | undefined {
  if (v === undefined) return undefined;
  if (v !== true) {
    throw schemaErr(`${where}: wip must be the literal true when present (got ${JSON.stringify(v)}) — there is no false: absent means the practice is complete as written (§2.3)`, fmText, 'wip');
  }
  return true;
}

/**
 * Parse a stored node from frontmatter data + markdown body. The stored form
 * pins children by hash (§2.3); a node file's name is its content hash
 * (reconciled by the store on load). `name` is required — it is the only
 * label a node carries.
 */
export function parseNodeFromMatter(data: Record<string, unknown>, content: string, fmText?: string): PNode {
  rejectUnknownKeys(data, NODE_FIELDS, 'node');
  const name = requireString(data.name, 'name');
  const description = presentString(data.description, 'description');
  const notice = presentString(data.notice, 'notice');
  const license = presentString(data.license, 'license');
  const metadata = parseMetadata(data.metadata, fmText);
  const origin = parseOriginField(data.origin, 'origin', fmText);

  if (data.type === 'action') {
    if (data.children !== undefined) throw schemaErr('action must not carry children', fmText, 'children');
    if (data.op !== undefined) throw schemaErr('action must not carry op', fmText, 'op');
    if (data.loop !== undefined) throw schemaErr('action must not carry loop', fmText, 'loop');
    if (data.wip !== undefined) throw schemaErr('action must not carry wip (work in progress describes a whole practice, §2.3)', fmText, 'wip');
    const inputs = parseFlowList(data.inputs, 'inputs', fmText);
    const outputs = parseFlowList(data.outputs, 'outputs', fmText);
    const node: ActionNode = {
      type: 'action',
      name,
      description,
      content,
    };
    // 可选字段从不物化（§1 规则 2）：有值才落键
    if (notice !== undefined) node.notice = notice;
    if (license !== undefined) node.license = license;
    if (metadata !== undefined && Object.keys(metadata).length > 0) node.metadata = metadata;
    if (origin !== undefined) node.origin = origin;
    if (inputs.length > 0) node.inputs = inputs;
    if (outputs.length > 0) node.outputs = outputs;
    const attachments = parseAttachments(data.attachments, fmText);
    if (attachments !== undefined && attachments.length > 0) node.attachments = attachments;
    return node;
  }

  if (data.type === 'practice') {
    if (data.inputs !== undefined) {
      throw schemaErr('inputs on a practice is a derived view; hand-written values are rejected', fmText, 'inputs');
    }
    if (data.outputs !== undefined) {
      throw schemaErr('outputs on a practice is a derived view; hand-written values are rejected', fmText, 'outputs');
    }
    if (data.attachments !== undefined) {
      throw schemaErr('attachments on a practice is a derived view; hand-written values are rejected (attachments live on action leaves only)', fmText, 'attachments');
    }
    const op = data.op;
    if (typeof op !== 'string' || !(OPS as readonly string[]).includes(op)) {
      throw codedErr('E_OP', `op must be one of ${OPS.join(' / ')}`, fmText, 'op');
    }
    if (data.loop !== undefined && op !== 'loop') {
      throw codedErr('E_LOOP', 'loop config is only allowed with op=loop', fmText, 'loop');
    }
    const node: PracticeNode = {
      type: 'practice',
      name,
      description,
      content,
      op: op as Op,
      children: parseChildren(data.children, fmText),
      loop: parseLoop(data.loop, fmText),
    };
    if (notice !== undefined) node.notice = notice;
    if (license !== undefined) node.license = license;
    if (metadata !== undefined && Object.keys(metadata).length > 0) node.metadata = metadata;
    if (origin !== undefined) node.origin = origin;
    const wip = parseWipField(data.wip, 'wip', fmText);
    if (wip !== undefined) node.wip = wip;
    return node;
  }

  throw schemaErr(`type must be "action" or "practice", got ${JSON.stringify(data.type)}`, fmText, 'type');
}
