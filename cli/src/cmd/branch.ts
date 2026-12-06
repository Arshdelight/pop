import { resolveRepo, saveChain, type Repo } from '../practice.js';
import { shortHash } from '../render.js';
import { CliError, EXIT } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';

export interface BranchOpts {
  positional: string[];
  from?: string;
  deleteBranch?: string;
  dir?: string;
}

/**
 * practi branch [name] [-d <name>] [--from <hash>]：实例支指针管理（本地链操作）。
 *   branch            列全部分支（* = 当前支——git 同款）
 *   branch <name>     从当前支头建新支
 *   branch -d <name>  删支指针（默认支 main 不可删）
 * 成功 printJson 结果对象；失败一律 throw（统一错误出口）。
 */
export function runBranch(opts: BranchOpts): number {
  const repo: Repo | null = resolveRepo({ dir: opts.dir, verb: 'branch' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'branch works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;
  const practice = chain.owner === null ? chain.name : `${chain.owner}/${chain.name}`;

  if (opts.deleteBranch) {
    const name = opts.deleteBranch;
    if (name === 'main') {
      throw new CliError('E_LOCAL', 'the default branch main cannot be deleted', EXIT.FAILED);
    }
    if (!(name in chain.branches)) {
      throw new CliError('E_LOCAL', `no branch named "${name}"`, EXIT.FAILED);
    }
    delete chain.branches[name];
    if (chain.current === name) {
      // 删的是当前支 → 回 main（结果对象的 current 已经说明，不再另打 note）
      chain.current = 'main';
    }
    saveChain(repo);
    printJson({ practice, deleted: name, current: chain.current });
    return 0;
  }

  const name = opts.positional[0];
  if (name) {
    if (name in chain.branches) {
      throw new CliError('E_LOCAL', `branch "${name}" already exists`, EXIT.FAILED);
    }
    // --from 给定则从该修订建支（须是链上已登记的 root）；缺省=当前支头
    let head = chain.branches[chain.current] ?? null;
    if (opts.from !== undefined && opts.from !== '') {
      const from = opts.from.startsWith('sha256:') ? opts.from : `sha256:${opts.from}`;
      if (!chain.commits.some((c) => c.root === from)) {
        throw new CliError('E_LOCAL', `--from ${shortHash(from)} is not a revision on this practice's chain (practi log)`, EXIT.FAILED);
      }
      head = from;
    }
    chain.branches[name] = head;
    saveChain(repo);
    hint('next: `practi switch ' + name + '` then commit into it');
    printJson({ practice, created: name, head });
    return 0;
  }

  // 列表（顺序照支表登记顺序；head 是全哈希，空支 null）
  printJson({
    practice,
    current: chain.current,
    branches: Object.entries(chain.branches).map(([b, r]) => ({ name: b, head: r })),
  });
  return 0;
}
