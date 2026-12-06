import { authedFetch, grantedScopes, hubRefPath, normalizeHashRef } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError, hubFailure } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';

export interface AppealOpts {
  dataDir?: string;
  action: string;
  positional: string[];
  root?: string;
  reason?: string;
}

const APPEAL_USAGE = 'appeal submit <owner>/<name> --root <sha256|64hex> --reason <text>   |   appeal list <owner>/<name>';

/**
 * practi appeal submit|list <owner>/<name>：审核申诉（服务端解析肇事 pop——继承的拒收
 * 一并处理）与申诉单列表。输出 = hub 应答原样（--json 开关留着，传不传都一样）；
 * 参数校验抛 UsageError，hub 非 2xx 走 hubFailure。
 */
export async function runAppeal(opts: AppealOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const target = opts.positional[0];
  if (!target || !/^[^/]+\/[^/]+$/.test(target)) {
    throw new UsageError('appeal takes <owner>/<name> of the instance — submit files a review appeal, list shows the ones filed', APPEAL_USAGE);
  }
  const [owner, name] = target.split('/');
  const path = `/api/v1/instances/${hubRefPath(owner!, name!)}/appeals`;

  if (opts.action === 'submit') {
    const root = opts.root ? normalizeHashRef(opts.root) : null;
    if (!root) {
      throw new UsageError('--root expects a sha256 hash (sha256:-prefixed or bare 64-hex)', APPEAL_USAGE);
    }
    const reason = (opts.reason ?? '').trim();
    if (!reason) {
      throw new UsageError('--reason is required — say what the machine got wrong and why (≤2000 chars)', APPEAL_USAGE);
    }
    const res = await authedFetch(dir, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootHash: root, reason }),
    });
    if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dir));
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    hint('the hub targets the offending pop automatically (direct or inherited rejection).');
    hint('outcome arrives as a hub notification — check `practi notifications`.');
    printJson(body);
    return 0;
  }

  if (opts.action === 'list') {
    const res = await authedFetch(dir, path);
    if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dir));
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    printJson(body);
    return 0;
  }

  throw new UsageError(`unknown appeal action: ${opts.action} — use submit or list`, APPEAL_USAGE);
}
