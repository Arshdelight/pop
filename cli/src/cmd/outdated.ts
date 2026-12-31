import {
  aggregateView,
  compareByCodePoint,
  computeContentHash,
  computeNodeHash,
  parseDocument,
  type ChoiceSelection,
  type FlowItem,
  type HashableNode,
  type PNode,
  type ParsedDocument,
} from '@arshdelight/pop-sdk';
import { originClosure } from '../origin.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import {
  checkLineage,
  fetchDirectInstance,
  fetchDirectRevision,
  fetchMyUsername,
  fetchPopCreatedAt,
  fetchPopDocument,
  normalizeHashRef,
  type LineageCheckResult,
  type LineageRow,
} from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';
import { parseChoosePairs, resolveInMap } from './show.js';
import { draftExists, draftFile, loadDraftMeta } from '../drafts.js';
import { stageDoc } from '../preflight.js';

export interface OutdatedOpts {
  positional: string[];
  /** --choose <选择节点哈希>:<分支哈希>（可重复）：接口比较沿同一份选择推导（新版子树） */
  choose?: string[];
  dataDir?: string;
}

const OUTDATED_USAGE =
  'outdated <ref> [--choose <node-hash>:<branch-hash>…]   (ref: <owner>/<name>[@branch], a draft name, or a full hash)';

/** 待检文档（叶子全集的出处）：hub 地址头、工作稿预检产物或按哈希读回的文档 */
interface TargetDoc {
  /** 结果对象 practice 键的标签：地址是 <owner>/<name>，稿名形是稿名，哈希形是哈希 */
  label: string;
  rootHash: string;
  nodes: Map<string, PNode>;
  /** 自己实践修订史的节点哈希全集（裁决 25a）：地址形取自实例修订列表逐版收集，稿名形来自
   *  meta 的来源实例（≤基准版），哈希形没有——空集合＝不排除 */
  ownHistory: Set<string>;
  /** 被检实践的主体账号（裁决 25b 时间闸的同主体判定键）：地址形＝ref 的 owner，稿名形＝meta
   *  来源实例的 owner，哈希形没有——null＝时间闸不启用 */
  ownOwnerAccount: string | null;
}

/** 文档树里的叶子（action）全集——更新观察的对象（2026-12-18 用户裁决：只看叶子） */
function collectLeaves(rootHash: string, nodes: Map<string, PNode>): Array<{ hash: string; name: string }> {
  const out: Array<{ hash: string; name: string }> = [];
  const seen = new Set<string>();
  const walk = (h: string): void => {
    if (seen.has(h)) return;
    seen.add(h);
    const n = nodes.get(h);
    if (n === undefined) return;
    if (n.type === 'action') out.push({ hash: h, name: n.name });
    else n.children.forEach((c) => walk(c.hash));
  };
  walk(rootHash);
  return out;
}

/**
 * practi outdated <ref>（practi 1.0，规格 2.8）：上游更新发现（POP 3.0.0 §9.1）。
 * ref＝实例地址（<owner>/<name>[@branch]，取支头）、工作稿名（预检算根哈希）或完整哈希。
 *
 * 取文档的叶子哈希全集＋各叶子 origin 里的父哈希（去重，每批最多 50）调
 * POST /api/v1/pop/lineage/check；每个叶子从三路收集 upstream=true 行，按方向拆两个数组输出
 * （children→successors、siblings→siblingHints，2026-12-31 用户定）——
 * ① 自己 children（direction=children，原样引用的叶子有了新版）② 自己 siblings
 * （direction=siblings，改写叶子的上游对同一个父亲又发了新版）③ 各声明父的 children
 * 去掉叶子自身后的行（direction=siblings）：叶子还没公开（只在本地工作稿、或推到
 * 私密实例）时 hub 对它回空形状、与「没有更新」不可区分，只有父的结果报得出上游新版；
 * 叶子已公开时父的 children 与 ② 基本重合，三路先到先留、按 latest_hash 去重后行为不变。
 * 三路都先过一条排除再筛 upstream／去重（2026-12-18 实施期裁决 §23）：行的哈希属于该叶子
 * 来路的传递闭包（叶子 origin 沿 target.nodes 递归展开，上限 32 跳、带环防护）时跳过——
 * 来路累积之后，叶子自己早先的版本会出现在它祖先的 children 里（同出处主体 ⇒ upstream=true），
 * 那是自己的来路，不是「上游更新」。同一步骤、只差接线或来路声明的不算更新（2026-12-19）：
 * 行带的 content_hash（步骤本体哈希，SDK computeContentHash——去 origin 与 inputs[].from
 * 重算）与叶子的相同 ⇒ 跳过。只改接线不算改写（CLI 不为它写 origin），改写别的步骤时下游
 * 只跟着换接线、内容没变，旧接线版与新接线版互为「同来路的另一版」；被排除的行不占去重位。
 *
 * 自己的平行改写也不是上游更新（裁决 25，2026-12-31 线上误报修复，两条互补的排除）：
 * 25a 哈希成员——候选哈希落在自己实践修订史里（地址形按实例修订列表逐版取文档收集，seq
 *     降序封 50 版、单版取不到就跳过；稿名形用 meta 的来源实例、base.seq 圈基准版及更早；
 *     哈希形没有史）；
 * 25b 时间闸（只闸同主体兄弟类；跨作者的早分支照报——改写前上游已前进的裁决 19 场景）——
 *     候选出处主体＝被检实践主体 且 created_at（节点行全局首存时间）早于叶子自身 ⇒ 自己更早
 *     的平行改写，静默。叶子首存是全局时间：「抄了旧版、作者后来发新版」里叶子时间＝原版
 *     首存（更早），新版照报。叶子首存时间懒取（有候选行才按哈希读一次信封）。与 hub
 *     提示条同一条规则。时间闸只管兄弟类；children 方向豁免（D）——
 *     声明边直接指向叶子的候选是真后继，origin 可先于叶子首存存在（先推后继、后推叶子）。
 * （实证：happy/json-ld实体分裂修复 的 改实体输出口径——修复 v1 原版 f091a6c8、v2 改成
 *   0f5d155f，另一实践 json-ld治理 更早改出 fe0371；旧逻辑把 fe0371 当更新推荐，换入等于
 *   内容回退。）
 *
 * interface_compatible 是提示不是硬闸，三态：客户端比旧叶子与新叶子各自的推导集
 * （externalInputs/finalOutputs 的 (name, spec) 集合）逐字全等 ⇒ true，不等 ⇒ false；
 * 新版含没被 --choose 覆盖的选择节点时无法自动判定 ⇒ 键不出现、该行附 choices_needed。
 * 比较两侧传同一组 --choose（前缀在各新版文档里展开；不属于某棵子树的选择对它跳过）。
 *
 * stdout 恰一个 JSON：{ practice, action: "outdated", checked, successors, siblingHints,
 * has_more }；无更新两数组皆 []、退出 0；hub 没有检测接口 → E_HUB_UNSUPPORTED（hint 写最低版本）。
 */
export async function runOutdated(opts: OutdatedOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const ref = opts.positional[0];
  if (ref === undefined) {
    throw new UsageError(
      'outdated takes <owner>/<name>[@branch], a draft name, or a full content hash',
      OUTDATED_USAGE,
    );
  }

  let target: TargetDoc;
  if (ref.includes('/')) {
    target = await loadAddressTarget(dataDir, remote, ref);
  } else if (normalizeHashRef(ref) !== null) {
    target = await loadHashTarget(dataDir, remote, ref);
  } else if (/^sha256:/i.test(ref) || /^[0-9a-f]{4,63}$/.test(ref)) {
    // 像哈希又不是 64 位——短前缀一律不猜（直传端点的命令解析不了任意公开文档的前缀）
    throw new UsageError(
      `"${ref}" is not a full content hash — outdated takes <owner>/<name>[@branch], a draft name, or a full hash (sha256:-prefixed or bare 64-hex OK, short prefixes are not)`,
      OUTDATED_USAGE,
    );
  } else {
    target = await loadDraftTarget(dataDir, remote, ref);
  }

  const leaves = collectLeaves(target.rootHash, target.nodes);
  // 检测输入＝叶子哈希全集＋各叶子声明的父哈希（verbatim 叶子靠 children 答、改写叶子靠
  // siblings 答），去重保序
  const inputs: string[] = [];
  const seen = new Set<string>();
  for (const leaf of leaves) {
    if (!seen.has(leaf.hash)) {
      seen.add(leaf.hash);
      inputs.push(leaf.hash);
    }
    for (const parent of target.nodes.get(leaf.hash)?.origin ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        inputs.push(parent);
      }
    }
  }

  // 每批最多 50（hub 的 zod 上限），多了分批
  const results: LineageCheckResult[] = [];
  for (let i = 0; i < inputs.length; i += 50) {
    results.push(...(await checkLineage(dataDir, remote, inputs.slice(i, i + 50))));
  }

  // 结果按哈希建索引再查（叶子与父共用一张表，不在循环里反复线性找）；has_more 把
  // 全部结果（含父的）都算进去，口径与 successors／siblingHints 三路无关
  const resultByHash = new Map<string, LineageCheckResult>();
  let hasMore = false;
  for (const r of results) {
    resultByHash.set(r.hash, r);
    hasMore = hasMore || r.childrenHasMore || r.siblingsHasMore;
  }
  // 输出按方向拆两数组（2026-12-31 用户定）：children＝声明边指向叶子的真后继（照报，建议
  // 换入）；siblings＝兄弟类提示（建议先对齐谱系再动）。去重 seenLatest 单一集合、跨两数组
  // ——children 路先处理、先到先得
  const successors: Record<string, unknown>[] = [];
  const siblingHints: Record<string, unknown>[] = [];
  const docCache = new Map<string, ParsedDocument>();
  for (const leaf of leaves) {
    // 自己来路里的哈希不算上游更新（2026-12-18 实施期裁决 §23）：来路累积后，叶子自己早先
    // 的版本会出现在它祖先的 children 里（同出处主体 → upstream=true）。三路都过这条排除，
    // 先于 upstream 筛选与去重
    const ownLineage = new Set(originClosure(target.nodes.get(leaf.hash)?.origin ?? [], (h) => target.nodes.get(h)));
    // 自己实践修订史里的哈希不算上游更新（裁决 25）：改写自己旧版后，旧版会以同来路同出处
    // 主体（upstream=true）出现在 siblings 里——闭包沿现稿 origin 展开够不到它，只有史集合兜得住
    // 叶子的步骤本体哈希（2026-12-19）：与行的 content_hash 相同＝同一个步骤、只差接线或来路。
    // 叶子节点取不到（池里没有）就算不出键，不排除任何行
    const leafNode = target.nodes.get(leaf.hash);
    const leafContentHash = leafNode !== undefined ? computeContentHash(leafNode) : null;
    // 三路按 ①自children ②自siblings ③各声明父children（去掉叶子自身——改写后代里有
    // N 自己不算 N 的更新，在 upstream 筛选之前就去掉）的顺序先到先留；先筛 upstream 与
    // 来路闭包，再按 latest_hash 去重，false 行不占去重位
    const rows: Array<{ direction: 'children' | 'siblings'; row: LineageRow }> = [];
    const self = resultByHash.get(leaf.hash);
    if (self !== undefined) {
      rows.push(...self.children.map((row) => ({ direction: 'children' as const, row })));
      rows.push(...self.siblings.map((row) => ({ direction: 'siblings' as const, row })));
    }
    for (const parent of target.nodes.get(leaf.hash)?.origin ?? []) {
      const parentResult = resultByHash.get(parent);
      if (parentResult === undefined) continue;
      for (const row of parentResult.children) {
        if (row.hash === leaf.hash) continue;
        rows.push({ direction: 'siblings', row });
      }
    }
    const seenLatest = new Set<string>();
    // 时间闸只管兄弟类候选；children＝声明边指向叶子的真后继，不吃时间闸（裁决 25b 圆桌定案 D）。
    // 叶子首存时间懒取：有候选行才取、每叶子一次；读不到（null＝未公开的改写叶子）就跳过这条排除
    let leafFirstStored: Date | null | undefined;
    if (rows.length > 0) {
      leafFirstStored = await fetchPopCreatedAt(dataDir, remote, leaf.hash);
    }
    for (const { direction, row } of rows) {
      if (ownLineage.has(row.hash)) continue; // 自己的来路（含自己早先的版本）不是上游更新
      if (target.ownHistory.has(row.hash)) continue; // 自己实践修订史里的行也不是上游更新（裁决 25a）
      if (
        direction === 'siblings' &&
        leafFirstStored !== null &&
        leafFirstStored !== undefined &&
        target.ownOwnerAccount !== null &&
        row.source?.owner === target.ownOwnerAccount &&
        row.created_at !== undefined &&
        !Number.isNaN(Date.parse(row.created_at)) &&
        new Date(row.created_at) < leafFirstStored
      ) {
        continue; // 同主体、早于叶子首存的兄弟类＝自己更早的平行改写（裁决 25b）；跨作者早分支照报
      }
      if (row.upstream !== true) continue; // 只报正源更新；衍生行留给谱系探索
      // 同一步骤、只差接线或来路声明的不算更新（2026-12-19）：行与叶子的 content_hash 相同
      // 即排除；被排除的行不占去重位
      if (leafContentHash !== null && row.content_hash !== undefined && row.content_hash === leafContentHash) continue;
      if (seenLatest.has(row.hash)) continue; // 同一 latest_hash 只报一次（①②优先于③）
      seenLatest.add(row.hash);
      const entry: Record<string, unknown> = {
        leaf_hash: leaf.hash,
        leaf_name: leaf.name,
        direction,
        latest_hash: row.hash,
        latest_name: row.name,
        ...(row.source !== null ? { source: row.source } : {}),
        ...(await interfaceVerdict(dataDir, remote, target, leaf.hash, row.hash, opts.choose, docCache)),
      };
      (direction === 'children' ? successors : siblingHints).push(entry);
    }
  }

  if (successors.length === 0 && siblingHints.length === 0) {
    hint(`no upstream updates (checked ${inputs.length} hash(es))`);
  } else {
    const leafCount = new Set([...successors, ...siblingHints].map((u) => u.leaf_hash)).size;
    hint(
      `${successors.length} successor(s), ${siblingHints.length} sibling hint(s) across ${leafCount} leaf(s) (checked ${inputs.length} hash(es)) — ` +
        'fetch each latest_hash (GET /api/v1/pop/<latest_hash>), paste it over the leaf in the draft, then push',
    );
  }
  printJson({ practice: target.label, action: 'outdated', checked: inputs.length, successors, siblingHints, has_more: hasMore });
  return 0;
}

/** 修订史的节点哈希集合（裁决 25）：逐版取文档收集节点哈希。按 seq 降序封 50 版；stopSeq
 *  给了就只取 ≤ 它的（稿名形按 meta 的 base.seq 圈基准版及更早）。单版取不到就跳过——史集合
 *  是排除用的近似全集，缺一版只是少排除几个哈希，不该拖垮整条命令。 */
const OWN_HISTORY_MAX_REVISIONS = 50;

async function collectHistoryHashes(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  revisions: Array<{ seq: number; root_hash: string }>,
  stopSeq: number | null,
): Promise<Set<string>> {
  const out = new Set<string>();
  const picked = revisions
    .filter((r) => stopSeq === null || r.seq <= stopSeq)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, OWN_HISTORY_MAX_REVISIONS);
  for (const rev of picked) {
    try {
      const fetched = await fetchDirectRevision(dataDir, remote, owner, name, seq, rev.root_hash);
      for (const h of parseDocument(fetched.document).nodeHashes.keys()) out.add(h);
    } catch {
      // 版本读不到（取缔/删除等）：跳过这版，史集合少它一家
    }
  }
  return out;
}

/** 稿名：预检（stageDoc，与 lint/push 共用）算出根哈希与展开树，再拿去查（{hash} 引用
 *  顺路解析；读不到/解析不了的错误原样上抛——与 lint 同一出口）。史集合（裁决 25a）来自
 *  meta 的来源实例：base.seq 给了才圈（按裸哈希拉的稿 seq 缺、圈不了），来源实例读不到就
 *  空集合（维持旧行为）。 */
async function loadDraftTarget(dataDir: string, remote: string, name: string): Promise<TargetDoc> {
  if (!draftExists(dataDir, name)) {
    throw new CliError('E_DRAFT_NOT_FOUND', `no draft named "${name}"`, EXIT.FAILED, undefined, undefined, 'list drafts with practi ls');
  }
  const staged = await stageDoc(draftFile(dataDir, name), dataDir);
  let ownHistory = new Set<string>();
  let ownOwnerAccount: string | null = null;
  try {
    const parsed = parseDocument(staged.expanded);
    const meta = loadDraftMeta(dataDir, name);
    if (meta?.source?.kind === 'instance') {
      ownOwnerAccount = meta.source.owner;
      if (
        meta.source.branch !== undefined &&
        meta.base !== null &&
        typeof meta.base.seq === 'number'
      ) {
      try {
        const view = await fetchDirectInstance(
          dataDir,
          remote,
          meta.source.owner,
          meta.source.name,
          meta.source.seq ?? undefined,
          meta.source.branch,
        );
        if (view.branch_head_hash !== null) {
          ownHistory = await collectHistoryHashes(
            dataDir,
            remote,
            meta.source.owner,
            meta.source.name,
            meta.source.seq ?? undefined,
            view.revisions ?? [],
            meta.base.seq,
          );
        }
      } catch {
        // 来源实例读不到（删除/改名）：史集合留空
      }
      }
    }
    return { label: name, rootHash: parsed.rootHash, nodes: parsed.nodeHashes, ownHistory, ownOwnerAccount };
  } finally {
    staged.dispose();
  }
}

/** <owner>/<name>[@branch]：直读 hub 的支头文档（验根后解析）；裸名先补我的账号名。
 *  史集合（裁决 25）：实例修订列表去掉支头，逐版收集。 */
async function loadAddressTarget(dataDir: string, remote: string, ref: string): Promise<TargetDoc> {
  const parsed = parseCloneRef(ref);
  if (!parsed) {
    throw new UsageError('outdated takes <owner>/<name>[@branch], a draft name, or a full content hash', OUTDATED_USAGE);
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq, parsed.branch);
  const head = view.branch_head_hash;
  if (head === null) {
    throw new CliError('E_LOCAL', `${view.ref} has no revisions yet`, EXIT.FAILED);
  }
  const fetched = await fetchDirectRevision(dataDir, remote, owner, parsed.name, parsed.seq, head);
  const ownHistory = await collectHistoryHashes(
    dataDir,
    remote,
    owner,
    parsed.name,
    parsed.seq,
    (view.revisions ?? []).filter((r) => r.root_hash !== head),
    null,
  );
  return { label: view.ref, ...parsedTarget(fetched.document, head), ownHistory, ownOwnerAccount: owner };
}

/** <hash>：按哈希读（GET /api/v1/pop/<hash> 的 document 字段）；直传端点要全哈希 */
async function loadHashTarget(dataDir: string, remote: string, ref: string): Promise<TargetDoc> {
  const full = normalizeHashRef(ref);
  if (full === null) {
    throw new UsageError(
      'outdated takes <owner>/<name>[@branch], a draft name, or a full content hash — sha256:-prefixed or bare 64-hex OK, short prefixes are not',
      OUTDATED_USAGE,
    );
  }
  const document = await fetchPopDocument(dataDir, remote, full);
  return { label: full, ...parsedTarget(document, full), ownHistory: new Set(), ownOwnerAccount: null };
}

/** 验根＋解析（hub 的应答哈希不符是数据完整性问题，拒绝使用） */
function parsedTarget(document: unknown, expect: string): { rootHash: string; nodes: Map<string, PNode> } {
  const doc = parseDocument(document);
  if (doc.rootHash !== expect) {
    throw new CliError(
      'E_HUB_ERROR',
      `${expect} — hash mismatch: the document the hub returned hashes to ${doc.rootHash} (refusing to use it)`,
      EXIT.FAILED,
    );
  }
  return { rootHash: doc.rootHash, nodes: doc.nodeHashes };
}

/**
 * interface_compatible 三态判定（见上）：取新版文档（按 latest_hash，带缓存），--choose
 * 前缀在新版文档里展开（不属于这棵子树的选择对它跳过；认得出但不是该 choice 的分支是
 * 参数错误，E_NO_SUCH_BRANCH 照抛）。新版沿这份选择聚合后还有没定下的选择 → 该行附
 * choices_needed、interface_compatible 不出现；否则比旧叶子与新叶子的两张推导表。
 */
async function interfaceVerdict(
  dataDir: string,
  remote: string,
  target: TargetDoc,
  leafHash: string,
  latestHash: string,
  chooseArgs: string[] | undefined,
  docCache: Map<string, ParsedDocument>,
): Promise<Record<string, unknown>> {
  let doc = docCache.get(latestHash);
  if (doc === undefined) {
    const document = await fetchPopDocument(dataDir, remote, latestHash);
    doc = parseCandidate(latestHash, document);
    docCache.set(latestHash, doc);
  }

  // 选择按新版文档展开：节点哈希认不出的（属于别的子树）跳过；认得出但分支不对其（分支
  // 哈希认不出，或不是该 choice 的直接子节点）是本地参数错误——抛给 SDK 的 E_NO_SUCH_BRANCH
  const choices: ChoiceSelection[] = [];
  for (const pair of parseChoosePairs(chooseArgs)) {
    const nodeFull = resolveOrNull(doc.nodeHashes, pair.nodeRef);
    if (nodeFull === null) continue;
    choices.push({ nodeHash: nodeFull, branchHash: resolveInMap(doc.nodeHashes, pair.branchRef) });
  }

  // 根用解析后的 rootHash：候选去掉够不着的接线指针后哈希会变（parseCandidate）
  const newView = aggregateView(doc.rootHash, doc.nodeHashes, {
    full: true,
    ...(choices.length > 0 ? { choices } : {}),
  });
  if (newView.choicesNeeded !== undefined) {
    return { choices_needed: newView.choicesNeeded };
  }
  // 旧叶子是 action（无 choice），推导天然与选择无关——不传 choices
  const oldView = aggregateView(leafHash, target.nodes, { full: true });
  const flowKeys = (list: Array<{ name: string; spec?: string }> | undefined): string =>
    (list ?? [])
      .map((d) => `${d.name}\u0000${d.spec ?? ''}`)
      .sort(compareByCodePoint)
      .join('\u0001');
  const compatible =
    flowKeys(oldView.externalInputs) === flowKeys(newView.externalInputs) &&
    flowKeys(oldView.finalOutputs) === flowKeys(newView.finalOutputs);
  return { interface_compatible: compatible };
}

/**
 * 候选新版是上游文档里的一个步骤，单独取回来时它的接线指针（inputs[].from）指向原树里的别的
 * 节点——parseDocument 的自包含检查会拒（E_FLOW_FROM），而带接线的步骤是常态：2026-12-19 之前
 * `outdated` 碰到这种候选整条命令报错退出。这里先把够不着的 from 去掉再解析：单步子树之外没有
 * 供给方，这些输入本来就是对外的（§7：供给方在子树之外的边不算已供给），与旧叶子在原文档里的
 * 推导同口径。完整性另核：取回的节点原样（带 from）的 computeNodeHash 必须等于 latestHash；
 * 算不出哈希的坏文档交回 parseDocument，照旧抛它自己的错。
 */
function parseCandidate(latestHash: string, document: unknown): ParsedDocument {
  let computed: string;
  try {
    computed = computeNodeHash(document as HashableNode);
  } catch {
    return parseDocument(document);
  }
  if (computed !== latestHash) {
    throw new CliError(
      'E_HUB_ERROR',
      `${latestHash} — hash mismatch: the document the hub returned hashes to ${computed} (refusing to use it)`,
      EXIT.FAILED,
    );
  }
  return parseDocument(dropOutsideWiring(document as HashableNode));
}

/** 候选文档之内的节点哈希全集（内联节点现算，{hash} 引用取其值） */
function hashesInside(document: HashableNode): Set<string> {
  const inside = new Set<string>();
  const collect = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const n = node as Record<string, unknown>;
    if (typeof n.hash === 'string' && Object.keys(n).length === 1) {
      inside.add(n.hash);
      return;
    }
    try {
      inside.add(computeNodeHash(node as HashableNode));
    } catch {
      /* 坏节点由后面的 parseDocument 报 */
    }
    if (n.type !== 'action' && Array.isArray(n.children)) for (const c of n.children) collect(c);
  };
  collect(document);
  return inside;
}

/** 去掉够不着的接线指针：候选文档之内找不到 from 指向的节点时删掉该 from，其余原样 */
function dropOutsideWiring(document: HashableNode): HashableNode {
  const inside = hashesInside(document);
  const drop = (item: unknown): unknown => {
    if (typeof item !== 'object' || item === null) return item;
    const f = item as Record<string, unknown>;
    return f.from !== undefined && !inside.has(f.from as string) ? (({ from: _from, ...rest }) => rest)(f) : item;
  };
  const strip = (node: HashableNode): HashableNode => {
    if (node.type === 'action') {
      return { ...node, inputs: (node.inputs ?? []).map((item) => drop(item) as FlowItem) };
    }
    type Child = (typeof node.children)[number];
    const children = (node.children ?? []).map((c) =>
      typeof c === 'object' && c !== null && 'hash' in c && Object.keys(c).length === 1 ? c : (strip(c as HashableNode) as Child),
    );
    return { ...node, children };
  };
  return strip(document);
}

/** resolveInMap 的宽容形态：认不出 → null（调用方决定跳过还是报错） */
function resolveOrNull(nodes: Map<string, PNode>, ref: string): string | null {
  try {
    return resolveInMap(nodes, ref);
  } catch {
    return null;
  }
}
