import { UsageError } from './cli/errors.js';
import { resolveSigning } from './signature.js';

/**
 * 组织落点（2026-12-16 组织席位）：`--org <组织名>` 把创建型命令的落点指到组织名下
 * （push 仅首推、new 仅 --file、fork、collection new 四个入口共用这份预检）。
 * 组织里的内容没有别名署名（hub 回 400 E_ORG_ALIAS_UNSUPPORTED）——所以 --org 与
 * 非主名署名（显式 --alias 非空、PRACTI_ALIAS、`practi alias use` 的本机记录）同给
 * 在本地拦下（E_USAGE、退出 64、不发请求），不让 agent 去撞 hub 的 400。
 * 返回归一后的组织名（去首尾空白）；org 没给返回 undefined（调用处不用分叉）。
 */
export function resolveOrgLanding(
  dataDir: string,
  org: string | undefined,
  aliasOpt: string | undefined,
  usage?: string,
): string | undefined {
  if (org === undefined) return undefined;
  const name = org.trim();
  if (name === '') {
    throw new UsageError('--org expects an organization name — drop the flag to create under your own account', usage);
  }
  const signing = resolveSigning(dataDir, aliasOpt);
  if (signing.name !== '') {
    throw new UsageError(
      `content in an organization carries no alias signature — the signature "${signing.name}" is in the way: drop --alias and unset PRACTI_ALIAS (or clear the \`practi alias use\` record) before retrying with --org`,
      usage,
    );
  }
  return name;
}
