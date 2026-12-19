import { hasIdentity, resolveIdentity } from '../cli/identity.js';
import { authedFetch, grantedScopes, hubRefPath, resolveInstanceOwner } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, EXIT, NotLoggedInError, UsageError, hubFailure, scopeHint } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

export interface DeleteOpts {
  dataDir?: string;
  positional: string[];
  yes?: boolean;
  /** --dry-run：不连 hub，打印会删什么（--yes 优先级低于它） */
  dryRun?: boolean;
}

/** 本机当前身份的用户名（--dry-run 的裸 <名> 用；不连 hub，拿不到写 <your-account>） */
function localOwner(dir: string): string {
  try {
    return resolveIdentity(dir).username ?? '<your-account>';
  } catch {
    return '<your-account>';
  }
}

/** practi delete <ref> --yes（<ref>：`<owner>/<name>`，或裸 <名>＝我自己的实例）— 删 hub
 *  实例（不可逆：实例登记与修订一并消失，文档字节内容寻址、认领独立所以不动；只删实名
 *  实例）。连 hub 之前先本地预检（--yes 确认 → 身份 → practice:delete 范围）；--dry-run
 *  不连 hub，裸名的 owner 取本机身份的用户名、拿不到写 <your-account>。成功输出 hub 应答
 *  原样；失败一律 throw（统一错误出口）。 */
export async function runDelete(opts: DeleteOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const parsed = opts.positional[0] !== undefined ? parseCloneRef(opts.positional[0]) : null;
  if (!parsed || parsed.seq !== undefined || parsed.branch !== undefined) {
    throw new UsageError('delete takes the hub address of the instance to remove — <owner>/<name> or a bare <name> of your own', 'delete <ref> --yes');
  }
  const { name } = parsed;
  // --dry-run：解析出地址就够了——不查 --yes、不查凭据、不连 hub
  if (opts.dryRun === true) {
    const owner = parsed.owner ?? localOwner(dir);
    printJson({
      dry_run: true,
      would_delete: `${owner}/${name}`,
    });
    return 0;
  }
  if (!opts.yes) {
    // 裸 <名> 时确认行就用它（不连 hub）——补全 owner 是带 --yes 重跑时的事
    const display = parsed.owner !== undefined ? `${parsed.owner}/${name}` : name;
    throw new UsageError(
      `this permanently deletes the hub instance ${display} and its revisions.\nre-run with --yes to confirm.`,
      'delete <ref> --yes',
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
  // 裸 <名>＝我自己的实例：owner 缺省由登录账号补全
  const owner = await resolveInstanceOwner(dir, hubUrl(), parsed.owner);

  const res = await authedFetch(
    dir,
    `/api/v1/instances/${hubRefPath(owner, name)}`,
    { method: 'DELETE' }
  );
  if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dir));
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  printJson(body);
  return 0;
}
