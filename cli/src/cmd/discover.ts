import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { hasIdentity } from '../cli/identity.js';
import {
  fetchAccountPractices,
  fetchMyCollaborations,
  fetchMyInstances,
  fetchOrgInstances,
  fetchPublicInstances,
  fetchPublicNodes,
  HubUnreachableError,
  type RemoteInstance,
  type RemoteNode,
} from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';

/**
 * hub 发现面（2026-11-25 立，practi 1.0 起是 `practi ls <owner>`／`practi search` 的唯一实现）：
 * 数据真相在 hub——GET /api/v1/instances（我的，owner 全量视角）与
 * GET /api/v1/search/instances（公开，匿名）。两个都是 anywhere 命令。
 * 输出 = 各自的 JSON 对象；给人看的提示走 stderr。
 * 节点面（2026-12-12）：`search --node` 走 GET /api/v1/pop/search?scope=nodes
 * （匿名）——hub 上公开可读的步骤行，带哈希、机审状态与出处；只搜索不浏览。
 * 多词 AND 空结果（2026-12-24）：payload 补 `term_hits`（逐词命中数，来自各次请求
 * 已带回的 total，零额外请求）、stderr 指出哪个词自己就零命中。
 */

const PULL_HINT = 'pull one down with `practi pull <owner>/<name>`';
const LOGIN_NOTE = '(log in with `practi login` to include your own practices)';

/** 行地址一律用 ref：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（clone 的地址） */
const key = (r: RemoteInstance): string => r.ref;

/** 一行的机器形态。hub 给了 fork 三键才写 fork／forked_from／mirror——旧版 hub 不给
 *  （isFork 为 null）就不写，不知道 ≠ 不是 fork；给了 false 照写（确定不是 fork）。
 *  我的实例（owner 视角）恒给三键，所以 ls me 的形状不变。revisions 与 owner_kind
 *  同款“hub 给了才写”（2026-12-16 组织席位：owner_kind＝profile/org；组织实例行可能没有版本数）。
 *  open_issues 同款（2026-12-30，讨论清单的入口）：owner 视角行 hub 给了才写——公开面
 *  （ls <owner>、search 的公开行）的行没有这个键，自然不带 */
function jsonRow(r: RemoteInstance): Record<string, unknown> {
  const row: Record<string, unknown> = {
    owner: r.owner,
    name: r.name,
    ref: r.ref,
    visibility: r.visibility,
    title: r.title,
    description: r.excerpt,
    ...(r.revisions !== null ? { revisions: r.revisions } : {}),
    ...(r.openIssues !== null ? { open_issues: r.openIssues } : {}),
  };
  if (r.isFork !== null) {
    row.fork = r.isFork;
    row.forked_from = r.forkedFrom;
    row.mirror = r.mirror === true;
  }
  row.updated = r.updatedAt;
  if (r.ownerKind !== null) row.owner_kind = r.ownerKind;
  return row;
}

/** 发现面的普通 Error（网络类）→ E_HUB_UNREACHABLE；CliError（HubApiError 等）原样上抛 */
async function reachable<T>(remote: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new HubUnreachableError(`cannot reach ${remote} — is the hub running? (${(e as Error).message})`);
  }
}

export interface LsRemoteOpts {
  dataDir?: string;
}

/** practi ls me（＝我的实例清单，owner 全量视角）：我在 hub 上的全部实践（私密/公开），按最近更新排 */
export async function runLsRemote(opts: LsRemoteOpts): Promise<number> {
  const home = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const rows = await reachable(remote, () => fetchMyInstances(home, remote));
  if (rows.length === 0) {
    hint('no practices on the hub yet — `practi new <name>` starts a draft, `practi push <name>` creates one');
  }
  printJson(rows.map(jsonRow));
  return 0;
}

export interface LsRemoteAccountOpts {
  dataDir?: string;
  owner: string;
}

/** practi ls <owner>：某个账号的公开实践（匿名可读，不需要登录）。账号查无且已登录
 *  时再问组织（GET /api/v1/orgs/<owner>/instances 要登录；2026-12-16 组织席位）——坐标
 *  owner/name 对账号与组织通用，组织行的 owner_kind 是 "org"；两条都查无才报查无。未登录
 *  查无时 hint 点明组织要登录。owner 是我自己的账号名时列自己的，另走 runLsRemote */
export async function runLsRemoteAccount(opts: LsRemoteAccountOpts): Promise<number> {
  const remote = hubUrl();
  const rows = await reachable(remote, () => fetchAccountPractices(remote, opts.owner));
  if (rows !== null) {
    if (rows.length === 0) {
      hint(`${opts.owner} has no public practices on the hub`);
    }
    printJson(
      rows.map((r) => ({
        owner: r.owner,
        name: r.name,
        title: r.title,
        description: r.description,
        updated: r.updated,
        ...(r.isFork !== null ? { fork: r.isFork, forked_from: r.forkedFrom, mirror: r.mirror === true } : {}),
        owner_kind: 'profile',
      }))
    );
    return 0;
  }
  // 账号查无：组织实例接口要登录——未登录到此为止（hint 点明组织），已登录再问组织。
  // 报错说“账号或组织”：这个坐标两边都查过了
  const home = opts.dataDir ?? defaultDataDir();
  if (!hasIdentity(home)) {
    throw new CliError(
      'E_NOT_FOUND',
      `no account or organization named "${opts.owner}" on the hub`,
      EXIT.FAILED,
      undefined,
      undefined,
      `if "${opts.owner}" is an organization, listing its practices needs a sign-in — run \`practi login\` first`,
    );
  }
  const orgRows = await reachable(remote, () => fetchOrgInstances(home, remote, opts.owner));
  if (orgRows === null) {
    throw new CliError('E_NOT_FOUND', `no account or organization named "${opts.owner}" on the hub`, EXIT.FAILED);
  }
  if (orgRows.length === 0) {
    hint(`${opts.owner} has no practices on the hub`);
  }
  printJson(orgRows.map(jsonRow));
  return 0;
}

export interface LsSharedOpts {
  dataDir?: string;
}

/** practi ls --shared：我协作的实例（GET /api/auth/me 的 collaborations，2026-12-16 组织席位）。
 *  不逐个再取详情；按 ref 排序；行形状 { ref, owner, name, role, owner_kind }（role 与
 *  owner_kind 照 hub，缺了给 null）。未登录在 authedFetch 的身份解析处拦下（退出 2）。 */
export async function runLsShared(opts: LsSharedOpts): Promise<number> {
  const home = opts.dataDir ?? defaultDataDir();
  const rows = await reachable(hubUrl(), () => fetchMyCollaborations(home));
  if (rows.length === 0) {
    hint('no collaborations — instances you are a member of (organizations included) show up here');
  }
  printJson({
    results: rows
      .slice()
      .sort((a, b) => a.ref.localeCompare(b.ref))
      .map((r) => ({ ref: r.ref, owner: r.owner, name: r.name, role: r.role, owner_kind: r.ownerKind })),
  });
  return 0;
}

/** 检索空结果（多词 AND）时的逐词命中数行：每词 `"词 总数"`，逗号加空格分隔。capped 面
 *  （节点面）的 total 被 hub 封顶（上限 50），total >= 50 显示 `50+`；实践面是精确数，照数显示 */
function termHitsHint(hits: { term: string; total: number }[], capped: boolean): string {
  const parts = hits.map((h) => `"${h.term}" ${capped && h.total >= 50 ? '50+' : String(h.total)}`);
  return `  hits per word: ${parts.join(', ')} — a word with 0 hits matched nothing on its own; drop it or try another word first`;
}

export interface SearchRemoteOpts {
  dataDir?: string;
  /** 查询词；多词 = AND，全空 = 浏览最近更新的公开实践 */
  positional: string[];
  limit: number;
  /** --node：改搜 hub 上公开可读的步骤（节点）行，不并入「我的」 */
  node?: boolean;
}

/** practi search [query...]：公开实践（hub 排名）+ 我自己的（按名字/描述匹配，排前面）。
 *  多词 AND 空结果时 payload 补 term_hits（逐词命中数）、stderr 指出哪个词自己就零命中 */
export async function runSearchRemote(opts: SearchRemoteOpts): Promise<number> {
  const home = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const terms = opts.positional.join(' ').split(/\s+/).filter((t) => t !== '');
  // 节点面（--node）：没给词在本地就拦下（零请求），给了词走专门的节点检索
  if (opts.node === true) return runSearchNodes(opts, terms);
  const browse = terms.length === 0;

  // 多词 = AND：hub 的词法检索按整串匹配（「部署 阿里云」要求这五个字连着出现），所以拆词
  // 各查一次，再按 owner/name 取交集，保留首词的排名序。每词最多取 hub 给的 50 条，常见词
  // 超出的部分不进交集（当前库量下够用）。
  const hits = new Map<string, RemoteInstance>();
  let publicTotal = 0;
  // 逐词命中数（检索面才有；browse 不查词不记）：应答本来就带 total，记下来空结果时用，零额外请求
  const termHits: { term: string; total: number }[] = [];
  for (const [i, term] of (browse ? [''] : terms).entries()) {
    const page = await reachable(remote, () => fetchPublicInstances(remote, term, browse ? opts.limit : 50));
    if (page === null) {
      // 旧版 hub 没有这个端点
      throw new CliError('E_HUB_UNSUPPORTED', 'this hub cannot list or search its practices yet — it needs practihub v0.2.22 or later', EXIT.FAILED);
    }
    if (!browse) termHits.push({ term, total: page.total });
    if (i === 0) {
      for (const r of page.results) hits.set(key(r), r);
      publicTotal = page.total;
    } else {
      const seen = new Set(page.results.map(key));
      for (const k of hits.keys()) if (!seen.has(k)) hits.delete(k);
    }
  }

  // 我的：登录后按名字/描述过滤（hub 的检索面只有公开头，私密的只能这样找）。
  // 与公开命中重叠的（我自己已公开的）只列在「mine」里，带上可见性。
  let mine: RemoteInstance[] = [];
  const signedIn = hasIdentity(home);
  if (signedIn && !browse) {
    try {
      const all = await fetchMyInstances(home, remote);
      mine = all.filter((r) => {
        const haystack = `${r.name} ${r.title ?? ''} ${r.excerpt ?? ''}`.toLowerCase();
        return terms.every((t) => haystack.includes(t.toLowerCase()));
      });
    } catch (e) {
      // 公开结果仍然有价值：不因登录态失效让整条命令失败
      console.error(`warning: your own practices were not searched — ${(e as Error).message}`);
    }
  }
  const mineKeys = new Set(mine.map(key));
  const mineShown = mine.slice(0, opts.limit);
  const pubShown = [...hits.values()].filter((r) => !mineKeys.has(key(r))).slice(0, opts.limit);

  const payload = {
    query: terms.join(' '),
    mode: browse ? 'browse' : 'search',
    results: [...mineShown.map((r) => ({ ...jsonRow(r), mine: true })), ...pubShown.map((r) => ({ ...jsonRow(r), mine: false }))],
    public_total: browse ? publicTotal : hits.size,
    // 多词 AND 空结果才带逐词命中数——非空（含 browse）的输出形状一个字节都不变
    ...(mineShown.length === 0 && pubShown.length === 0 && termHits.length > 1 ? { term_hits: termHits } : {}),
  };

  // 给人看的段头、页脚与无命中措辞建议走 stderr
  if (browse) {
    if (pubShown.length === 0) {
      hint('no public practices on the hub yet');
    } else {
      hint('public practices on the hub, newest first');
      const more = publicTotal > pubShown.length ? ` (${publicTotal} in total)` : '';
      hint(`${pubShown.length} shown${more} — ${PULL_HINT}; your own: \`practi ls me\``);
    }
  } else if (mineShown.length === 0 && pubShown.length === 0) {
    hint(`no practices on the hub match "${terms.join(' ')}"`);
    hint('  the hub search matches wording — try fewer or different words');
    // 多词时补一行逐词命中数（实践面的 total 是精确数，不封顶），插在登录提示之前
    if (termHits.length > 1) hint(termHitsHint(termHits, false));
    if (!signedIn) hint(`  ${LOGIN_NOTE}`);
  } else {
    // 命中数数的是总命中（我的 + 公开的），不是显示出来的条数——被 --limit 截断时明说还剩多少没显示
    const pubTotal = [...hits.values()].filter((r) => !mineKeys.has(key(r))).length;
    const total = mine.length + pubTotal;
    const shown = mineShown.length + pubShown.length;
    const matched =
      total === shown
        ? `${shown} matched — ${PULL_HINT}`
        : `${total} matched, ${shown} shown — raise --limit to list the rest — ${PULL_HINT}`;
    hint(matched);
    if (!signedIn) hint(LOGIN_NOTE);
  }
  printJson(payload);
  return 0;
}

/** 节点行的机器形态（键名与顺序照 docs/output-contract.md 第四节）。outcomes 是照做结果两个数
 *  （契约第 4 节，排在 origin_count 之后）：hub 行里有才写——旧版 hub 不给这个键就不写，
 *  不补零；匿名请求，没有 mine */
function nodeRow(r: RemoteNode): Record<string, unknown> {
  return {
    node_hash: r.nodeHash,
    type: r.type,
    name: r.name,
    description: r.description,
    review_result: r.reviewResult,
    ref_count: r.refCount,
    author_ref_count: r.authorRefCount,
    origin_count: r.originCount,
    ...(r.outcomes !== undefined ? { outcomes: r.outcomes } : {}),
    root_hash: r.rootHash,
    source:
      r.source === null
        ? null
        : { owner: r.source.owner, name: r.source.name, ref: r.source.ref, published_at: r.source.publishedAt },
    created: r.createdAt,
  };
}

/** practi search --node <query...>：hub 上公开可读的步骤（节点）行。与另一种模式
 *  同一组键（results 恒为 []、public_total 恒为 0——读 results 的既有消费者不会拿到 undefined），
 *  节点行只进 node_results；不并入「我的」（没有「我的节点」这一面），不读登录态。
 *  多词 AND 空结果时 payload 补 term_hits、stderr 指出哪个词自己就零命中。 */
async function runSearchNodes(opts: SearchRemoteOpts, terms: string[]): Promise<number> {
  if (terms.length === 0) {
    // 节点面只搜索不浏览（hub 对空 q 回 400 E_SCHEMA）——没给词本地直接拦下，零请求
    throw new UsageError(
      '--node takes a query: it searches the hub for reusable steps, it does not browse',
      'search --node <query...> [--limit N] [--json]',
    );
  }
  const remote = hubUrl();
  // 多词 = AND，与文档面同款：每个词各发一次检索（hub 按整串匹配），按 nodeHash 取交集，
  // 保留首词的返回顺序。客户端不重排——服务端的排序（相关性 → 已审优先 → 被包含次数 →
  // 登记时间）就是信号，重排会把口径藏进 CLI。
  const hits = new Map<string, RemoteNode>();
  // 逐词命中数：应答本来就带 total（hub 封顶 50 的行数），记下来空结果时用，零额外请求
  const termHits: { term: string; total: number }[] = [];
  for (const [i, term] of terms.entries()) {
    const page = await reachable(remote, () => fetchPublicNodes(remote, term, 50));
    if (page === null) {
      // 旧版 hub 不认识 scope=nodes（400 E_SCHEMA）
      throw new CliError('E_HUB_UNSUPPORTED', 'this hub cannot search its steps yet — it needs practihub v0.2.61 or later', EXIT.FAILED);
    }
    termHits.push({ term, total: page.total });
    if (i === 0) {
      for (const r of page.results) hits.set(r.nodeHash, r);
    } else {
      const seen = new Set(page.results.map((r) => r.nodeHash));
      for (const k of hits.keys()) if (!seen.has(k)) hits.delete(k);
    }
  }
  const shown = [...hits.values()].slice(0, opts.limit);
  const payload = {
    query: terms.join(' '),
    mode: 'nodes',
    results: [] as unknown[],
    public_total: 0,
    node_results: shown.map(nodeRow),
    total: hits.size,
    // 多词 AND 空结果才带逐词命中数（JSON 里写 hub 给的原数，不封顶）——非空的输出形状一个字节都不变
    ...(hits.size === 0 && termHits.length > 1 ? { term_hits: termHits } : {}),
  };
  // 给人看的命中数与无命中措辞建议走 stderr。取字节：hub 的按哈希读是匿名接口，登录了走
  // `practi api`，没登录就随便什么 HTTP 客户端直接 GET（`practi api` 走带凭据的通道，未登录不可用）
  if (shown.length === 0) {
    hint(`no steps on the hub match "${terms.join(' ')}"`);
    hint('  the hub search matches wording — try fewer or different words');
    // 多词时补一行逐词命中数（total >= 50 显示 50+——节点面的 total 是封顶后的行数）
    if (termHits.length > 1) hint(termHitsHint(termHits, true));
  } else {
    // 命中数数的是总命中，不是显示出来的条数——被 --limit 截断时明说还剩多少没显示
    const matched =
      hits.size === shown.length
        ? `${shown.length} matched (steps on the hub)`
        : `${hits.size} matched, ${shown.length} shown — raise --limit to list the rest (steps on the hub)`;
    hint(
      `${matched} — read one at GET /api/v1/pop/<node_hash>` +
        ' (signed in: `practi api GET /api/v1/pop/<node_hash>`) and paste it in verbatim'
    );
  }
  printJson(payload);
  return 0;
}
