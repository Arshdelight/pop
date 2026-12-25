import { PracticeError } from './errors.js';
import { computeNodeHash } from './hash.js';
import {
  MAX_NODE_DEPTH, OPS, extractMediaRefs, isHashFormat, isRecord, jsonValueViolation, parseAttachmentItem,
  parseOriginField, parseWipField, presentString, rejectUnknownKeys,
  type ActionNode, type Attachment, type FlowItem, type LoopConfig, type Op,
  type PNode, type PracticeNode,
} from './model.js';
import type { Workspace } from './store.js';
import { saveNode } from './store.js';

/** Document-form node fields (§1/§2). Anything else is rejected, not dropped (§8). */
const NODE_FIELDS = [
  'name', 'type', 'description', 'notice', 'license', 'metadata', 'origin', 'content',
  'attachments', 'inputs', 'outputs', 'children', 'op', 'loop', 'wip',
] as const;

/** A planned (parsed, not yet built) node — the transient form of document import */
export interface Planned {
  path: string;
  name: string;
  description?: string;
  notice?: string;
  license?: string;
  metadata?: Record<string, unknown>;
  /** 改写型来路（POP 3.0.0，§2.1）：校验＋规范化（去重＋码点排序）后的数组，空数组落为缺省 */
  origin?: string[];
  content: string;
  isPractice: boolean;
  op: Op;
  loop?: LoopConfig;
  /** `wip`（POP 3.1.0，§2.3）：只落在文档根 practice 上——plan 已做位置与值校验 */
  wip?: true;
  children: ChildEntry[];
  attachments: Attachment[];
  inputs: FlowItem[];
  outputs: FlowItem[];
}

/**
 * A children entry: a ChildRef (`{ hash }`, §2.3) pins an already-stored POP
 * by its own hash; an object is an inlined subtree.
 */
export type ChildEntry = { kind: 'inline'; node: Planned } | { kind: 'ref'; hash: string };

export interface PlanCtx {
  ws: Workspace;
}

export function failDoc(nodePath: string, message: string, hint?: string): never {
  throw new PracticeError('E_SCHEMA', `${nodePath}: ${message}`, { hint });
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function parseAttachmentsField(v: unknown, nodePath: string): Attachment[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) failDoc(`${nodePath}.attachments`, 'must be an array');
  const seen = new Set<string>();
  return v.map((item, i) => {
    const p = `${nodePath}.attachments[${i}]`;
    if (!isRecord(item)) failDoc(p, 'must be { name, hash, mime?, size?, url? } objects');
    const a = parseAttachmentItem(item, `${nodePath}.attachments[${i}]`);
    // Inline media references resolve by name (spec §5.1): names must be unique per node
    if (seen.has(a.name)) failDoc(`${p}.name`, `attachment name "${a.name}" is duplicated within this node (content references attachments by name)`);
    seen.add(a.name);
    return a;
  });
}

function parseMetadataField(v: unknown, nodePath: string): Record<string, unknown> | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) failDoc(`${nodePath}.metadata`, 'must be an object (values are arbitrary JSON, §2.1)');
  for (const [k, val] of Object.entries(v)) {
    const violation = jsonValueViolation(val, `${nodePath}.metadata["${k}"]`);
    if (violation !== undefined) {
      failDoc(nodePath, violation, 'metadata values must be JSON — strings, finite numbers, booleans, null, arrays, objects (quote date-like strings)');
    }
  }
  return v;
}

function parseFlowField(v: unknown, kind: 'inputs' | 'outputs', nodePath: string): FlowItem[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) failDoc(`${nodePath}.${kind}`, 'must be an array');
  return v.map((item, i) => {
    if (!isRecord(item)) failDoc(`${nodePath}.${kind}[${i}]`, 'must be objects');
    rejectUnknownKeys(item, ['name', 'spec', 'from'], `${nodePath}.${kind}[${i}]`);
    const name = optionalString(item.name);
    if (name === undefined) failDoc(`${nodePath}.${kind}[${i}].name`, 'must be a non-empty string');
    const spec = presentString(item.spec, `${nodePath}.${kind}[${i}].spec`);
    const from = presentString(item.from, `${nodePath}.${kind}[${i}].from`);
    if (kind === 'outputs' && from !== undefined) {
      failDoc(`${nodePath}.${kind}[${i}]`, 'outputs must not carry from (only inputs declare a source)');
    }
    if (from !== undefined && !from.startsWith('@') && !isHashFormat(from)) {
      throw new PracticeError(
        'E_HASH_FORMAT',
        `${nodePath}.${kind}[${i}].from must be a node hash (sha256:<64 hex>) or an "@name" label (document-form authoring sugar, §1 rule 4)`,
      );
    }
    const f: FlowItem = { name };
    if (spec !== undefined) f.spec = spec;
    if (from !== undefined) f.from = from;
    return f;
  });
}

/**
 * Parse a document node (recursive). children present → practice, absent → action;
 * a children entry is a ChildRef `{ hash }` (pinned reference to an already-stored
 * POP, §2.3) or an object (an inlined same-shaped node). Unrecognized fields are
 * rejected, never dropped (§8). Depth past MAX_NODE_DEPTH is a typed refusal —
 * every later walk (labels, froms, persistence) recurses the same shape, so this
 * guard bounds the whole pipeline (spec §6 resource guard).
 */
export function plan(ctx: PlanCtx, raw: unknown, nodePath: string, depth = 0): Planned {
  if (depth > MAX_NODE_DEPTH) {
    failDoc(nodePath, `node nesting exceeds ${MAX_NODE_DEPTH} levels — the tree is too deep`);
  }
  if (!isRecord(raw)) failDoc(nodePath, 'a node must be a JSON object');
  rejectUnknownKeys(raw, NODE_FIELDS, nodePath);
  const name = optionalString(raw.name);
  if (name === undefined) failDoc(`${nodePath}.name`, 'must be a non-empty string (name is the only label a node carries)');
  if (raw.type !== undefined && typeof raw.type !== 'string') {
    failDoc(`${nodePath}.type`, `must be a string when present (got ${typeof raw.type})`);
  }
  const description = presentString(raw.description, `${nodePath}.description`);
  const notice = presentString(raw.notice, `${nodePath}.notice`);
  const license = presentString(raw.license, `${nodePath}.license`);
  const metadata = parseMetadataField(raw.metadata, nodePath);
  const origin = parseOriginField(raw.origin, `${nodePath}.origin`);
  const content = presentString(raw.content, `${nodePath}.content`) ?? '';

  if (raw.children === undefined) {
    const explicit = optionalString(raw.type);
    if (explicit !== undefined && explicit !== 'action') {
      failDoc(`${nodePath}.type`, `"${explicit}" disagrees with the inference (no children means action)`);
    }
    if (raw.op !== undefined) failDoc(`${nodePath}.op`, 'action must not carry op (no children means action)');
    if (raw.loop !== undefined) failDoc(`${nodePath}.loop`, 'action must not carry loop');
    if (raw.wip !== undefined) failDoc(`${nodePath}.wip`, 'action must not carry wip (work in progress describes a whole practice, §2.3)');
    return {
      path: nodePath,
      name,
      description,
      notice,
      license,
      metadata,
      origin,
      content,
      isPractice: false,
      op: 'seq',
      children: [],
      attachments: parseAttachmentsField(raw.attachments, nodePath),
      inputs: parseFlowField(raw.inputs, 'inputs', nodePath),
      outputs: parseFlowField(raw.outputs, 'outputs', nodePath),
    };
  }

  const explicit = optionalString(raw.type);
  if (explicit !== undefined && explicit !== 'practice') {
    failDoc(`${nodePath}.type`, `"${explicit}" disagrees with the inference (children means practice)`);
  }
  for (const f of ['attachments', 'inputs', 'outputs'] as const) {
    if (raw[f] !== undefined) failDoc(`${nodePath}.${f}`, 'attachments/inputs/outputs may appear on leaf actions only');
  }
  if (!Array.isArray(raw.children) || raw.children.length === 0) {
    failDoc(`${nodePath}.children`, 'a practice must have at least one child');
  }
  const op = raw.op === undefined ? 'seq' : raw.op;
  if (typeof op !== 'string' || !(OPS as readonly string[]).includes(op)) {
    throw new PracticeError('E_OP', `${nodePath}.op: op must be one of ${OPS.join(' / ')}`);
  }
  let loop: LoopConfig | undefined;
  if (raw.loop !== undefined) {
    if (op !== 'loop') {
      throw new PracticeError('E_LOOP', `${nodePath}.loop: loop config is only allowed with op=loop`);
    }
    if (!isRecord(raw.loop) || (raw.loop.mode !== 'count' && raw.loop.mode !== 'until')) {
      throw new PracticeError('E_LOOP', `${nodePath}.loop: must be { "mode": "count", "count": integer ≥1 } or { "mode": "until", "until": "predicate" }`);
    }
    // A loop config carries exactly the keys its mode defines (§8) — count on an
    // until-loop is not a silent no-op cap, it is rejected
    rejectUnknownKeys(raw.loop, raw.loop.mode === 'until' ? ['mode', 'until'] : ['mode', 'count'], `${nodePath}.loop`);
    if (raw.loop.mode === 'until') {
      if (typeof raw.loop.until !== 'string' || raw.loop.until.trim() === '') {
        throw new PracticeError('E_LOOP', `${nodePath}.loop.until: an until loop requires a non-empty until predicate`);
      }
      // 存原样：content 是唯一被改写的字段（spec §3.2），trim until 会分叉身份
      loop = { mode: 'until', until: raw.loop.until };
    } else if (Number.isInteger(raw.loop.count) && (raw.loop.count as number) >= 1) {
      loop = { mode: 'count', count: raw.loop.count as number };
    } else {
      throw new PracticeError('E_LOOP', `${nodePath}.loop.count: a count loop requires an integer ≥1`);
    }
  }
  // wip（POP 3.1.0，§2.3）只在根 practice 合法——它描述整篇实践；先查位置再查值
  let wip: true | undefined;
  if (raw.wip !== undefined) {
    if (nodePath !== '$') {
      failDoc(`${nodePath}.wip`, 'wip is legal only on the root of a document (it describes the whole practice, §2.3)');
    }
    wip = parseWipField(raw.wip, `${nodePath}.wip`);
  }
  return {
    path: nodePath,
    name,
    description,
    notice,
    license,
    metadata,
    origin,
    content,
    isPractice: true,
    op: op as Op,
    loop,
    wip,
    children: raw.children.map((c: unknown, i: number) => {
      const childPath = `${nodePath}.children[${i}]`;
      if (typeof c === 'string') {
        failDoc(childPath, 'a children entry must be an inline node object or a { hash } reference — bare strings are not a legal form (nodes are addressed by hash only, §3)');
      }
      if (!isRecord(c)) failDoc(childPath, 'a children entry must be an inline node object or a { hash } reference');
      if ('hash' in c) {
        // ChildRef (§2.3): a pinned reference to an already-stored POP — resolved by hash
        const extra = Object.keys(c).filter(k => k !== 'hash');
        if (extra.length > 0) failDoc(childPath, `a ChildRef may only carry hash, found: ${extra.join(', ')}`);
        if (!isHashFormat(c.hash)) {
          throw new PracticeError('E_HASH_FORMAT', `${childPath}: hash must be sha256:<64 hex>`, {
            hint: 'a ChildRef pins the referenced document\'s root hash — the whole address',
          });
        }
        if (!ctx.ws.nodes.has(c.hash)) {
          throw new PracticeError('E_DANGLING', `${childPath}: ChildRef references "${c.hash}", which is not stored in the workspace`, {
            hint: 'a ChildRef must point at content already stored (upload the child first)',
          });
        }
        return { kind: 'ref', hash: c.hash } as ChildEntry;
      }
      return { kind: 'inline', node: plan(ctx, c, childPath, depth + 1) } as ChildEntry;
    }),
    attachments: [],
    inputs: [],
    outputs: [],
  };
}

/**
 * Inline media reference validation (spec §5.1): ![caption](attachment-name)
 * in action content must hit this node's attachment list. Same treatment as
 * from — rejected at import; practices carry no attachment list, so they are skipped.
 * v1.1.0: the target must be exactly an attachment name — http(s) URL targets are
 * not valid grammar (external bytes are mutable and unauditable); they fail here
 * like any other non-name target.
 */
function resolveMediaRefs(p: Planned): void {
  if (!p.isPractice) {
    const names = new Set(p.attachments.map(a => a.name));
    for (const ref of extractMediaRefs(p.content)) {
      if (!names.has(ref)) {
        throw new PracticeError(
          'E_MEDIA_REF',
          `${p.path}.content: media reference "![](…)" names "${ref}", which is not in this node's attachments`,
          { hint: 'inline references resolve by name against this node\'s attachments; http(s) URL targets are not valid grammar — attach the file (v1.1.0) or use a plain markdown link', },
        );
      }
    }
  }
  for (const c of p.children) {
    if (c.kind === 'inline') resolveMediaRefs(c.node);
  }
}

/**
 * Build PNodes from a Planned tree (pure — nothing is persisted here). Returns
 * the built node plus its content hash; the parent pins each child's hash
 * (inline children are built bottom-up, so a document's root hash covers the
 * whole tree — §3.2). The persistence semantics of every protocol field live
 * here and here only — shared by all edit channels to prevent divergence.
 */
export function buildPlannedNode(p: Planned): { node: PNode; hash: string } {
  const cached = buildCache.get(p);
  if (cached !== undefined) return cached;
  let node: PNode;
  if (!p.isPractice) {
    const action: ActionNode = {
      type: 'action',
      name: p.name,
      description: p.description,
      content: p.content,
    };
    if (p.notice !== undefined) action.notice = p.notice; // 可选字段从不物化（§1 规则 2）
    if (p.license !== undefined) action.license = p.license;
    if (p.metadata !== undefined && Object.keys(p.metadata).length > 0) action.metadata = p.metadata;
    if (p.origin !== undefined) action.origin = p.origin; // POP 3.0.0：已规范化（parseOriginField）
    if (p.attachments.length > 0) action.attachments = p.attachments;
    if (p.inputs.length > 0) action.inputs = p.inputs;
    if (p.outputs.length > 0) action.outputs = p.outputs;
    node = action;
  } else {
    const children = p.children.map(entry =>
      entry.kind === 'ref' ? { hash: entry.hash } : { hash: buildPlannedNode(entry.node).hash },
    );
    const practice: PracticeNode = {
      type: 'practice',
      name: p.name,
      description: p.description,
      content: p.content,
      op: p.op,
      children,
    };
    if (p.notice !== undefined) practice.notice = p.notice; // 可选字段从不物化（§1 规则 2）
    if (p.license !== undefined) practice.license = p.license;
    if (p.metadata !== undefined && Object.keys(p.metadata).length > 0) practice.metadata = p.metadata;
    if (p.origin !== undefined) practice.origin = p.origin; // POP 3.0.0：已规范化（parseOriginField）
    if (p.loop !== undefined) practice.loop = p.loop;
    if (p.wip !== undefined) practice.wip = p.wip; // POP 3.1.0：已在 plan 校验（根 practice 且字面量 true）
    node = practice;
  }
  const result = { node, hash: computeNodeHash(node) };
  buildCache.set(p, result);
  return result;
}

/**
 * Build memoization (§3.4): each Planned node is built and hashed exactly once,
 * making the whole import pipeline — label resolution, hash collection,
 * persistence — a single bottom-up pass over the tree instead of re-building
 * every subtree at each stage.
 */
const buildCache = new WeakMap<Planned, { node: PNode; hash: string }>();

/** Collect the hashes of every node a planned tree will produce (inline-built and referenced alike) */
function collectHashes(p: Planned, into: Set<string>): void {
  const { hash } = buildPlannedNode(p);
  into.add(hash);
  for (const c of p.children) {
    if (c.kind === 'inline') collectHashes(c.node, into);
    else into.add(c.hash);
  }
}

/** Document-form from-labels: name → planned nodes (twins may legally share a name) */
function indexNames(p: Planned, index: Map<string, Planned[]>): void {
  const list = index.get(p.name) ?? [];
  list.push(p);
  index.set(p.name, list);
  for (const c of p.children) {
    if (c.kind === 'inline') indexNames(c.node, index);
  }
}

/** 声明了名为 output 的产出的节点名（去重、按树内先后；孪生节点同名只算一个）——接线报错用它指认「谁产出这个东西」 */
function producerNames(index: Map<string, Planned[]>, output: string): string[] {
  const names = new Set<string>();
  for (const nodes of index.values()) {
    for (const p of nodes) {
      if (p.outputs.some(o => o.name === output)) names.add(p.name);
    }
  }
  return [...names];
}

/**
 * Resolve document-form from-labels ("@name", §1 rule 4) into node hashes —
 * bottom-up, before anything is hashed or persisted. Labels are authoring
 * sugar only: the stored form always carries hashes. A label must name exactly
 * one distinct node (twins — same name, same content, same hash — resolve
 * fine); a label chain that closes a loop is a dataflow cycle and is rejected.
 * 查无此名／同名歧义时，报错按 producerNames 指认「谁产出这条输入」，hint 给出可照着修的写法。
 */
function resolveLabels(
  p: Planned,
  index: Map<string, Planned[]>,
  resolving: Set<Planned>,
): void {
  if (resolving.has(p)) {
    failDoc(p.path, 'from-label cycle: this node (or one of its ancestors) is reachable from its own from-label', 'a from may not point at a node that contains it — restructure the dataflow');
  }
  resolving.add(p);
  for (const c of p.children) {
    if (c.kind === 'inline') resolveLabels(c.node, index, resolving);
  }
  for (const inp of p.inputs) {
    if (inp.from !== undefined && inp.from.startsWith('@')) {
      const label = inp.from.slice(1);
      const candidates = index.get(label) ?? [];
      if (candidates.length === 0) {
        // 查无此名：多半是把产出物的名字当成了标签——按这条 input 的名字找生产者（产出与输入
        // 通常同名），报错时指认「谁产出它」并给出 "@<步骤名>" 的写法
        const producers = producerNames(index, inp.name);
        if (producers.length === 1) {
          failDoc(p.path, `from-label "@${label}" names no node in this document`,
            `a label is the name of the step that produces this input, never the name of its output — "${inp.name}" is produced by the step "${producers[0]}": write "from": "@${producers[0]}"`);
        } else if (producers.length > 1) {
          failDoc(p.path, `from-label "@${label}" names no node in this document`,
            `a label is the name of the step that produces this input, never the name of its output — "${inp.name}" is produced by the steps ${producers.map(n => `"${n}"`).join(', ')}: write "from": "@<step name>" for the branch the reader takes`);
        } else {
          failDoc(p.path, `from-label "@${label}" names no node in this document`,
            'a label is a step\'s "name" in this document (e.g. "from": "@Boil water"), never an output\'s name; write a name that exists in this document, or the full node hash');
        }
      }
      const hashes = [...new Set(candidates.map(c => {
        resolveLabels(c, index, resolving);
        return buildPlannedNode(c).hash;
      }))];
      if (hashes.length > 1) {
        failDoc(p.path, `from-label "@${label}" is ambiguous: ${hashes.length} distinct nodes carry this name`,
          'a label must name exactly one step — rename one of them, or reference the node by its full hash');
      }
      inp.from = hashes[0];
    }
  }
  resolving.delete(p);
  // Memoized build: the node's inputs are final now, so its hash is final (§3.4)
  buildPlannedNode(p);
}

/**
 * inputs.from addresses a node by hash (§2.2): it must name a node of this
 * document (inline or referenced) or any node already stored in the workspace
 * (the importing library is a legal source, §1 rule 4).
 * 对不上号的哈希多半是存量形态：生产步骤被编辑过，哈希就过期了——报错时按
 * producerNames 指认「谁产出这条输入」，hint 给出 "@<步骤名>" 的写法。
 */
function resolveFroms(p: Planned, docHashes: Set<string>, ws: Workspace, index: Map<string, Planned[]>): void {
  for (const inp of p.inputs) {
    if (inp.from !== undefined && !docHashes.has(inp.from) && !ws.nodes.has(inp.from)) {
      const producers = producerNames(index, inp.name);
      const hint = producers.length === 1
        ? `this hash names no node of the document — most likely the step producing "${inp.name}" was edited after the hash was written: write "from": "@${producers[0]}" (the producing step's name) instead of the hash`
        : producers.length > 1
          ? `this hash names no node of the document — most likely a step producing "${inp.name}" was edited after the hash was written ("${inp.name}" is produced by ${producers.map(n => `"${n}"`).join(', ')}): write "from": "@<step name>" for the branch the reader takes, instead of the hash`
          : 'from must carry the hash of a node inside the document, or of an existing workspace node — a step pasted in from the hub keeps hashes that need the steps they point at; for a step of this document write "from": "@<its name>"';
      throw new PracticeError(
        'E_FLOW_FROM',
        `${p.path}: input "${inp.name}" references a nonexistent node "${inp.from}" in from`,
        { hint },
      );
    }
  }
  for (const c of p.children) {
    if (c.kind === 'inline') resolveFroms(c.node, docHashes, ws, index);
  }
}

/** Persist a built tree; the parent is saved first, then inline children — order is irrelevant, each node is an independent content-addressed file */
function persistTree(root: string, p: Planned, created: string[]): PNode {
  const { node, hash } = buildPlannedNode(p);
  saveNode(root, node); // recomputes the hash internally — same value, idempotent write
  created.push(hash);
  for (const c of p.children) {
    if (c.kind === 'inline') persistTree(root, c.node, created);
  }
  return node;
}

/**
 * Import a document: parse → validate → build → persist; the whole tree lands
 * in the workspace, each node under its own hash. Returns the root hash and
 * the hashes of all created nodes.
 */
export function createFromDoc(ws: Workspace, doc: unknown): { root: string; created: string[]; count: number } {
  const ctx: PlanCtx = { ws };
  const root = plan(ctx, doc, '$');

  resolveMediaRefs(root);

  // Authoring sugar first: labels become hashes before anything is hashed or persisted
  const nameIndex = new Map<string, Planned[]>();
  indexNames(root, nameIndex);
  resolveLabels(root, nameIndex, new Set());

  const docHashes = new Set<string>();
  collectHashes(root, docHashes);
  resolveFroms(root, docHashes, ws, nameIndex);

  const created: string[] = [];
  const rootNode = persistTree(ws.root, root, created);
  return { root: computeNodeHash(rootNode), created, count: created.length };
}

/**
 * Pure import (no persistence): parse → validate → build, returning the tree,
 * its Merkle root hash, and every node's hash → node. For transports that keep
 * their own store (a hub), the document is imported without touching the
 * content-addressed workspace.
 *
 * Two transport-layer differences from createFromDoc:
 * - ChildRefs are E_DANGLING — the importing transport resolves them first
 *   (hub pattern: expand { hash } against its own store before parsing)
 * - inputs.from must be document-internal (self-contained, spec §9)
 */
export function parseDocument(doc: unknown): ParsedDocument {
  const empty: Workspace = { root: '', config: { name: '', schema: 1 }, nodes: new Map(), parseIssues: [], texts: new Map() };
  const ctx: PlanCtx = { ws: empty };
  const root = plan(ctx, doc, '$');

  resolveMediaRefs(root);

  const nameIndex = new Map<string, Planned[]>();
  indexNames(root, nameIndex);
  resolveLabels(root, nameIndex, new Set());

  const docHashes = new Set<string>();
  collectHashes(root, docHashes);
  resolveFroms(root, docHashes, empty, nameIndex);

  const nodeHashes = new Map<string, PNode>();
  const collect = (p: Planned): void => {
    const { node, hash } = buildPlannedNode(p);
    nodeHashes.set(hash, node);
    for (const c of p.children) {
      if (c.kind === 'inline') collect(c.node);
    }
  };
  collect(root);
  const built = buildPlannedNode(root);
  return { root: built.node, rootHash: built.hash, nodeHashes };
}

export interface ParsedDocument {
  /** The built tree (defaults filled, from labels resolved to hashes) */
  root: PNode;
  /** Document identity = the root's Merkle hash over the whole subtree */
  rootHash: string;
  /** hash → node for every node of the document (roots and inline children) */
  nodeHashes: Map<string, PNode>;
}

/**
 * 书写形式（导入的反向）：把文档内 inputs[].from 的哈希接线改写成 "@<节点名>" 作者糖
 * （§1 规则 4）。先 parseDocument（解析不了原样抛错），再在 structuredClone 的克隆上按
 * 文档结构改写——入参对象不被改动，键的顺序保持不变（落盘后文件 diff 只有 from 的值），
 * 身份也不变：parseDocument(toLabelForm(doc)).rootHash === parseDocument(doc).rootHash。
 * 留着哈希不动的只有一种：目标节点的名字被多个不同节点共用（标签会歧义）。孪生节点
 * （同名、同内容、同哈希）照改——恰好一个不同节点顶着这个名字，与 resolveLabels 解析
 * 标签的判据相同。parseDocument 要求 from 都在本文档内（§9 自包含），指向文档外的哈希
 * 到不了这里——带 ChildRef 或外部接线的文档在第一步就抛错，调用方自己决定原样落盘。
 */
export function toLabelForm(doc: unknown): unknown {
  const parsed = parseDocument(doc);
  // 名字 → 这名字下不同哈希的集合（孪生同内容同哈希，只算一个）
  const byName = new Map<string, Set<string>>();
  for (const [hash, node] of parsed.nodeHashes) {
    const hashes = byName.get(node.name) ?? new Set<string>();
    hashes.add(hash);
    byName.set(node.name, hashes);
  }
  const clone = structuredClone(doc);
  const rewrite = (node: Record<string, unknown>): void => {
    const children = node['children'];
    if (Array.isArray(children)) {
      for (const c of children) {
        // ChildRef（{ hash } 引用）不是本文档的内联子树，不递归
        if (isRecord(c) && !('hash' in c)) rewrite(c);
      }
    }
    const inputs = node['inputs'];
    if (!Array.isArray(inputs)) return;
    for (const inp of inputs) {
      if (!isRecord(inp)) continue;
      const from = inp['from'];
      if (typeof from !== 'string' || from.startsWith('@')) continue; // 已是标签——不动
      const target = parsed.nodeHashes.get(from);
      if (target === undefined) continue; // 防御分支：parseDocument 已保证 from 都在本文档内
      const hashes = byName.get(target.name);
      if (hashes === undefined || hashes.size !== 1) continue; // 同名歧义——留着哈希
      inp['from'] = `@${target.name}`;
    }
  };
  if (isRecord(clone)) rewrite(clone);
  return clone;
}
