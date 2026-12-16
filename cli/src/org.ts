import { CliError, EXIT, UsageError } from './cli/errors.js';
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

/**
 * 组织落点的成功后校验（2026-12-16 组织席位，补 ⑦a）：老 hub 对请求体里不认识的 org 键是
 * **静默忽略**的（zod 非严格、服务层只看认识的键）——带 --org 打到老 hub，内容会悄悄建到
 * 个人名下，agent 以为进了组织。四个创建入口（push 首推、new --file、fork、collection new）
 * 在带 --org 且 hub 回成功之后调这份校验（四处共用，不复制）：
 * 应答的 owner_kind 必须是 "org"（新版 hub 的创建应答恒带）；不是（缺键、或 "profile"）→
 * 抛 E_HUB_UNSUPPORTED，message 写清已经发生的事与补救（建出来的地址 + 删除命令）。
 * **调用方必须把它放在回填本地坐标之前**（push：不能把 chain.json.owner 写成组织名）。
 * subject.noun：practice ｜ collection（删除命令随之不同）；owner：落点的主人（应答里读，
 * 读不到给 null——message 退化为“建到了你的账号名下”，删除命令只带名字）。
 */
export function assertOrgLanding(
  reply: Record<string, unknown>,
  org: string | undefined,
  subject: { noun: 'practice' | 'collection'; owner: string | null; name: string },
): void {
  if (org === undefined || reply.owner_kind === 'org') return;
  const owner =
    subject.owner !== null && subject.owner !== '' ? subject.owner : null;
  const where = owner !== null ? `\`"${owner}/${subject.name}"\`` : 'your account';
  const deleteCommand =
    subject.noun === 'collection'
      ? `practi collection delete ${subject.name} --yes`
      : owner !== null
        ? `practi delete ${owner}/${subject.name} --yes`
        : `practi delete <owner>/${subject.name} --yes`;
  throw new CliError(
    'E_HUB_UNSUPPORTED',
    `this hub ignored --org — the ${subject.noun} was created under ${where} instead; delete it with \`${deleteCommand}\` if that is not what you want`,
    EXIT.FAILED,
  );
}
