import { computeNodeHash, saveNode, stableStringify, type PNode } from '@arshdelight/pop-sdk';

/**
 * commit 自动写 origin（POP 3.0.0 §2.1，2026-12-18 定案档 §3）：对本修订与父修订做树 diff，
 * 按「同名判定、宁可少写不错写」给改了的节点写 `origin: [旧节点哈希]`。
 *
 * 判定（本地路径与 `commit <owner>/<name> --file` 直推路径共用这一个函数）：
 * - 同路径同名且内容哈希不同 → 写；同名不同路径（移动、重排）且旧树里这个名字唯一 → 同样写；
 * - 旧树里同名有多个（双胞胎）又不同路径 → 不写；改名不写（工具不猜）；
 * - 复合节点只有自身字段变了才写（op、content、notice、description、license、metadata、loop——
 *   loop 是节点自己的配置，不是子孙）；只因子孙变了（children 哈希级联）不写；
 * - 已带 origin 的节点又改了且 diff 能对上旧节点 → 重写为 [直接父哈希]；
 *   对不上任何旧节点（作者手写的外部来路）→ 原样保留；
 * - 首修订（无 diff 基准）不写——调用方负责传 baseRoot=null。
 *
 * 写入使哈希沿树级联（children pin 参与父哈希），所以自底向上重算：变化的分支换新哈希、
 * 重写父的 children，直到根。persist 给定（本地 commit）时把新节点落盘（内容寻址，旧文件
 * 留作历史）；不给（直推 commit）则纯计算，结果节点集交调用方导出文档。
 */

export interface AutoOriginResult {
  /** 应用后的根哈希（没有写入时＝传入的 newRoot） */
  root: string;
  /** 写了 origin 的节点数 */
  written: number;
  /** 应用后的节点集（键＝最终哈希；未变的节点键＝原哈希） */
  nodes: Map<string, PNode>;
}

export interface AutoOriginOpts {
  /** 父修订（diff 基准）的节点集与根哈希；baseRoot=null＝首修订，不写 */
  baseNodes: Map<string, PNode>;
  baseRoot: string | null;
  /** 本修订（工作文件/直推文档）的节点集与根哈希 */
  newNodes: Map<string, PNode>;
  newRoot: string;
  /** 本地 commit 传实例池目录（新节点落盘）；直推 commit 不传（纯计算） */
  persist?: string;
}

interface TreeEntry {
  /** 结构路径（$.0.1 形）——同一路径＝同一结构位置 */
  path: string;
  name: string;
  hash: string;
  node: PNode;
}

interface TreeIndex {
  order: TreeEntry[];
  byPath: Map<string, TreeEntry>;
  /** 名字 → 旧树里同名节点的 entry（双胞胎同名会有多条） */
  byName: Map<string, TreeEntry[]>;
}

/** 走一棵树，登记每个节点的结构路径、名字与哈希（悬空 pin 跳过——理论不可达，容忍不炸） */
function indexTree(rootHash: string, nodes: Map<string, PNode>): TreeIndex {
  const order: TreeEntry[] = [];
  const byPath = new Map<string, TreeEntry>();
  const byName = new Map<string, TreeEntry[]>();
  const walk = (h: string, path: string): void => {
    const node = nodes.get(h);
    if (node === undefined) return;
    const entry: TreeEntry = { path, name: node.name, hash: h, node };
    order.push(entry);
    byPath.set(path, entry);
    const list = byName.get(node.name) ?? [];
    list.push(entry);
    byName.set(node.name, list);
    if (node.type === 'practice') {
      node.children.forEach((c, i) => walk(c.hash, `${path}.${i}`));
    }
  };
  walk(rootHash, '$');
  return { order, byPath, byName };
}

const normText = (s: string | undefined): string | undefined => {
  const t = s?.trim() ?? '';
  return t === '' ? undefined : t;
};

const normMetadata = (m: Record<string, unknown> | undefined): string | undefined =>
  m === undefined || Object.keys(m).length === 0 ? undefined : stableStringify(m);

/**
 * 复合节点的「自身字段」是否变了（§2.1：只有自身字段改写自别的节点才写 origin）。
 * 文本字段按哈希的口径比（trim、空串 ≡ 缺省）；metadata 空对象 ≡ 缺省；loop 深比。
 */
function ownFieldsChanged(oldNode: PNode, newNode: PNode): boolean {
  if (oldNode.type !== 'practice' || newNode.type !== 'practice') return true; // action 全字段都是自身
  if (oldNode.op !== newNode.op) return true;
  if (normText(oldNode.content) !== normText(newNode.content)) return true;
  if (normText(oldNode.notice) !== normText(newNode.notice)) return true;
  if (normText(oldNode.description) !== normText(newNode.description)) return true;
  if (normText(oldNode.license) !== normText(newNode.license)) return true;
  if (normMetadata(oldNode.metadata) !== normMetadata(newNode.metadata)) return true;
  if (stableStringify(oldNode.loop ?? null) !== stableStringify(newNode.loop ?? null)) return true;
  return false;
}

/**
 * 树 diff + origin 写入的公共入口。两棵树分别来自 baseNodes/newNodes（本地 commit 传同一个
 * 池——新旧修订共存内容寻址池里；直推 commit 各传 parseDocument 的产物）。
 */
export function autoOrigin(opts: AutoOriginOpts): AutoOriginResult {
  const { baseNodes, baseRoot, newNodes, newRoot, persist } = opts;
  if (baseRoot === null || baseRoot === newRoot || !baseNodes.has(baseRoot) || !newNodes.has(newRoot)) {
    return { root: newRoot, written: 0, nodes: newNodes };
  }

  const oldTree = indexTree(baseRoot, baseNodes);
  const newTree = indexTree(newRoot, newNodes);

  // 匹配＋判定（宁可少写不错写）：同路径同名优先，名字在旧树唯一时认移动/重排
  const writes = new Map<string, string>(); // 新节点哈希 → 旧节点哈希（要写的 origin）
  for (const ne of newTree.order) {
    let old: TreeEntry | undefined;
    const samePath = oldTree.byPath.get(ne.path);
    if (samePath !== undefined && samePath.name === ne.name) {
      old = samePath;
    } else {
      const named = oldTree.byName.get(ne.name);
      if (named !== undefined && named.length === 1) old = named[0];
    }
    if (old === undefined || old.hash === ne.hash) continue;
    if (ne.node.type === 'practice' && !ownFieldsChanged(old.node, ne.node)) continue;
    writes.set(ne.hash, old.hash);
  }
  if (writes.size === 0) {
    return { root: newRoot, written: 0, nodes: newNodes };
  }

  // 自底向上重算：children pin 与 inputs.from 都换最终哈希（被引用的节点带上 origin 后
  // 身份变了，数据流必须跟着改挂，否则悬空）、写 origin，落到新文件（内容寻址，幂等）
  const finalHash = new Map<string, string>();
  const finalNodes = new Map<string, PNode>();
  const finalize = (h: string): string => {
    const memo = finalHash.get(h);
    if (memo !== undefined) return memo;
    const original = newNodes.get(h);
    if (original === undefined) return h; // 树外的引用（别的实践/池里的节点）：原样保留
    let node = original;
    if (original.type === 'practice') {
      const children = original.children.map((c) => ({ hash: finalize(c.hash) }));
      if (children.some((c, i) => c.hash !== original.children[i].hash)) node = { ...original, children };
    } else if (original.inputs !== undefined) {
      const inputs = original.inputs.map((inp) =>
        inp.from === undefined ? inp : { ...inp, from: finalize(inp.from) },
      );
      if (inputs.some((inp, i) => inp.from !== original.inputs![i]!.from)) node = { ...original, inputs };
    }
    const origin = writes.get(h);
    if (origin !== undefined) node = { ...node, origin: [origin] };
    const fh = computeNodeHash(node);
    if (persist !== undefined && fh !== h) saveNode(persist, node);
    finalHash.set(h, fh);
    finalNodes.set(fh, node);
    return fh;
  };
  const root = finalize(newRoot);
  return { root, written: writes.size, nodes: finalNodes };
}

/** 文档（未知深度的 JSON 树）里有没有任何节点带非空 origin——push/直推 commit 的
 *  「hub 拒了 origin」专项 hint 的前提检查（doc 不带 origin 时不给那条 hint）。 */
export function docHasOrigin(doc: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (Array.isArray(doc)) return doc.some((d) => docHasOrigin(d, depth + 1));
  if (doc !== null && typeof doc === 'object') {
    const rec = doc as Record<string, unknown>;
    if (Array.isArray(rec.origin) && rec.origin.length > 0) return true;
    return Object.values(rec).some((v) => docHasOrigin(v, depth + 1));
  }
  return false;
}
