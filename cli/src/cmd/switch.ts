import { dirtyGuardMessage, isDirty, resolveRepo, saveChain, writeWorkingFile, type Repo } from '../practice.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface SwitchOpts {
  positional: string[];
  dir?: string;
}

/** practi switch <branch>：切当前支（本地指针）；工作文件回写成新支头（git checkout 语义），
 *  有未提交改动时拒切——先 commit。成功 printJson { practice, branch, head }（空支 head=null）。 */
export function runSwitch(opts: SwitchOpts): number {
  const name = opts.positional[0];
  if (!name) {
    throw new UsageError('missing the branch to switch to', 'switch <branch>');
  }
  const repo: Repo | null = resolveRepo({ dir: opts.dir, verb: 'switch' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'switch works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;
  if (!(name in chain.branches)) {
    throw new CliError('E_LOCAL', `no branch named "${name}"`, EXIT.FAILED, undefined, undefined, `\`practi branch ${name}\` to create it`);
  }
  if (name !== chain.current && isDirty(repo)) {
    throw new CliError('E_LOCAL', dirtyGuardMessage(repo), EXIT.FAILED);
  }
  chain.current = name;
  saveChain(repo);
  const head = chain.branches[name];
  if (head !== null) writeWorkingFile(repo, head);
  printJson({
    practice: chain.owner === null ? chain.name : `${chain.owner}/${chain.name}`,
    branch: name,
    head,
  });
  return 0;
}
