import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  HASH_PREFIX, MAX_JSON_DEPTH, MAX_NODE_DEPTH, canonicalOrigin, compareByCodePoint,
  isHashFormat, isRecord, type ActionNode, type PracticeNode,
} from './model.js';
import { PracticeError } from './errors.js';

/** SHA-256 的十六进制摘要。实现用 @noble/hashes（纯 JS、同步、可审计）：同一份代码在 Node
 *  与浏览器里结果逐字节一致，不依赖 node:crypto——浏览器入口 ./core 靠它成立 */
function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

/** §3.2 blob identity (§5): content hash of arbitrary bytes */
export function blobHash(bytes: Uint8Array): string {
  return HASH_PREFIX + sha256Hex(bytes);
}

/**
 * Stable serialization: object keys sorted, undefined values dropped, no whitespace.
 * This guarantees the canonical form of the hash input: the same semantic content
 * (regardless of key order) yields the same string.
 *
 * Depth-guarded: a value nested beyond MAX_JSON_DEPTH (+ a few levels of payload
 * headroom — payload → metadata → value) is refused with E_SCHEMA rather than
 * blowing the call stack (spec §6: resource guards are implementation policy).
 */
export function stableStringify(value: unknown): string {
  return stringify(value, 0);
}

const STRINGIFY_DEPTH_LIMIT = MAX_JSON_DEPTH + 4;

function stringify(value: unknown, depth: number): string {
  if (depth > STRINGIFY_DEPTH_LIMIT) {
    throw new PracticeError('E_SCHEMA', `nesting exceeds ${MAX_JSON_DEPTH} levels — too deeply nested to hash (refused, spec §6)`);
  }
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(v => stringify(v, depth + 1)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter(k => obj[k] !== undefined)
      .sort(compareByCodePoint);
    return `{${keys.map(k => `${JSON.stringify(k)}:${stringify(obj[k], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Hash input shape: a canonical node where a practice's children may be given
 * either as { hash } pins (stored/library form) or as full inline nodes
 * (document form) — both contribute the child's own hash, so the two forms
 * are interchangeable (§3.2).
 */
export type HashableNode = ActionNode | (Omit<PracticeNode, 'children'> & { children: HashableChild[] });
export type HashableChild = { hash: string } | HashableNode;

function childHash(c: HashableChild, depth: number): string {
  if (isRecord(c) && 'hash' in c) {
    // A pin carries exactly one key; anything else masquerading as a pin is loud (§8).
    // Extra fields are E_SCHEMA, a malformed hash value is E_HASH_FORMAT (§6).
    const extra = Object.keys(c).filter(k => k !== 'hash');
    if (extra.length > 0) {
      throw new PracticeError('E_SCHEMA', `a child pin must carry exactly { hash } — extra fields: ${extra.join(', ')}`);
    }
    if (!isHashFormat(c.hash)) {
      throw new PracticeError('E_HASH_FORMAT', `a child pin's hash must be sha256:<64 hex>, got ${JSON.stringify(c.hash)}`);
    }
    return c.hash;
  }
  return hashNode(c as HashableNode, depth + 1);
}

export function computeNodeHash(node: HashableNode): string {
  return hashNode(node, 0);
}

/**
 * Stripped hash（POP 3.0.0，§3.2）：去掉 `origin` 按同一 payload 规则重算——同一内容
 * 「当作原生」时的身份。它是派生值，不是第二身份：谱系查找用它把改写体与原内容对上
 * （hub 按双哈希寻址，§9.1）。无 origin 的节点返回自身哈希；幂等纯函数。
 */
export function computeStrippedHash(node: HashableNode): string {
  if (node.origin === undefined || node.origin.length === 0) return hashNode(node, 0);
  return hashNode({ ...node, origin: undefined }, 0);
}

/**
 * 步骤本体哈希（POP 3.0.0 §9.1 更新发现的排除键）：去掉 `origin` 与接线指针（inputs[].from）
 * 后按同一 payload 规则重算。两个节点 content_hash 相同＝同一个步骤，只差接线或来路声明——
 * hub 的更新发现与 practi outdated 用它把这种行排除（只改接线不算改写，CLI 不为它写 origin；
 * 改写别的步骤时下游步骤的接线会跟着改，旧接线版与新接线版互为「同来路的另一版」）。
 * 非 action 节点只去掉 origin（同 stripped）。派生值，不是第二身份；幂等纯函数。
 */
export function computeContentHash(node: HashableNode): string {
  if (node.type === 'action') {
    const inputs = node.inputs?.map((item) => {
      const { from: _from, ...rest } = item;
      return rest;
    });
    return hashNode({ ...node, origin: undefined, inputs }, 0);
  }
  return computeStrippedHash(node);
}

/**
 * Depth-aware core (spec §6 resource guard): a caller may hand us a raw inline
 * tree of arbitrary depth (computeNodeHash is a public entry point, not only the
 * tail of parseDocument) — recursion past MAX_NODE_DEPTH is a typed refusal,
 * never a stack RangeError.
 */
function hashNode(node: HashableNode, depth: number): string {
  if (depth > MAX_NODE_DEPTH) {
    throw new PracticeError('E_SCHEMA', `node nesting exceeds ${MAX_NODE_DEPTH} levels — the tree is too deep (refused, spec §6)`);
  }
  const payload: Record<string, unknown> = {
    type: node.type,
    name: node.name,
    content: node.content.trim(),
  };
  if (node.description !== undefined && node.description.trim() !== '') payload.description = node.description;
  // notice（2.2.0 可选字段）：有才参与哈希——没带它的旧文档身份不变；空串 ≡ 缺省
  if (node.notice !== undefined && node.notice.trim() !== '') payload.notice = node.notice;
  if (node.license !== undefined && node.license.trim() !== '') payload.license = node.license;
  if (node.metadata !== undefined && Object.keys(node.metadata).length > 0) payload.metadata = node.metadata;
  // origin（POP 3.0.0，§3.2）：集合语义参与哈希——先去重＋码点排序。解析产物已规范化，
  // 这里再做一遍是幂等的（哈希是全函数：未规范化的输入与它的规范形同哈希）
  if (node.origin !== undefined && node.origin.length > 0) payload.origin = canonicalOrigin(node.origin);
  if (node.type === 'action') {
    // Attachment pointers participate (attachments change → identity changes);
    // attachment bytes do not (blobs are content-addressed separately).
    // Each pointer contributes name/hash/mime/size only — url (§5) is stripped and does not participate
    if (node.attachments !== undefined && node.attachments.length > 0) {
      payload.attachments = node.attachments.map(({ name, hash, mime, size }) => {
        const p: Record<string, unknown> = { name, hash };
        if (mime !== undefined) p.mime = mime;
        if (size !== undefined) p.size = size;
        return p;
      });
    }
    if (node.inputs !== undefined && node.inputs.length > 0) payload.inputs = node.inputs;
    if (node.outputs !== undefined && node.outputs.length > 0) payload.outputs = node.outputs;
  } else {
    payload.op = node.op;
    // ★ Merkle: each child contributes its OWN hash — the root hash covers the
    //   whole tree (same hash ⇒ same content, everywhere, §3.3). A reference
    //   and an inline subtree of the same content contribute the same value,
    //   so the two forms are interchangeable (§1 rule 3).
    payload.children = node.children.map(c => childHash(c, depth));
    if (node.loop !== undefined) payload.loop = node.loop;
    // wip（POP 3.1.0，§2.3）：为 true 才参与哈希——写完（去掉标记再推）即新版本；
    // 不带它的文档身份不变
    if (node.wip === true) payload.wip = true;
  }
  return `sha256:${sha256Hex(new TextEncoder().encode(stableStringify(payload)))}`;
}
