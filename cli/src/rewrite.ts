import { authedFetch, fetchDirectInstance, grantedScopes, hubRefPath } from './client.js';
import { CliError, EXIT, hubFailure } from './cli/errors.js';
import { hubUrl } from './cli/hub.js';

/**
 * 历史改写的统一做法（practi 1.0 第 3a 步，规格 10.1）：hub 的 `?force=1` 是**整实例重建**——
 * 事务里删掉该实例的全部修订行按 `commits` 重建（seq 服务端按链序重排 1..n），支表里缺席的
 * 非默认支被删、缺席的默认支挪到新链头（hub 仓 instances.ts 的 forceRewriteBranch）。
 * 所以任何历史改写（push --amend／--force，第 3b 步的 history）都要先在客户端拼出**整张**
 * 实例的新链与支表。规则一句话：一个版本只有再没有任一支够得着它时才丢。
 * planRewrite 负责算（权限、断链的本地预检——零写请求就能拒），sendRewrite 负责复查支头
 * 并发送；准备期间头被人动了 → E_HEAD_MOVED。失败一律 throw（统一错误出口）。
 */

/** force 请求体里的一行提交（root/parent/message；seq 由服务端按链序重排，客户端不报） */
export interface CommitRow {
  root_hash: string;
  parent_hash: string | null;
  message: string;
}

/** 改写目标：实例坐标＋可选支名（缺省＝默认支）；匿名实例带 seq */
export interface RewriteTarget {
  owner: string;
  name: string;
  seq?: number;
  branch?: string;
}

export interface RewritePlan {
  /** <owner>/<name>（视图应答的现用名） */
  practice: string;
  /** 目标支（target.branch ?? 默认支） */
  branch: string;
  /** 改写前目标支的头（发送前复查用） */
  old_head: string | null;
  /** 改写后实例上留存的全部版本（目标支新链在先，其余支的历史按支序接后，按 root 去重） */
  commits: CommitRow[];
  /** 整张支表：目标支 → 新头，其余支原头不动（别的支够得着的版本因此留得住） */
  branches: Record<string, string | null>;
  /** 目标支的新头 */
  head: string;
  /** 目标支改写后的链，新的在先；seq 是照服务端排法本地模拟的编号——真实写入后调用方
   *  要重取视图用实际编号，只有 --dry-run 用这里的值 */
  chain: (CommitRow & { seq: number })[];
  /** 改写前各支历史里、改写后留不下的版本数 */
  dropped: number;
}

export interface PlanRewriteOpts {
  /** 目标支现链 → 改写后的链；输入输出都是新的在先 */
  transform: (chain: (CommitRow & { seq: number })[]) => CommitRow[];
  /** 允许出现的一个新根（amend／force 的那份新文档）；不给＝所有根都必须已在实例上 */
  newRoot?: string;
}

/**
 * 取实例视图与各支历史，在客户端算出整实例的改写计划（不发写请求）：
 * 1. 默认视图拿支表与现用名；目标支＝target.branch ?? 默认支。manageable === false →
 *    本地 E_FORBIDDEN（exit 3，零请求——hub 对可读不可管理的写请求回 404，与不存在同口径，
 *    本地先判协作者看到的才不是「实例不存在」）。支不在支表 → E_BRANCH_NOT_FOUND。
 * 2. 逐支取历史，按 root 合并成 old；任何一条的非空 parent 不在 old 里 → E_HUB_ERROR
 *    （hub 上的历史断了，不发请求）。
 * 3. newChain＝transform(目标支现链)；校验非空、无重复根、每个根在 old 里或等于 newRoot、
 *    首条 parent 为 null 或在 old 里、其余每条 parent 是下一条的根（保持线性）。
 * 4. commits＝newChain 接其余各支历史按 root 去重；branches＝整张支表（目标支 → 新头）；
 *    dropped＝old 里改写后留不下的根数。
 * 5. seq 照服务端的排法本地模拟（stable 排序 parent null 在前，再反复取「parent 已放置、
 *    自己未放置」的第一条，依次编号 1..n；输入数组就是 commits）。
 */
export async function planRewrite(
  dataDir: string,
  remote: string,
  target: RewriteTarget,
  opts: PlanRewriteOpts,
): Promise<RewritePlan> {
  const def = await fetchDirectInstance(dataDir, remote, target.owner, target.name, target.seq);
  const ref = def.ref;
  if (def.manageable === false) {
    throw new CliError(
      'E_FORBIDDEN',
      'rewriting history needs the owner or an organization admin — collaborators cannot',
      EXIT.FORBIDDEN,
      undefined,
      undefined,
      `ask the owner, or fork the practice and rewrite your own copy: practi fork ${ref}`,
    );
  }
  const defaultBranch = def.branches.find((b) => b.is_default)?.name ?? def.branch;
  const branch = target.branch ?? defaultBranch;
  if (!def.branches.some((b) => b.name === branch)) {
    throw new CliError(
      'E_BRANCH_NOT_FOUND',
      `no branch named "${branch}" on ${ref}`,
      EXIT.FAILED,
      undefined,
      undefined,
      `list them with practi branch ${ref}`,
    );
  }

  // 逐支取历史：实例视图的 revisions 就是那一支自己的链（从支头沿 parent 走到根，新的在先）
  const chains = new Map<string, (CommitRow & { seq: number })[]>();
  for (const b of def.branches) {
    const bv = await fetchDirectInstance(dataDir, remote, def.owner.account, def.name, target.seq, b.name);
    chains.set(
      b.name,
      bv.revisions.map((r) => ({ root_hash: r.root_hash, parent_hash: r.parent_hash, message: r.message, seq: r.seq })),
    );
  }

  // old＝各支历史按 root 合并；闭合检查（断链不发请求）
  const old = new Map<string, CommitRow>();
  for (const rows of chains.values()) {
    for (const r of rows) {
      if (!old.has(r.root_hash)) old.set(r.root_hash, { root_hash: r.root_hash, parent_hash: r.parent_hash, message: r.message });
    }
  }
  for (const row of old.values()) {
    if (row.parent_hash !== null && !old.has(row.parent_hash)) {
      throw new CliError('E_HUB_ERROR', `the history of ${ref} is broken on the hub — nothing was changed`, EXIT.FAILED);
    }
  }

  // newChain＝transform(目标支现链)，保持线性
  const newChain = opts.transform(chains.get(branch)!);
  if (newChain.length === 0) {
    throw new CliError('E_LOCAL', 'internal: transform produced an empty chain', EXIT.FAILED);
  }
  const newRoots = new Set<string>();
  for (const c of newChain) {
    if (newRoots.has(c.root_hash)) {
      throw new CliError('E_LOCAL', 'internal: transform produced the same root twice', EXIT.FAILED);
    }
    newRoots.add(c.root_hash);
    if (!old.has(c.root_hash) && c.root_hash !== opts.newRoot) {
      throw new CliError('E_LOCAL', 'internal: transform produced an unknown root', EXIT.FAILED);
    }
  }
  // 线性：除末条外每条的 parent 是下一条的根；末条的 parent 为 null 或是实例上已有的版本
  for (let i = 0; i < newChain.length - 1; i += 1) {
    if (newChain[i]!.parent_hash !== newChain[i + 1]!.root_hash) {
      throw new CliError('E_LOCAL', 'internal: transform broke the chain (a row is not connected to the one after it)', EXIT.FAILED);
    }
  }
  const tail = newChain[newChain.length - 1]!;
  if (tail.parent_hash !== null && !old.has(tail.parent_hash)) {
    throw new CliError('E_LOCAL', 'internal: transform produced an unknown parent', EXIT.FAILED);
  }

  // commits＝新链在前、其余各支的历史按支序接后，按 root 去重（改过 parent 的那条以新链为准；
  // 只留三键——transform 可能原样带回带 seq 的视图行，force 请求体不报 seq）
  const commits: CommitRow[] = newChain.map((c) => ({ root_hash: c.root_hash, parent_hash: c.parent_hash, message: c.message }));
  const seen = new Set<string>(newRoots);
  for (const [bName, rows] of chains) {
    if (bName === branch) continue;
    for (const r of rows) {
      if (seen.has(r.root_hash)) continue;
      seen.add(r.root_hash);
      commits.push({ root_hash: r.root_hash, parent_hash: r.parent_hash, message: r.message });
    }
  }

  // branches＝整张支表；每个非空指针都必须落在 commits 里（服务端悬空指针也是 400）
  const branches: Record<string, string | null> = {};
  for (const b of def.branches) {
    branches[b.name] = b.name === branch ? newChain[0]!.root_hash : b.head_hash;
  }
  for (const [bName, pointer] of Object.entries(branches)) {
    if (pointer !== null && !seen.has(pointer)) {
      throw new CliError('E_LOCAL', `internal: branch "${bName}" points at a root the rewrite does not keep`, EXIT.FAILED);
    }
  }

  // dropped＝old 的根数减去 commits 里来自 old 的根数
  const keptOld = commits.filter((c) => old.has(c.root_hash)).length;
  const dropped = old.size - keptOld;

  // seq 模拟（照 forceRewriteBranch 的 incoming.sort ＋ while 逐行对应）
  const seqOf = new Map<string, number>();
  const sorted = [...commits].sort((a, b) => (a.parent_hash === null ? -1 : b.parent_hash === null ? 1 : 0));
  const placed = new Set<string | null>([null]);
  while (seqOf.size < sorted.length) {
    const next = sorted.find((c) => placed.has(c.parent_hash) && !seqOf.has(c.root_hash));
    if (next === undefined) break; // 线性已在上面验过——到不了这里（服务端同位置回 400 E_SCHEMA）
    seqOf.set(next.root_hash, seqOf.size + 1);
    placed.add(next.root_hash);
  }
  const chain = newChain.map((c) => ({ root_hash: c.root_hash, parent_hash: c.parent_hash, message: c.message, seq: seqOf.get(c.root_hash) ?? 0 }));

  return {
    // 匿名实例的对外引用是三段地址（视图的 ref），输出与提示都用它
    practice: def.ref,
    branch,
    old_head: def.branches.find((b) => b.name === branch)?.head_hash ?? null,
    commits,
    branches,
    head: newChain[0]!.root_hash,
    chain,
    dropped,
  };
}

/**
 * 复查支头后发送整实例重建（POST …/branches/<支>/revisions?force=1，body { commits,
 * documents, branches }）。准备期间目标支的头被人动了 → E_HEAD_MOVED（零写请求，hint＝
 * 重跑这条命令）；hub 非 2xx 走 hubFailure——403 时 hint 覆盖为权限那句话。返回 hub 应答
 * 原样（调用方按需取 dropped 等键）。
 */
export async function sendRewrite(
  dataDir: string,
  target: RewriteTarget,
  plan: RewritePlan,
  documents: { root_hash: string; document: unknown }[],
): Promise<Record<string, unknown>> {
  const ref = `${plan.practice}@${plan.branch}`;
  const recheck = await fetchDirectInstance(dataDir, hubUrl(), target.owner, target.name, target.seq, plan.branch);
  if (recheck.branch_head_hash !== plan.old_head) {
    throw new CliError(
      'E_HEAD_MOVED',
      `the head of ${ref} moved while the rewrite was being prepared`,
      EXIT.FAILED,
      undefined,
      undefined,
      'run the command again',
    );
  }
  const res = await authedFetch(
    dataDir,
    `/api/v1/instances/${hubRefPath(target.owner, target.name, target.seq)}/branches/${encodeURIComponent(plan.branch)}/revisions?force=1`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commits: plan.commits, documents, branches: plan.branches }),
    },
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // 可读不可管理的实例 hub 回 404（与不存在同口径，planRewrite 已本地拦过）；真 403（缺范围等）
    // 时把 hint 覆盖为权限那句话
    throw await hubFailure(
      res,
      res.status === 403 ? 'rewriting history needs the owner or an organization admin — collaborators cannot' : undefined,
      grantedScopes(dataDir),
    );
  }
  return body;
}
