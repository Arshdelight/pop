import {
  aggregateView,
  compareByCodePoint,
  loadWorkspace,
  parseDocument,
  type ChoiceSelection,
  type PNode,
  type ParsedDocument,
} from '@arshdelight/pop-sdk';
import { chainHead, resolveRepo } from '../practice.js';
import { shortHash } from '../render.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import {
  checkLineage,
  fetchDirectInstance,
  fetchDirectRevision,
  fetchPopDocument,
  normalizeHashRef,
  type LineageCheckResult,
  type LineageRow,
} from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { parseCloneRef } from './clone.js';
import { parseChoosePairs, resolveInMap } from './show.js';

export interface OutdatedOpts {
  positional: string[];
  /** --choose <选择节点哈希>:<分支哈希>（可重复）：接口比较沿同一份选择推导（新版子树） */
  choose?: string[];
  dir?: string;
  dataDir?: string;
}

const OUTDATED_USAGE = 'outdated [<owner>/<name>[@branch] | <hash>] [--choose <node-hash>:<branch-hash>…]';

/** 待检文档（叶子全集的出处）：本地 head、hub 地址头或按哈希读回的文档 */
interface TargetDoc {
  /** 结果对象 practice 键的标签：本地/地址是 <owner>/<name>（未推=裸名），哈希形是哈希 */
  label: string;
  rootHash: string;
  nodes: Map<string, PNode>;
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
 * practi outdated [<owner>/<name>[@branch] | <hash>]：上游更新发现（POP 3.0.0 §9.1）。
 *
 * 取文档的叶子哈希全集＋各叶子 origin 里的父哈希（去重，每批最多 50）调
 * POST /api/v1/pop/lineage/check；只把真实叶子产出的 upstream=true 行写进 updates——
 * direction 由所在数组映射（children＝原样引用的叶子有了新版，siblings＝改写叶子的
 * 上游对同一个父亲又发了新版），父哈希只作输入、不产 updates。
 *
 * interface_compatible 是提示不是硬闸，三态：客户端比旧叶子与新叶子各自的推导集
 * （externalInputs/finalOutputs 的 (name, spec) 集合）逐字全等 ⇒ true，不等 ⇒ false；
 * 新版含没被 --choose 覆盖的选择节点时无法自动判定 ⇒ 键不出现、该行附 choices_needed。
 * 比较两侧传同一组 --choose（前缀在各新版文档里展开；不属于某棵子树的选择对它跳过）。
 *
 * stdout 恰一个 JSON：{ practice, action: "outdated", checked, updates, has_more }；
 * 无更新 updates=[]、退出 0；hub 没有检测接口 → E_HUB_UNSUPPORTED（hint 写最低版本）。
 */
export async function runOutdated(opts: OutdatedOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const ref = opts.positional[0];

  let target: TargetDoc;
  if (ref === undefined) {
    target = loadLocalTarget(opts.dir);
  } else if (ref.includes('/')) {
    target = await loadAddressTarget(dataDir, remote, ref);
  } else {
    target = await loadHashTarget(dataDir, remote, ref);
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

  const leafNames = new Map(leaves.map((l) => [l.hash, l.name]));
  const updates: Record<string, unknown>[] = [];
  let hasMore = false;
  const docCache = new Map<string, ParsedDocument>();
  for (const r of results) {
    hasMore = hasMore || r.childrenHasMore || r.siblingsHasMore;
    if (!leafNames.has(r.hash)) continue; // 父哈希只作输入，不产 updates
    const leafName = leafNames.get(r.hash)!;
    const rows: Array<{ direction: 'children' | 'siblings'; row: LineageRow }> = [
      ...r.children.map((row) => ({ direction: 'children' as const, row })),
      ...r.siblings.map((row) => ({ direction: 'siblings' as const, row })),
    ];
    for (const { direction, row } of rows) {
      if (row.upstream !== true) continue; // 只报正源更新；衍生行留给谱系探索
      const entry: Record<string, unknown> = {
        leaf_hash: r.hash,
        leaf_name: leafName,
        direction,
        latest_hash: row.hash,
        latest_name: row.name,
        ...(row.source !== null ? { source: row.source } : {}),
        ...(await interfaceVerdict(dataDir, remote, target, r.hash, row.hash, opts.choose, docCache)),
      };
      updates.push(entry);
    }
  }

  if (updates.length === 0) {
    hint(`no upstream updates (checked ${inputs.length} hash(es))`);
  } else {
    const leafCount = new Set(updates.map((u) => u.leaf_hash)).size;
    hint(
      `${leafCount} leaf(s) have upstream updates (checked ${inputs.length} hash(es)) — ` +
        'fetch each latest_hash (GET /api/v1/pop/<latest_hash>) and replace the leaf verbatim, then `practi commit` (origin is written automatically) and push',
    );
  }
  printJson({ practice: target.label, action: 'outdated', checked: inputs.length, updates, has_more: hasMore });
  return 0;
}

/** 无参：当前实践文件夹的 head（不碰网络——池里就是全部节点） */
function loadLocalTarget(dir: string | undefined): TargetDoc {
  const repo = resolveRepo({ dir, verb: 'outdated' });
  if (repo === null) {
    throw new CliError(
      'E_LOCAL',
      'outdated with no argument works inside a practice folder — cd into one, or pass <owner>/<name>[@branch] / <hash>',
      EXIT.FAILED,
    );
  }
  const head = chainHead(repo.chain);
  if (head === null) {
    throw new CliError('E_LOCAL', `"${repo.chain.name}" has no revisions yet — commit first`, EXIT.FAILED);
  }
  const ws = loadWorkspace(repo.poolDir);
  if (!ws.nodes.has(head)) {
    throw new CliError('E_LOCAL', `head revision ${shortHash(head)} not found in the pool — run \`practi pull\` or re-clone`, EXIT.FAILED);
  }
  return { label: repo.chain.owner === null ? repo.chain.name : `${repo.chain.owner}/${repo.chain.name}`, rootHash: head, nodes: ws.nodes };
}

/** <owner>/<name>[@branch]：直读 hub 的支头文档（验根后解析） */
async function loadAddressTarget(dataDir: string, remote: string, ref: string): Promise<TargetDoc> {
  const parsed = parseCloneRef(ref);
  if (!parsed || parsed.owner === undefined) {
    throw new UsageError('a hub practice needs its owner — `practi outdated <owner>/<name>[@branch]`', OUTDATED_USAGE);
  }
  const view = await fetchDirectInstance(dataDir, remote, parsed.owner, parsed.name, parsed.seq, parsed.branch);
  const head = view.branch_head_hash;
  if (head === null) {
    throw new CliError('E_LOCAL', `${view.ref} has no revisions yet`, EXIT.FAILED);
  }
  const fetched = await fetchDirectRevision(dataDir, remote, parsed.owner, parsed.name, parsed.seq, head);
  return { label: view.ref, ...parsedTarget(fetched.document, head) };
}

/** <hash>：按哈希读（GET /api/v1/pop/<hash> 的 document 字段）；直传端点要全哈希 */
async function loadHashTarget(dataDir: string, remote: string, ref: string): Promise<TargetDoc> {
  const full = normalizeHashRef(ref);
  if (full === null) {
    throw new UsageError(
      'outdated takes <owner>/<name>[@branch] or a full content hash — sha256:-prefixed or bare 64-hex OK, short prefixes are not',
      OUTDATED_USAGE,
    );
  }
  const document = await fetchPopDocument(dataDir, remote, full);
  return { label: full, ...parsedTarget(document, full) };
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
    doc = parseDocument(document);
    if (doc.rootHash !== latestHash) {
      throw new CliError(
        'E_HUB_ERROR',
        `${latestHash} — hash mismatch: the document the hub returned hashes to ${doc.rootHash} (refusing to use it)`,
        EXIT.FAILED,
      );
    }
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

  const newView = aggregateView(latestHash, doc.nodeHashes, {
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

/** resolveInMap 的宽容形态：认不出 → null（调用方决定跳过还是报错） */
function resolveOrNull(nodes: Map<string, PNode>, ref: string): string | null {
  try {
    return resolveInMap(nodes, ref);
  } catch {
    return null;
  }
}
