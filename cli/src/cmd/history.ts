import {
  chainHead,
  resolveRepo,
  saveChain,
  workingRoot,
  type ChainCommit,
  type Repo,
} from '../practice.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface HistoryOpts {
  positional: string[];
  dir?: string;
  message?: string;
}

/** usage 进错误对象（reportFatal 补 "usage: practi " 前缀） */
const HISTORY_USAGE = 'history reword <seq> -m <msg> | squash <seq> | drop <seq> | reset <seq>';

/** 链与 hub 分叉的重写收口提示（契约：进结果对象的 warnings） */
const DIVERGED_WARNING = 'the local chain diverged from the hub — `practi push --force` to overwrite (the hub drops unreachable objects)';

/** 重排 seq 为 1..n 连续（链重写后统一收口） */
function renumber(chain: Repo['chain']): void {
  chain.commits.sort((a, b) => a.seq - b.seq);
  chain.commits.forEach((c, i) => (c.seq = i + 1));
}

/** 重写前的 parent 快照——悬空支指针要沿「重写前」的 parent 链回走到存活祖先 */
function parentsSnapshot(chain: Repo['chain']): Map<string, string | null> {
  return new Map(chain.commits.map((c) => [c.root, c.parent] as const));
}

/** 重写收口：清全链 pushedAt（对账靠 push --force），悬空支指针沿重写前 parent 修到存活祖先。
 *  返回要进结果对象 warnings 的提示（链与 hub 分叉）。 */
function dirty(repo: Repo, before?: Map<string, string | null>): string[] {
  const warnings: string[] = [DIVERGED_WARNING];
  const alive = new Set(repo.chain.commits.map((c) => c.root));
  rewriteSettle(repo, alive, before ?? parentsSnapshot(repo.chain));
  return warnings;
}

/** 支指针落在了被重写丢弃的 root 上 → 沿重写前 parent 链回走到存活祖先，走不到=空支 */
function rewriteSettle(repo: Repo, alive: Set<string>, oldParents: Map<string, string | null>): void {
  for (const [b, r] of Object.entries(repo.chain.branches)) {
    if (r !== null && alive.has(r)) continue;
    let moved: string | null = null;
    const seen = new Set<string>();
    let cur = r;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      if (alive.has(cur)) {
        moved = cur;
        break;
      }
      cur = oldParents.get(cur) ?? null;
    }
    repo.chain.branches[b] = moved;
  }
  for (const c of repo.chain.commits) delete c.pushedAt;
  saveChain(repo);
}

/** head 的 root 是否因本次重写变动（变动则给工作文件的处置提示，进 warnings） */
function headChanged(chain: Repo['chain'], beforeHead: string | null): boolean {
  return chainHead(chain) !== beforeHead;
}

/**
 * 重写后收尾（git reset 的「不动工作树」语义）：链是权威，工作文件原样保留——
 * 它相对新头成了未提交改动，由使用者决定 commit 留下还是 export 丢弃。
 * 返回提示句（head 没动或文件不持改写前内容时 null）。
 */
function moveHeadFollowup(repo: Repo, beforeHead: string | null): string | null {
  if (!headChanged(repo.chain, beforeHead)) return null;
  const head = chainHead(repo.chain);
  const fileRoot = workingRoot(repo);
  if (head !== null && fileRoot !== null && fileRoot !== head) {
    const hint = `practi export ${head.slice(7, 19)} -o ${repo.chain.name}.json`;
    return `the working file still holds the pre-rewrite content — commit it to keep, or ${hint} to discard`;
  }
  return null;
}

/**
 * practi history — 实例提交链的本地重写（push 时与 hub 对账）：
 *   history reword <seq> -m <msg>   改任意条提交说明（root 不变）
 *   history squash <seq>            合并 seq 与 seq+1（内容取 seq+1，说明拼接）
 *   history drop <seq>              删除中间某条提交（其后 parent 接前）
 *   history reset <seq>             支头回退到 seq（其后提交丢弃，工作文件回写）
 * 支头内容替换走 `practi commit --amend`。已推送的链同样可改——push 时分叉报错，
 * --force 用本地链覆盖（hub 清不可达对象）。
 * 成功 printJson 结果对象；失败一律 throw（统一错误出口）。
 */
export async function runHistory(opts: HistoryOpts): Promise<number> {
  const action = opts.positional[0];
  if (!action) {
    throw new UsageError('missing the history action', HISTORY_USAGE);
  }
  const repo = resolveRepo({ dir: opts.dir, verb: 'history' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'history works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;
  const practice = chain.owner === null ? chain.name : `${chain.owner}/${chain.name}`;

  if (action === 'reword') {
    const tip = findCommit(repo, opts.positional[1] ?? '');
    if (opts.message === undefined) {
      throw new UsageError('reword needs the new message — pass -m <msg>', 'history reword <seq> -m <msg>');
    }
    tip.message = opts.message;
    const warnings = dirty(repo);
    printJson({
      practice,
      branch: chain.current,
      action: 'reword',
      seq: tip.seq,
      root_hash: tip.root,
      message: tip.message,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return 0;
  }

  if (action === 'squash') {
    const first = findCommit(repo, opts.positional[1] ?? '');
    const second = chain.commits.find((c) => c.seq === first.seq + 1);
    if (!second) {
      throw new CliError('E_LOCAL', `v${first.seq} has no successor to squash into it`, EXIT.FAILED);
    }
    const beforeHead = chainHead(chain);
    const before = parentsSnapshot(chain);
    // 内容取后者的 root（squash = 两次编辑折叠成一次落定），parent 保持 first 的原 parent
    first.root = second.root;
    first.message = `${first.message}\n${second.message}`;
    chain.commits = chain.commits.filter((c) => c !== second);
    for (const [b, r] of Object.entries(chain.branches)) {
      if (r === second.root) chain.branches[b] = first.root;
    }
    renumber(chain);
    const warnings = dirty(repo, before);
    const headNote = moveHeadFollowup(repo, beforeHead);
    if (headNote !== null) warnings.push(headNote);
    printJson({
      practice,
      branch: chain.current,
      action: 'squash',
      seq: first.seq,
      squashed: [first.seq + 1],
      root_hash: first.root,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return 0;
  }

  if (action === 'drop') {
    const victim = findCommit(repo, opts.positional[1] ?? '');
    const beforeHead = chainHead(chain);
    const before = parentsSnapshot(chain);
    const next = chain.commits.find((c) => c.parent === victim.root);
    if (next) next.parent = victim.parent;
    for (const [b, r] of Object.entries(chain.branches)) {
      if (r === victim.root) chain.branches[b] = victim.parent;
    }
    chain.commits = chain.commits.filter((c) => c !== victim);
    renumber(chain);
    const warnings = dirty(repo, before);
    const headNote = moveHeadFollowup(repo, beforeHead);
    if (headNote !== null) warnings.push(headNote);
    printJson({
      practice,
      branch: chain.current,
      action: 'drop',
      dropped: victim.seq,
      head: chainHead(chain),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return 0;
  }

  if (action === 'reset') {
    const target = findCommit(repo, opts.positional[1] ?? '');
    const beforeHead = chainHead(chain);
    const before = parentsSnapshot(chain);
    chain.branches[chain.current] = target.root;
    chain.commits = chain.commits.filter((c) => c.seq <= target.seq);
    renumber(chain);
    const warnings = dirty(repo, before);
    const headNote = moveHeadFollowup(repo, beforeHead);
    if (headNote !== null) warnings.push(headNote);
    printJson({
      practice,
      branch: chain.current,
      action: 'reset',
      seq: target.seq,
      head: chainHead(chain),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return 0;
  }

  throw new UsageError(`unknown history action "${action}"`, HISTORY_USAGE);
}

/** 按 seq 找链上的提交；找不到抛 E_LOCAL（消息沿用旧句） */
function findCommit(repo: Repo, seqStr: string): ChainCommit {
  const seq = Number(seqStr);
  const c = repo.chain.commits.find((x) => x.seq === seq);
  if (!c) throw new CliError('E_LOCAL', `no commit v${seqStr} in ${repo.chain.name} (practi log)`, EXIT.FAILED);
  return c;
}
