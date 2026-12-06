import { resolveRepo } from '../practice.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { fetchDirectInstance } from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from './clone.js';

export interface LogOpts {
  dir?: string;
  branch?: string;
  /** --limit N：只输出最新的 N 条（两个模式都认）；被截断时结果对象多带 truncated 与 total */
  limit?: number;
  /** 位置参数：无=本地链；带 `/` 的 `<owner>/<name>[@branch]`=hub 实例；其余报错 */
  ref?: string;
  /** 配置家（远程模式读凭据与 remote）；本地模式不用 */
  dataDir?: string;
}

/**
 * practi log [--branch <b>] [--limit N]：实例提交历史（本地链，tip 在前）。
 * 输出统一成 JSON（原 --json 的形状成为唯一输出，--json 传不传都一样）：空链是
 * revisions: []。git log 同构——seq 是链内登记序号，root_hash 是全球坐标；pushed
 * 标注是否已同步 hub。历史编辑（history squash/reword/drop/reset）后的链以此为准，
 * push 时与 hub 对账。
 * 位置参数带 `<owner>/<name>`（含 `@branch`）= 直接读 hub 实例的历史，不经本地文件夹。
 */
export async function runLog(opts: LogOpts): Promise<number> {
  if (opts.ref !== undefined && opts.ref.includes('/')) {
    return logRemote(opts);
  }
  if (opts.ref !== undefined) {
    throw new UsageError(
      'a bare name is not a hub address — log the local chain with no argument, or give <owner>/<name>[@branch]',
      'log [--branch <b>] [--limit N] [--json]   (the local chain, tip first)   |   practi log <owner>/<name>[@branch] [--limit N] [--json]   (a hub practice)',
    );
  }
  const repo = resolveRepo({ dir: opts.dir, verb: 'log' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'log works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;
  const branch = opts.branch ?? chain.current;
  const head = chain.branches[branch] ?? null;

  // 该支的提交：从支头沿 parent 回溯（多支时只显示所在链段）
  const byRoot = new Map(chain.commits.map((c) => [c.root, c]));
  const rows = [];
  const seen = new Set<string>();
  let cur: string | null = head;
  while (cur !== null && !seen.has(cur)) {
    const c = byRoot.get(cur);
    if (!c) break;
    seen.add(cur);
    rows.push(c);
    cur = c.parent;
  }

  printJson({
    practice: chain.owner ? `${chain.owner}/${chain.name}` : chain.name,
    branch,
    ...paged(opts.limit, rows.map((c) => ({ seq: c.seq, root_hash: c.root, parent_hash: c.parent, message: c.message, pushed: c.pushedAt !== undefined }))),
  });
  return 0;
}

/** --limit N：只留最新的 N 条（N 不是非负整数就当没给）；真被截断时补 truncated 与 total，读的人才知道没看全 */
function paged<T>(limit: number | undefined, all: T[]): { revisions: T[]; truncated?: true; total?: number } {
  if (limit === undefined || !Number.isInteger(limit) || limit < 0 || limit >= all.length) return { revisions: all };
  return { revisions: all.slice(0, limit), truncated: true, total: all.length };
}

/** practi log <owner>/<name>[@branch]：hub 上的版本历史（新的在先），行带
 *  created_at/status。hub 出错经 fetchDirectInstance 抛 HubApiError（CliError 体系）——
 *  reportFatal 按 status 定退出码。 */
async function logRemote(opts: LogOpts): Promise<number> {
  const parsed = parseCloneRef(opts.ref as string);
  if (!parsed || parsed.owner === undefined) {
    throw new UsageError('a hub practice needs its owner — `practi log <owner>/<name>[@branch]`', 'log <owner>/<name>[@branch] [--limit N] [--json]');
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const view = await fetchDirectInstance(dataDir, remote, parsed.owner, parsed.name, parsed.seq, parsed.branch);

  printJson({
    practice: view.ref,
    branch: view.branch,
    ...paged(
      opts.limit,
      view.revisions.map((r) => ({
        seq: r.seq,
        root_hash: r.root_hash,
        parent_hash: r.parent_hash,
        message: r.message,
        created_at: r.created_at,
        status: r.status,
      })),
    ),
  });
  return 0;
}
