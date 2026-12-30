import { canonicalOrigin, computeNodeHash, saveNode, stableStringify, type PNode } from '@arshdelight/pop-sdk';

/**
 * commit 自动写 origin（POP 3.0.0 §2.1，2026-12-18 定案档 §3）：对本修订与父修订做树 diff，
 * 按「同名判定、宁可少写不错写」给改了的节点写来路（旧节点哈希＋它自己声明的来路闭包）。
 *
 * 判定（本地路径与 `commit <owner>/<name> --file` 直推路径共用这一个函数）：
 * - 匹配只认名字：新节点这个名字在旧树里**恰好只有一个**节点才认它（移动、重排都在内）；
 *   旧树里同名有多个（双胞胎）就一律不写（不管在不在同一路径——路径锚在换位时会说谎）；
 *   改名（旧树里查无此名）不写，工具不猜；哈希相同（没变）不写；
 * - **只有接线变了不写**：action 去掉 `inputs[].from` 之后两边哈希相同——from 重挂是工具随
 *   生产者变化做的机械改挂，不是作者的改写（与「practice 只因子孙变了不写」同款理由；
 *   写了反而把照它替换的下游引到一条换了接线的「新版」上）；
 * - 复合节点只有自身字段变了才写（op、content、notice、description、license、metadata、loop——
 *   loop 是节点自己的配置，不是子孙）；只因子孙变了（children 哈希级联）不写；
 * - 要写时来路累积（2026-12-18 实施期裁决 §23）：新 origin＝[旧节点哈希，…旧节点自己声明的
 *   来路闭包]。只写直接父的话，作者本地连改几步再推（M→N1→N2→N3）推上去的只有最后一版，
 *   它的直接父 N2 在 hub 上不存在，与原始上游 M 的连接就永久断开（practi outdated 对这条
 *   最常见路径失效）；闭包沿本地节点集递归展开，查不到节点的外部来路只收哈希本身
 *   （上限 32 跳、带环防护，去重按码点排序，见 originClosure）；
 *   对不上任何旧节点（作者手写的外部来路）→ 原样保留；
 * - 首修订（无 diff 基准）不写——调用方负责传 baseRoot=null。
 *
 * 写入使哈希沿树级联（children pin 参与父哈希），所以自底向上重算：变化的分支换新哈希、
 * 重写父的 children 与消费者的 inputs.from（数据流必须跟着改挂，否则悬空），直到根。
 * persist 给定（本地 commit）时把新节点落盘（内容寻址，旧文件留作历史）；不给（直推
 * commit）则纯计算，结果节点集交调用方导出文档。
 */

export interface AutoOriginResult {
  /** 应用后的根哈希（没有写入时＝传入的 newRoot） */
  root: string;
  /** 写了 origin 的节点数 */
  written: number;
  /** 应用后的节点集（键＝最终哈希；未变的节点键＝原哈希） */
  nodes: Map<string, PNode>;
  /** 本次写入的 origin：键＝节点**写 origin 前**的哈希（newNodes 里的键），值＝写进去的来路。
   *  push 用它把 origin 回填到作者文档的内联节点上（引用保持引用）——本地 commit 不用。 */
  writes: ReadonlyMap<string, string[]>;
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
  /** 作者文档 children 里 `{hash}` 钉死的子树根（可重复，全哈希）：这些子树是引用进来的，
   *  作者改不了（哈希钉死，发出去的文档仍钉着原哈希）——不给它们写 origin，finalize 也
   *  不重算它们的哈希。缺省＝整棵树都可改写。（2026-12-30：push 的直推文档带引用时，
   *  本地重算出的根 hub 上不存在，meta 记错根、下一次 push 撞 E_HEAD_MOVED——根因就在
   *  没把引用子树排除出改写范围） */
  immutableSubtrees?: readonly string[];
}

interface TreeEntry {
  name: string;
  hash: string;
  node: PNode;
}

interface TreeIndex {
  order: TreeEntry[];
  /** 名字 → 旧树里同名节点的 entry（双胞胎同名会有多条——多条就不认） */
  byName: Map<string, TreeEntry[]>;
}

/** 走一棵树，登记每个节点的名字与哈希（悬空 pin 跳过——理论不可达，容忍不炸） */
function indexTree(rootHash: string, nodes: Map<string, PNode>): TreeIndex {
  const order: TreeEntry[] = [];
  const byName = new Map<string, TreeEntry[]>();
  const walk = (h: string): void => {
    const node = nodes.get(h);
    if (node === undefined) return;
    const entry: TreeEntry = { name: node.name, hash: h, node };
    order.push(entry);
    const list = byName.get(node.name) ?? [];
    list.push(entry);
    byName.set(node.name, list);
    if (node.type === 'practice') node.children.forEach((c) => walk(c.hash));
  };
  walk(rootHash);
  return { order, byName };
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

/** 去掉 `inputs[].from` 的影子节点（接线指针不进这次的身份比较） */
function stripFroms(n: PNode): PNode {
  if (n.type !== 'action' || n.inputs === undefined) return n;
  return { ...n, inputs: n.inputs.map(({ from: _from, ...rest }) => rest) };
}

/**
 * 只有接线变了：去掉 `inputs[].from` 后两边哈希相同——除了接线指针什么都没变。
 * from 重挂是工具随生产者变化做的机械改挂，不是作者的改写，不写 origin。
 */
function wiringOnlyChange(oldNode: PNode, newNode: PNode): boolean {
  return computeNodeHash(stripFroms(oldNode)) === computeNodeHash(stripFroms(newNode));
}

/** 来路闭包的展开上限（跳数）：手写的来路可能很长或成环，封顶保证有界 */
const ORIGIN_CLOSURE_MAX_HOPS = 32;

/**
 * 来路的传递闭包（§2.1 来路累积、§3.2 集合语义）：从起点哈希出发收下每个哈希；在 lookup
 * 里查得到节点时把它自己声明的 origin 也展开，递归；查不到节点（外部来路、别的实践里的
 * 节点）只收那个哈希本身。BFS＋已入队集合防环（手写数据可能成环），深度封顶 32 跳；
 * 结果去重、按码点排序（canonicalOrigin，与哈希层的 origin 规范形一致）。
 * autoOrigin 的来路累积与 outdated 的「自己的来路不算上游更新」共用这一个展开。
 */
export function originClosure(starts: readonly string[], lookup: (hash: string) => PNode | undefined): string[] {
  const found = new Set<string>();
  const queued = new Set<string>();
  const queue: Array<{ hash: string; depth: number }> = [];
  for (const hash of starts) {
    if (queued.has(hash)) continue;
    queued.add(hash);
    queue.push({ hash, depth: 0 });
  }
  for (let i = 0; i < queue.length; i++) {
    const { hash, depth } = queue[i]!;
    found.add(hash);
    if (depth >= ORIGIN_CLOSURE_MAX_HOPS) continue; // 第 32 跳的哈希照收，不再往下展开
    const node = lookup(hash);
    if (node === undefined) continue;
    for (const h of node.origin ?? []) {
      if (!queued.has(h)) {
        queued.add(h);
        queue.push({ hash: h, depth: depth + 1 });
      }
    }
  }
  return canonicalOrigin([...found]);
}

/**
 * 树 diff + origin 写入的公共入口。两棵树分别来自 baseNodes/newNodes（本地 commit 传同一个
 * 池——新旧修订共存内容寻址池里；直推 commit 各传 parseDocument 的产物）。
 */
export function autoOrigin(opts: AutoOriginOpts): AutoOriginResult {
  const { baseNodes, baseRoot, newNodes, newRoot, persist } = opts;
  if (baseRoot === null || baseRoot === newRoot || !baseNodes.has(baseRoot) || !newNodes.has(newRoot)) {
    return { root: newRoot, written: 0, nodes: newNodes, writes: new Map() };
  }

  // 引用钉死的子树：从 pin 根出发把整棵子树的哈希收进 immutable（展开文档把引用展开成了
  // 同一份内容，newNodes 上可达）。写判定跳过它们，finalize 对它们原样返回
  const immutable = new Set<string>();
  for (const pin of opts.immutableSubtrees ?? []) {
    const stack = [pin];
    while (stack.length > 0) {
      const h = stack.pop()!;
      if (immutable.has(h)) continue;
      immutable.add(h);
      const n = newNodes.get(h) ?? baseNodes.get(h);
      if (n !== undefined && n.type === 'practice') for (const c of n.children) stack.push(c.hash);
    }
  }

  const oldTree = indexTree(baseRoot, baseNodes);
  const newTree = indexTree(newRoot, newNodes);

  // 匹配＋判定（宁可少写不错写）：名字在旧树里恰好一个才认（双胞胎一律不写）。
  // 要写的 origin 在判定时一并算好（来路累积）：旧节点哈希＋它声明的来路闭包。闭包展开查
  // baseNodes 再查 newNodes（本地 commit 两者是同一个池；直推各是基准/工作文档的节点集）
  const lookup = (h: string): PNode | undefined => baseNodes.get(h) ?? newNodes.get(h);
  const writes = new Map<string, string[]>(); // 新节点哈希 → 要写的 origin（规范形）
  for (const ne of newTree.order) {
    if (immutable.has(ne.hash)) continue; // 引用进来的子树：哈希钉死，作者改不了——不判、不写
    const named = oldTree.byName.get(ne.name);
    if (named === undefined || named.length !== 1) continue;
    const old = named[0]!;
    if (old.hash === ne.hash) continue; // 没变
    if (ne.node.type === 'practice' && !ownFieldsChanged(old.node, ne.node)) continue;
    if (ne.node.type === 'action' && wiringOnlyChange(old.node, ne.node)) continue; // 只重挂了接线
    writes.set(ne.hash, canonicalOrigin([old.hash, ...originClosure(old.node.origin ?? [], lookup)]));
  }
  if (writes.size === 0) {
    return { root: newRoot, written: 0, nodes: newNodes, writes: new Map() };
  }

  // 自底向上重算：children pin 与 inputs.from 都换最终哈希（被引用的节点带上 origin 后
  // 身份变了，数据流必须跟着改挂，否则悬空）、写 origin，落到新文件（内容寻址，幂等）
  const finalHash = new Map<string, string>();
  const finalNodes = new Map<string, PNode>();
  const finalize = (h: string): string => {
    const memo = finalHash.get(h);
    if (memo !== undefined) return memo;
    if (immutable.has(h)) {
      finalHash.set(h, h); // 引用钉死的子树：原样保留（与 finalize 对树外引用的处理同口径）
      return h;
    }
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
    if (origin !== undefined) node = { ...node, origin };
    const fh = computeNodeHash(node);
    if (persist !== undefined && fh !== h) saveNode(persist, node);
    finalHash.set(h, fh);
    finalNodes.set(fh, node);
    return fh;
  };
  const root = finalize(newRoot);
  return { root, written: writes.size, nodes: finalNodes, writes };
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
