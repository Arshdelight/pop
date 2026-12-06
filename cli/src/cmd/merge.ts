import { dirtyGuardMessage, isDirty, resolveRepo, saveChain, writeWorkingFile, type Repo } from '../practice.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface MergeOpts {
  positional: string[];
  dir?: string;
}

/**
 * practi merge <branch>：把指定支合并进当前支（本地链操作，合并方向=参数支 → 当前支）。
 * 两种结局，按本地提交链 parent 可达性决定：
 * - fast-forward：参数支头沿 parent 链可达当前支头 → 纯移指针，零新提交；
 * - 分叉（squash）：不可达 → 指针移动（同 root 恰一行——同树提交是同一个提交，
 *   无法带第二 parent，spec §9.1）。合并永远可完成；push 时与 hub 对账（分叉的
 *   提示进结果对象的 warnings）。
 * 工作文件有未提交改动时拒合并；合并后工作文件回写成新头。
 */
export function runMerge(opts: MergeOpts): number {
  const fromBranch = opts.positional[0];
  if (!fromBranch) {
    throw new UsageError('missing the branch to merge', 'merge <branch>');
  }
  const repo: Repo | null = resolveRepo({ dir: opts.dir, verb: 'merge' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'merge works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;
  const practice = chain.owner === null ? chain.name : `${chain.owner}/${chain.name}`;
  if (fromBranch === chain.current) {
    throw new CliError('E_LOCAL', `cannot merge ${fromBranch} into itself`, EXIT.FAILED);
  }
  const fromTip = chain.branches[fromBranch] ?? null;
  const intoTip = chain.branches[chain.current] ?? null;
  if (!fromTip) {
    throw new CliError('E_LOCAL', `branch ${fromBranch} has no revisions to merge`, EXIT.FAILED);
  }
  if (fromTip === intoTip) {
    printJson({ practice, branch: chain.current, merged: fromBranch, action: 'up-to-date', head: fromTip });
    return 0;
  }
  if (isDirty(repo)) {
    throw new CliError('E_LOCAL', dirtyGuardMessage(repo), EXIT.FAILED);
  }

  // 快进判定：from 头沿 parent 链能走到 into 头（into 为空=天然快进）
  const reaches = (from: string, target: string | null): boolean => {
    if (target === null) return true;
    const byRoot = new Map(chain.commits.map((c) => [c.root, c]));
    const seen = new Set<string>();
    let cur: string | null = from;
    while (cur !== null && !seen.has(cur)) {
      if (cur === target) return true;
      seen.add(cur);
      cur = byRoot.get(cur)?.parent ?? null;
    }
    return false;
  };

  if (reaches(fromTip, intoTip)) {
    chain.branches[chain.current] = fromTip;
    saveChain(repo);
    writeWorkingFile(repo, fromTip);
    printJson({ practice, branch: chain.current, merged: fromBranch, action: 'fast-forward', head: fromTip });
    return 0;
  }

  // 分叉：同 root 恰一行（§9.1）——同树提交无法带第二个 parent，指针移动即合并
  chain.branches[chain.current] = fromTip;
  saveChain(repo);
  writeWorkingFile(repo, fromTip);
  printJson({
    practice,
    branch: chain.current,
    merged: fromBranch,
    action: 'merged',
    head: fromTip,
    warnings: ['the chain diverged from the hub if pushed — `practi push --force` to sync'],
  });
  return 0;
}
