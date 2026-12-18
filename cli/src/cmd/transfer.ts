import { authedFetch, grantedScopes, hubRefPath } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hasIdentity, NotLoggedInError } from '../cli/identity.js';
import { CliError, EXIT, UsageError, hubFailure, scopeHint } from '../cli/errors.js';
import { membershipHint } from '../cli/hub-hints.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';
// 组织名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';

/**
 * practi transfer <owner>/<name> --to <org> --yes（practi 1.0：地址必填）：把个人名下的
 * 实践转入组织（2026-12-16 组织席位）。POST /api/v1/instances/<ref>/transfer，
 * body { org, confirm }——confirm 是实例的**现用**全址（hub 按“<主人现用账号名>/<实例名>”
 * 全等比对；账号在别处改过名的旧副本会回 400 E_CONFIRM_MISMATCH，hint 让用现用地址再试）。
 * 危险档（practice:delete）本地预检照 delete.ts：没有身份不发请求；范围已知且缺 →
 * E_SCOPE（3）带完整重登命令。组织名下的实例转不出去（E_INSTANCE_ALREADY_IN_ORG）；
 * hub 404（地址已不解析）原样报错。
 */

export interface TransferOpts {
  dataDir?: string;
  positional: string[];
  /** --to <org>：转入的组织（必给） */
  to?: string;
  yes?: boolean;
}

const TRANSFER_USAGE = 'transfer <owner>/<name> --to <org> --yes';

export async function runTransfer(opts: TransferOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (opts.positional.length !== 1) {
    throw new UsageError('transfer takes the practice address <owner>/<name>', TRANSFER_USAGE);
  }
  const parsed = parseCloneRef(opts.positional[0]!);
  if (parsed === null || parsed.owner === undefined || parsed.seq !== undefined || parsed.branch !== undefined) {
    throw new UsageError('transfer takes the practice address <owner>/<name> (a personal practice — one already in an organization cannot transfer)', TRANSFER_USAGE);
  }
  const owner = parsed.owner;
  const name = parsed.name;

  // --to 必给；组织名先过本地预检（不合规 E_USAGE，省一次往返）
  if (opts.to === undefined || opts.to.trim() === '') {
    throw new UsageError('--to <org> is required — the organization to move the practice under', TRANSFER_USAGE);
  }
  const checked = validateNameInput(opts.to.trim(), { maxLength: ACCOUNT_NAME_MAX });
  if (!checked.ok) {
    throw new UsageError(
      `"${opts.to}" is not a valid organization name — 1-${ACCOUNT_NAME_MAX} characters of Unicode letters, digits and combining marks, hyphens or underscores inside`,
      TRANSFER_USAGE,
    );
  }
  const org = checked.value;

  // --yes：后果说清（地址会变、原地址不再可用）
  if (opts.yes !== true) {
    throw new UsageError(
      `this transfers the practice ${owner}/${name} to the organization ${org} — its address becomes ${org}/${name} and the old address stops resolving.\nre-run with --yes to confirm.`,
      `transfer ${owner}/${name} --to ${org} --yes`,
    );
  }
  // 危险范围本地预检照 practi delete：没有身份不发请求；范围预检只对范围已知的凭据做
  if (!hasIdentity(dataDir)) {
    throw new NotLoggedInError('not logged in — run `practi login` first');
  }
  const grantedScope = grantedScopes(dataDir);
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

  const res = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(owner, name)}/transfer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ org, confirm: `${owner}/${name}` }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof body.code === 'string' ? body.code : '';
    throw await hubFailure(res, membershipHint(code), grantedScopes(dataDir));
  }

  printJson(body);
  return 0;
}
