import {
  PracticeError,
  aggregateView,
  exportSubtree,
  parseDocument,
  type ChoiceSelection,
  type PNode,
  type ParsedDocument,
} from '@arshdelight/pop-sdk';
import { shortHash } from '../render.js';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hubUrl } from '../cli/hub.js';
import {
  fetchDirectInstance,
  fetchDirectRevision,
  fetchMyUsername,
  grantedScopes,
  normalizeHashRef,
  outcomesSummary,
  readFailure,
  readFetch,
  type ReadReply,
} from '../client.js';
import { parseCloneRef } from '../ref.js';

export interface ShowOpts {
  /** 位置参数：<owner>/<name>[@branch]、anonymous/<名>/<seq>、完整哈希、裸 <name>＝我自己的实例 */
  hash: string;
  doc: boolean;
  /** --rev <hash|vN>：只对实例地址有意义（哈希源已钉死那一版） */
  rev?: string;
  /** --choose <选择节点哈希>:<分支哈希>（可重复，POP 3.0.0 §7 选择相对推导）：两张表
   *  只沿所选分支聚合；哈希接受 ≥4 位 hex 前缀，展开成全哈希后传 SDK */
  choose?: string[];
  /** 配置家（读凭据） */
  dataDir?: string;
}

/** `--choose <a>:<b>` 的单侧哈希文法（sha256: 前缀可选，≥4 位 hex） */
const CHOOSE_SIDE = '(?:sha256:)?[0-9a-f]{4,64}';
const CHOOSE_RE = new RegExp(`^(${CHOOSE_SIDE}):(${CHOOSE_SIDE})$`);

const SHOW_USAGE =
  'show <owner>/<name>[@branch] [--rev <hash|vN>] [--doc] [--choose <node-hash>:<branch-hash>…]   |   practi show anonymous/<name>/<seq> …   |   practi show <hash> [--doc]   |   practi show <name>   (one of your own)';

/** 文档根带 `wip`（POP 3.1.0，作者标明未完成）时 stderr 的那一行（两条源共用） */
const WIP_NOTE = '未完成：作者标明这篇还没做完，不进检索';

/**
 * --choose 的语法层（outdated 复用）：拆成节点哈希引用与分支哈希引用，文法不对抛
 * UsageError（用法错，退出 64）。展开成全哈希由调用方做（show 对文档解析产物展开；
 * outdated 对每个新版文档各展开一份、认不出的选择按「不属于这棵子树」跳过）。
 */
export function parseChoosePairs(args: string[] | string | undefined): Array<{ nodeRef: string; branchRef: string }> {
  // parseArgs 对单次出现的 string 选项回字符串（可重复给时才是数组）——统一成数组再走
  const list = args === undefined ? [] : Array.isArray(args) ? args : [args];
  if (list.length === 0) return [];
  const out: Array<{ nodeRef: string; branchRef: string }> = [];
  for (const arg of list) {
    const m = CHOOSE_RE.exec(arg);
    if (m === null) {
      throw new UsageError(
        `--choose expects <node-hash>:<branch-hash> (two node hashes joined by ":"), got "${arg}"`,
        'show <ref> [--choose <node-hash>:<branch-hash> …]   (repeatable; hash prefixes ≥4 hex OK)',
      );
    }
    out.push({ nodeRef: m[1]!, branchRef: m[2]! });
  }
  return out;
}

/**
 * 解析 --choose 参数为 SDK 的选择数组。展开用的节点集由调用方给（hub 文档解析产物）；
 * 同一节点哈希的 4 位前缀必须唯一命中，否则 E_AMBIGUOUS / E_NOT_FOUND。
 */
export function parseChooseArgs(
  args: string[] | undefined,
  resolve: (ref: string) => string,
): ChoiceSelection[] | undefined {
  const pairs = parseChoosePairs(args);
  if (pairs.length === 0) return undefined;
  return pairs.map((p) => ({ nodeHash: resolve(p.nodeRef), branchHash: resolve(p.branchRef) }));
}

/** 前缀在给定节点集里展开（show 与 outdated 共用；与 SDK resolveNodeRef 同规） */
export function resolveInMap(nodes: Map<string, PNode>, ref: string): string {
  const hex = ref.replace(/^sha256:/i, '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(hex)) {
    const full = `sha256:${hex}`;
    if (nodes.has(full)) return full;
  } else if (/^[0-9a-f]{4,63}$/.test(hex)) {
    const hits = [...nodes.keys()].filter((h) => h.slice('sha256:'.length).startsWith(hex));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new PracticeError('E_AMBIGUOUS', `hash prefix "${ref}" matches ${hits.length} nodes`, {
        hint: `lengthen the prefix: ${hits.slice(0, 5).join(', ')}`,
      });
    }
  }
  throw new PracticeError('E_NOT_FOUND', `node "${ref}" does not exist in this document`);
}

/**
 * practi show <ref>（practi 1.0，规格 2.8）：只读 hub。ref 收实例地址
 * （<owner>/<name>[@branch]、匿名三段）、完整哈希、或裸 <name>＝我自己的实例（owner 补
 * 当前账号名；未登录按未登录出口走）。默认显示支头，--rev 取 vN／指定哈希；--doc 给文档
 * 形态（作者侧往返通道）。哈希纪律：hub 回来的文档先 parseDocument 验根（根必须等于应答
 * 里的 root_hash，应答没带才等于请求的哈希），名实不符拒绝渲染——渲染走纯函数，不落
 * workspace。
 */
export async function runShow(opts: ShowOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 哈希源最先认（64 位小写 hex，sha256: 前缀可省）；--rev 对哈希源无意义
  const hashRef = normalizeHashRef(opts.hash);
  if (hashRef !== null) {
    if (opts.rev !== undefined) {
      throw new UsageError('--rev does not combine with a hash ref — show <hash> already pins the revision', SHOW_USAGE);
    }
    return showHash(dataDir, hashRef, opts);
  }
  const parsed = parseCloneRef(opts.hash);
  if (parsed === null) {
    throw new UsageError(
      'show takes <owner>/<name>[@branch], anonymous/<name>/<seq>, a full document hash, or a bare <name> of your own',
      SHOW_USAGE,
    );
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, hubUrl()));
  return showAddress(dataDir, owner, parsed, opts);
}

/** 实例地址源：取实例视图定位支头（或 --rev 指定的版本），再取修订渲染 */
async function showAddress(
  dataDir: string,
  owner: string,
  parsed: NonNullable<ReturnType<typeof parseCloneRef>>,
  opts: ShowOpts,
): Promise<number> {
  const remote = hubUrl();
  const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq, parsed.branch);

  // 定位要显示的修订：--rev（vN / 完整哈希 / 前缀）或支头
  let hash: string | null = null;
  let rev: { seq: number; root_hash: string; parent_hash: string | null; message: string; created_at: string; status: string } | null = null;
  if (opts.rev !== undefined) {
    const vm = /^v(\d+)$/i.exec(opts.rev.trim());
    if (vm) {
      const seq = Number(vm[1]);
      rev = view.revisions.find((r) => r.seq === seq) ?? null;
      if (rev === null) {
        throw new CliError('E_LOCAL', `no revision v${seq} on ${view.ref} (this branch has ${view.revisions.length})`, EXIT.FAILED);
      }
      hash = rev.root_hash;
    } else {
      const full = normalizeHashRef(opts.rev);
      if (full !== null) {
        // 完整哈希直接取：在不在支的可见列表里由 hub 说了算（非 owner 的列表只有已公开版本）
        hash = full;
        rev = view.revisions.find((r) => r.root_hash === full) ?? null;
      } else {
        const hex = opts.rev.replace(/^sha256:/i, '').toLowerCase();
        const hits = view.revisions.filter((r) => r.root_hash.startsWith(`sha256:${hex}`));
        if (hits.length > 1) {
          throw new CliError('E_LOCAL', `--rev ${opts.rev} is ambiguous — ${hits.length} revisions share this prefix (give more characters)`, EXIT.FAILED);
        }
        rev = hits[0] ?? null;
        if (rev === null) {
          throw new CliError('E_LOCAL', `no revision matching "${opts.rev}" on ${view.ref}`, EXIT.FAILED);
        }
        hash = rev.root_hash;
      }
    }
  } else {
    hash = view.branch_head_hash;
    if (hash === null) {
      throw new CliError('E_LOCAL', `${view.ref} has no revisions yet`, EXIT.FAILED);
    }
    rev = view.revisions.find((r) => r.root_hash === hash) ?? null;
  }

  const fetched = await fetchDirectRevision(dataDir, remote, owner, parsed.name, parsed.seq, hash, { withSource: true });
  const doc = parseDocument(fetched.document);
  if (doc.rootHash !== hash) {
    // hub 回来的文档名实不符：数据完整性问题，拒绝渲染（算 hub 的应答不可用，不是本地状态问题）
    throw new CliError('E_HUB_ERROR', `${hash} — hash mismatch: the document the hub returned hashes to ${doc.rootHash} (refusing to render)`, EXIT.FAILED);
  }
  if (doc.root.type === 'practice' && doc.root.wip === true) hint(WIP_NOTE);

  if (opts.doc) {
      // 支头说明它是头、旧版说明它不是——想在它上面改，正路是 pull 成工作稿（stdout 保持纯 JSON）
      if (rev !== null) {
        if (hash === view.branch_head_hash) {
          hint(`note: this is v${rev.seq}, the branch head (${shortHash(hash)}) — to build on it, practi pull ${view.ref}@${view.branch}`);
        } else {
          hint(`note: this is v${rev.seq}, not the branch head (head: v${view.revisions[0]?.seq}) — to build on it, practi pull ${view.ref}@${view.branch} --rev v${rev.seq}`);
        }
      }
    printJson(exportSubtree(doc.root, doc.nodeHashes));
    return 0;
  }
  const choices = parseChooseArgs(opts.choose, (ref) => resolveInMap(doc.nodeHashes, ref));
  // 出处（hub 的 source 登记）与照做结果汇总原样并入视图对象；没有就 null
  return printNodeView(hash, doc.nodeHashes, { source: fetched.source, outcomes: fetched.outcomes, choices });
}

/** 哈希源：GET /api/v1/pop/<哈希>（readFetch：没登录读公开节点；验根对照应答的 root_hash，缺省才对照请求值） */
async function showHash(dataDir: string, hash: string, opts: ShowOpts): Promise<number> {
  const res: ReadReply = await readFetch(dataDir, hubUrl(), `/api/v1/pop/${encodeURIComponent(hash)}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw readFailure(res, body, grantedScopes(dataDir));
  }
  if (body.document === undefined || body.document === null) {
    throw new CliError('E_HUB_ERROR', `${hash} — response missing document`, EXIT.FAILED);
  }
  const expected = typeof body.root_hash === 'string' && body.root_hash !== '' ? body.root_hash : hash;
  const doc = parseDocument(body.document);
  if (doc.rootHash !== expected) {
    throw new CliError('E_HUB_ERROR', `${hash} — hash mismatch: the document the hub returned hashes to ${doc.rootHash} (refusing to render)`, EXIT.FAILED);
  }
  if (doc.root.type === 'practice' && doc.root.wip === true) hint(WIP_NOTE);
  if (opts.doc) {
    // 哈希源不知道它是不是某支的头——不打支头提示
    printJson(exportSubtree(doc.root, doc.nodeHashes));
    return 0;
  }
  const choices = parseChooseArgs(opts.choose, (ref) => resolveInMap(doc.nodeHashes, ref));
  return printNodeView(expected, doc.nodeHashes, { choices, outcomes: outcomesSummary(body.outcomes) });
}

/** 本地与远程共用的机器视图出口：aggregateView 的 full StandardView，stdout 只此一个
 *  JSON 值。extra 只由实例地址源给（出处 source）；outcomes 是照做结果汇总（契约第 4 节，
 *  两条源都带 `outcomes=1` 读——旧 hub 没有这个键、或两个数不齐时为 null，整个不写），排在
 *  source 之后；choices 是 --choose 的选择（POP 3.0.0 §7：两张表相对选择推导，没选完时两表
 *  缺省、choicesNeeded 列出待选，stderr 一行提醒）。 */
function printNodeView(
  hash: string,
  nodes: Map<string, PNode>,
  extra?: { source?: unknown; outcomes?: unknown; choices?: ChoiceSelection[] },
): number {
  // full：机器视图带每步正文，AI 一次读全免逐哈希往返
  const view = aggregateView(hash, nodes, { full: true, ...(extra?.choices !== undefined ? { choices: extra.choices } : {}) });
  if (view.choicesNeeded !== undefined) {
    hint(`${view.choicesNeeded.length} choice(s) still undecided — rerun with --choose <node-hash>:<branch-hash> (repeatable; see choicesNeeded)`);
  }
  printJson({
    ...view,
    ...(extra?.source !== undefined ? { source: extra.source } : {}),
    ...(extra?.outcomes !== undefined && extra.outcomes !== null ? { outcomes: extra.outcomes } : {}),
  });
  return 0;
}
