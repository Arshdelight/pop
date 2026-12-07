import { authedFetch, grantedScopes, requireIdentity } from '../client.js';
import { defaultDataDir } from '../state.js';
import { identityFilePath, renameIdentity } from '../credentials.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { HUB_HINTS } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';

export interface AccountRenameOpts {
  dataDir?: string;
  positional: string[];
  /** --code（主账户手机收到的 6 位验证码）；不带＝只发码 */
  code?: string;
}

const RENAME_USAGE = 'account rename <new-name> [--code <code>]';

/** account rename 两个接口的统一出口：带凭据发请求（本地不做范围预检——AK 与
 *  PRACTI_TOKEN 不带范围，判不了，由 hub 的 403 来分），非 2xx 一律 hubFailure。
 *  hub 的 code 原样透传；短信码与改名类错误带 HUB_HINTS 的专项 hint；
 *  E_SCOPE 的 hint 由 hubFailure 按契约自动生成（profile:write 不是危险范围） */
async function renameRequest(
  dataDir: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await authedFetch(dataDir, path, {
    method: 'POST',
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof resBody.code === 'string' ? resBody.code : '';
    throw await hubFailure(res, HUB_HINTS[code], grantedScopes(dataDir));
  }
  return resBody;
}

/**
 * practi account rename <新名> [--code <验证码>]（2026-12-07 账号名可改）：改**当前身份**
 * 的账号名——主账户改自己，子账户改自己（码都发主账户手机）。两步：不带 --code 只发验证码
 * （agent 跑一次拿 phone、向人要码、再带 --code 跑）；带 --code 验码改名。改名不吊销任何
 * 凭据——令牌照旧可用；成功后把盘上旧名的身份文件迁到新名（PRACTI_TOKEN、旧单文件凭据
 * 没有文件可迁，identity_migrated 为 false）。
 */
export async function runAccountRename(opts: AccountRenameOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const newName = opts.positional[0]!;
  // 不带码：只发验证码（发到主账户手机），不改名
  if (opts.code === undefined) {
    const current = requireIdentity(dataDir);
    const sent = await renameRequest(dataDir, '/api/auth/account-name/code');
    const phone = typeof sent.phone === 'string' ? sent.phone : null;
    printJson({ username: current.username, sms_required: true, phone });
    hint(
      `a verification code was sent to the main account's phone (${phone}) — rerun with: practi account rename ${newName} --code <code>`,
    );
    return 0;
  }
  // 带码：码 6 位数字（5 分钟有效、用一次作废）；格式不对本地就拦，请求都不发
  if (!/^\d{6}$/.test(opts.code)) {
    throw new UsageError('--code expects the 6-digit code from the SMS', RENAME_USAGE);
  }
  const renamed = await renameRequest(dataDir, '/api/auth/account-name', {
    username: newName,
    code: opts.code,
  });
  const username = typeof renamed.username === 'string' ? renamed.username : '';
  const previousUsername = typeof renamed.previousUsername === 'string' ? renamed.previousUsername : '';
  if (username === '' || previousUsername === '') {
    throw new CliError('E_HUB_ERROR', 'hub reply carries no account names — nothing to migrate locally', EXIT.FAILED);
  }
  // hub 改名成功后才动本地：迁移失败不能谎报改名失败——E_LOCAL 说清 hub 已改名、本地没挪成，
  // 并给出手工修法（令牌并不受影响，重新 login 也能按新名归档）
  let migrated: boolean;
  try {
    migrated = renameIdentity(dataDir, previousUsername, username);
  } catch (e) {
    throw new CliError(
      'E_LOCAL',
      `the account was renamed on the hub, but moving the local identity file failed (${(e as Error).message}) — ` +
        `credentials still work; move ${identityFilePath(dataDir, previousUsername)} to ${identityFilePath(dataDir, username)} ` +
        'by hand (update the "username" field inside), or run `practi login` to store the identity fresh',
      EXIT.FAILED,
    );
  }
  printJson({
    old_username: previousUsername,
    username,
    ...(migrated ? { identity_file: identityFilePath(dataDir, username) } : {}),
    identity_migrated: migrated,
  });
  return 0;
}
