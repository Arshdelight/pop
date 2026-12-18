import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { fetchDirectInstance, fetchMyUsername } from '../client.js';
import { UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

export interface LogOpts {
  /** 位置参数（必给）：<owner>/<name>[@branch]、anonymous/<名>/<seq>、裸 <name>＝我自己的实例 */
  ref?: string;
  /** --limit N：只输出最新的 N 条；被截断时结果对象多带 truncated 与 total */
  limit?: number;
  /** 配置家（读凭据） */
  dataDir?: string;
}

const LOG_USAGE =
  'log <owner>/<name>[@branch] [--limit N]   |   practi log anonymous/<name>/<seq> [--limit N]   |   practi log <name> [--limit N]   (one of your own)';

/** --limit N：只留最新的 N 条（N 不是非负整数就当没给）；真被截断时补 truncated 与 total，读的人才知道没看全 */
function paged<T>(limit: number | undefined, all: T[]): { revisions: T[]; truncated?: true; total?: number } {
  if (limit === undefined || !Number.isInteger(limit) || limit < 0 || limit >= all.length) return { revisions: all };
  return { revisions: all.slice(0, limit), truncated: true, total: all.length };
}

/**
 * practi log <ref> [--limit N]（practi 1.0，规格 2.8）：只读 hub——实例的版本历史
 * （新的在先），行带 created_at/status。ref 收实例地址（<owner>/<name>[@branch]、匿名
 * 三段）或裸 <name>＝我自己的实例（owner 补当前账号名；未登录按未登录出口走）。
 * hub 出错经 fetchDirectInstance 抛 HubApiError（CliError 体系）——reportFatal 按 status
 * 定退出码。
 */
export async function runLog(opts: LogOpts): Promise<number> {
  if (opts.ref === undefined) {
    throw new UsageError('log takes a practice address — <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own', LOG_USAGE);
  }
  const parsed = parseCloneRef(opts.ref);
  if (parsed === null) {
    throw new UsageError('log takes <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own', LOG_USAGE);
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq, parsed.branch);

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
