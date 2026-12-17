import { authedFetch, grantedScopes, hubRefPath } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hasIdentity, NotLoggedInError } from '../cli/identity.js';
import { CliError, EXIT, UsageError, hubFailure, scopeHint } from '../cli/errors.js';
import { membershipHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { findRepoFromCwd, saveChain, type Repo } from '../practice.js';
import { parseCloneRef } from './clone.js';
// 组织名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';

/**
 * practi transfer [<owner>/<name>] --to <org> --yes：把个人名下的实践转入组织
 * （2026-12-16 组织席位）。POST /api/v1/instances/<ref>/transfer，body { org, confirm }——
 * confirm 是实例的**现用**全址（hub 按“<主人现用账号名>/<实例名>”全等比对；账号在别处
 * 改过名的旧副本会回 400 E_CONFIRM_MISMATCH，hint 让用现用地址再试）。
 * 危险档（practice:delete）本地预检照 delete.ts：没有身份不发请求；范围已知且缺 →
 * E_SCOPE（3）带完整重登命令。成功后本地副本跟进：当前目录的本地实践就是被转的那个
 * （chain.json 的 owner/name 与坐标一致，不分大小写）→ owner 改成应答的组织现用名，
 * 输出带 local_owner_updated: true；否则 false 并在 stderr 提示别的机器上的副本要手改。
 * 组织名下的实例转不出去（E_INSTANCE_ALREADY_IN_ORG）；hub 404（地址已不解析）原样报错
 * ——不进 healRenamedOwner 那条“账号改名”的路（本命令不发视图请求，无从误判）。
 */

export interface TransferOpts {
  dataDir?: string;
  positional: string[];
  /** --to <org>：转入的组织（必给） */
  to?: string;
  yes?: boolean;
}

const TRANSFER_USAGE = 'transfer [<owner>/<name>] --to <org> --yes';

export async function runTransfer(opts: TransferOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (opts.positional.length > 1) {
    throw new UsageError('transfer takes at most one positional: the practice address <owner>/<name>', TRANSFER_USAGE);
  }
  // 坐标：显式给了就解析；没给就用当前目录的本地实践（不是实践 → E_USAGE）
  let owner: string;
  let name: string;
  let local: Repo | null = null;
  const address = opts.positional[0];
  if (address !== undefined) {
    const parsed = parseCloneRef(address);
    if (parsed === null || parsed.owner === undefined || parsed.seq !== undefined || parsed.branch !== undefined) {
      throw new UsageError('transfer takes the practice address <owner>/<name> (a personal practice — one already in an organization cannot transfer)', TRANSFER_USAGE);
    }
    owner = parsed.owner;
    name = parsed.name;
  } else {
    local = findRepoFromCwd(process.cwd());
    if (local === null) {
      throw new UsageError('transfer needs a practice — give its <owner>/<name>, or run inside a practice folder', TRANSFER_USAGE);
    }
    if (local.chain.owner === null) {
      throw new UsageError(`"${local.chain.name}" has no hub owner yet — \`practi push\` first, then transfer`, TRANSFER_USAGE);
    }
    owner = local.chain.owner;
    name = local.chain.name;
  }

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

  // 本地副本跟进：当前目录的本地实践就是被转的那个（chain.json 的 owner/name 与坐标一致，
  // 不分大小写）→ owner 改成应答的组织现用名并落盘；hub 应答没给 owner（不该发生）不乱写
  const newOwner = typeof body.owner === 'string' && body.owner !== '' ? body.owner : null;
  let localUpdated = false;
  if (newOwner !== null) {
    const here = local ?? findRepoFromCwd(process.cwd());
    if (
      here !== null &&
      here.chain.name.toLowerCase() === name.toLowerCase() &&
      here.chain.owner !== null &&
      here.chain.owner.toLowerCase() === owner.toLowerCase()
    ) {
      here.chain.owner = newOwner;
      saveChain(here);
      localUpdated = true;
    }
  }
  if (!localUpdated) {
    hint(
      `no matching local copy of ${owner}/${name} here — copies on other machines need their chain.json owner changed to the organization's current name (${newOwner ?? org})`,
    );
  }
  printJson({ ...body, local_owner_updated: localUpdated });
  return 0;
}
