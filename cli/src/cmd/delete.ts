import fs from 'node:fs';
import path from 'node:path';
import { hasIdentity } from '../cli/identity.js';
import { authedFetch, grantedScopes, hubRefPath } from '../client.js';
import { defaultDataDir } from '../state.js';
import { CliError, EXIT, NotLoggedInError, UsageError, hubFailure, scopeHint } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface DeleteOpts {
  dataDir?: string;
  positional: string[];
  yes?: boolean;
  local?: string;
  /** --dry-run：不连 hub，打印会删什么（--yes 优先级低于它） */
  dryRun?: boolean;
}

function parseTarget(target: string | undefined): { owner: string; name: string } | null {
  if (!target || !/^[^/]+\/[^/]+$/.test(target)) return null;
  const [owner, name] = target.split('/');
  return { owner: owner!, name: name! };
}

/** practi delete <owner>/<name> --yes [--local <dir>] — 删 hub 实例（不可逆：实例登记与修订一并消失，
 *  文档字节内容寻址、认领独立所以不动）。--local 同时删本地文件夹——先核对该文件夹确实是同一个实例
 *  （chain.json 的 name 相同；记录了 owner 的还要 owner 相同），不是就拒删。
 *  连 hub 之前先本地预检（--yes 确认 → 身份 → practice:delete 范围）；成功输出 hub 应答原样，
 *  --local 时在同一个对象上加 local_removed 键；失败一律 throw（统一错误出口）。 */
export async function runDelete(opts: DeleteOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const target = parseTarget(opts.positional[0]);
  if (!target) {
    throw new UsageError('delete takes the hub address <owner>/<name> of the instance to remove', 'delete <owner>/<name> --yes [--local <dir>]');
  }
  const { owner, name } = target;
  // --dry-run：解析出地址就够了——不查 --yes、不查凭据、不核 --local、不连 hub
  if (opts.dryRun === true) {
    const localPath = opts.local !== undefined ? path.resolve(opts.local) : null;
    printJson({
      dry_run: true,
      would_delete: `${owner}/${name}`,
      ...(localPath !== null ? { local_would_be_removed: localPath } : {}),
    });
    return 0;
  }
  if (!opts.yes) {
    throw new UsageError(
      `this permanently deletes the hub instance ${owner}/${name} and its revisions.\nre-run with --yes to confirm.`,
      'delete <owner>/<name> --yes',
    );
  }
  // 危险范围本地预检：没有身份不发请求。范围预检只对范围已知的凭据做——AK（子账户的全部权限）
  // 与 PRACTI_TOKEN 不带范围，本地判不了，交给 hub 判
  if (!hasIdentity(dir)) {
    throw new NotLoggedInError('not logged in — run `practi login` first');
  }
  const grantedScope = grantedScopes(dir);
  if (grantedScope !== null && !grantedScope.split(/\s+/).includes('practice:delete')) {
    throw new CliError(
      'E_SCOPE',
      'this credential has no practice:delete scope',
      EXIT.FORBIDDEN,
      undefined,
      undefined,
      scopeHint(grantedScope, ['practice:delete']),
    );
  }

  let localPath: string | null = null;
  if (opts.local) {
    localPath = path.resolve(opts.local);
    const chainFile = path.join(localPath, '.practi', 'chain.json');
    const chain = fs.existsSync(chainFile)
      ? (JSON.parse(fs.readFileSync(chainFile, 'utf8')) as { name?: unknown; owner?: unknown })
      : null;
    // 本地新建未推送的文件夹 owner 为 null；记录了 owner 的必须对得上
    if (!chain || chain.name !== name || (chain.owner != null && chain.owner !== owner)) {
      throw new CliError('E_LOCAL', `${localPath} is not a practice folder named "${name}" — refusing --local`, EXIT.FAILED);
    }
  }

  const res = await authedFetch(
    dir,
    `/api/v1/instances/${hubRefPath(owner, name)}`,
    { method: 'DELETE' }
  );
  if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dir));
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (localPath) {
    fs.rmSync(localPath, { recursive: true, force: true });
    printJson({ ...body, local_removed: localPath });
  } else {
    printJson(body);
  }
  return 0;
}
