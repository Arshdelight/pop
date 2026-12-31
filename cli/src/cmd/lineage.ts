import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { fetchLineageTrace, normalizeHashRef } from '../client.js';
import { UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';

export interface LineageOpts {
  positional: string[];
  dataDir?: string;
}

const LINEAGE_USAGE =
  'lineage <hash> [back|forward|latest] [<n>]   (hash: a full content hash — sha256:-prefixed or bare 64-hex OK, short prefixes are not; n: a positive integer, default 1)';

/**
 * practi lineage <hash> [back|forward|latest] [<n>]（2026-12-31 老板定案的多跳追溯）：
 * back n＝沿声明边回溯 n 级祖先（链浅时 hub 停在最深层，行带 depth/original/reachable）；
 * forward n＝恰好第 n 层后代（不含浅层）；latest＝全部末端后代（快进，按 created_at 降序）。
 * hash 必须是全哈希（sha256: 前缀或裸 64-hex，normalizeHashRef 统一；短前缀一律 E_USAGE
 * 不猜，照 outdated 的做法）。n 只在 back/forward 时有效，缺省 1；正整数即可、不设上限——
 * 步数大由 hub 的节点预算截断（truncated 标注），客户端不拦。
 *
 * GET /api/v1/pop/<hash>/lineage?dir=…&depth=…，404 等错误照 HubApiError 出口。
 * stdout 恰一个 JSON：{ hash, query: { dir, depth }, nodes, truncated }——query 记实际发出的
 * hub 查询参数（dir=parents|children，depth=n|latest），nodes 是应答对应方向的原样数组。
 * stderr 一行说明方向与层数；truncated 时提示预算截断、结果不全。
 */
export async function runLineage(opts: LineageOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const ref = opts.positional[0];
  if (ref === undefined) {
    throw new UsageError('lineage takes a full content hash and an optional direction and depth', LINEAGE_USAGE);
  }
  const full = normalizeHashRef(ref);
  if (full === null) {
    const hashLike = /^sha256:/i.test(ref) || /^[0-9a-f]{4,63}$/i.test(ref);
    throw new UsageError(
      hashLike
        ? `"${ref}" is not a full content hash — lineage takes a full hash (sha256:-prefixed or bare 64-hex OK, short prefixes are not)`
        : `"${ref}" is not a content hash — lineage takes a full content hash (sha256:-prefixed or bare 64-hex)`,
      LINEAGE_USAGE,
    );
  }

  const dirWord = opts.positional[1] ?? 'back';
  if (dirWord !== 'back' && dirWord !== 'forward' && dirWord !== 'latest') {
    throw new UsageError(`direction must be back, forward, or latest (got "${dirWord}")`, LINEAGE_USAGE);
  }

  let depth: number | 'latest';
  if (dirWord === 'latest') {
    if (opts.positional[2] !== undefined) {
      throw new UsageError('a step count only makes sense with back/forward — latest takes no <n>', LINEAGE_USAGE);
    }
    depth = 'latest';
  } else {
    const nRaw = opts.positional[2] ?? '1';
    const n = Number(nRaw);
    if (!Number.isInteger(n) || n < 1) {
      throw new UsageError(`n must be a positive integer (got "${nRaw}")`, LINEAGE_USAGE);
    }
    depth = n;
  }

  const dir = dirWord === 'back' ? ('parents' as const) : ('children' as const);
  const trace = await fetchLineageTrace(dataDir, remote, full, dir, depth);
  const nodes =
    dirWord === 'back' ? (trace.ancestors ?? []) : dirWord === 'forward' ? (trace.descendants ?? []) : (trace.tips ?? []);

  const noun = dirWord === 'back' ? 'ancestor' : dirWord === 'forward' ? 'descendant' : 'tip';
  hint(
    `${dirWord}${depth === 'latest' ? '' : ` ${depth}`}: ${nodes.length} ${noun}(s)` +
      (trace.truncated ? ' — budget truncated, results are incomplete' : ''),
  );
  printJson({
    hash: trace.hash,
    query: { dir, depth },
    nodes,
    truncated: trace.truncated,
  });
  return 0;
}
