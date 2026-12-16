/**
 * hub 短信码、改名与别名类错误的专项 hint（key = hub 的 code；code 本身原样透传不改写）。
 * account rename 与 alias 命令共用这张表，不要复制。
 * 429 的两个码（rateLimited、smsQuotaExhausted）不给 hint。
 */
export const HUB_HINTS: Record<string, string> = {
  smsCodeInvalid: 'wrong or expired code — run without --code first to send a new one',
  noVerificationMethod: 'the main account has no phone number to verify by SMS',
  smsSendFailed: 'the SMS could not be sent — try again',
  E_DELETION_SCHEDULED:
    'this account has a deletion scheduled (cooling-off period) — renaming is paused until the scheduled deletion is cancelled',
  accountNameTaken: 'the new name is already taken by another account — pick a different name',
  accountNameChangeLimit:
    'the account-name change limit is reached — the first change is free, later ones once every 2 years; try again when the window allows',
  E_ALIAS_NOT_FOUND:
    'no alias with that name under this account — run `practi alias list` to see the current names',
  E_ALIAS_COLLISION:
    'some practice names exist under both the main namespace and this alias — rename one side first (`practi set <main-account>/<name> --name <new-name>` or `practi collection set … --name …`), then delete the alias',
};

/**
 * 组织落点（2026-12-16 组织席位）：带 `--org` 的创建请求被 hub 拒绝时的专项 hint
 * （key = hub 的 code）。push（首推）、new --file、fork、collection new 共用——经
 * `orgLandingHint` 取用；E_FORBIDDEN 只在带 org 的请求上给（别的语境的 403 另有含义，
 * 不进通用表）。
 */
const ORG_HINTS: Record<string, string> = {
  E_ORG_NOT_FOUND:
    'the organization does not exist, or it is private and you are not a member — check the name, or ask an owner or admin of the organization to add you',
  E_ORG_ALIAS_UNSUPPORTED:
    'content in an organization carries no alias signature — drop the alias (or clear PRACTI_ALIAS / the `practi alias use` record) and retry',
  E_ORG_ANONYMOUS_UNSUPPORTED:
    'content in an organization cannot go anonymous — make it private or public instead',
};

/** 建到组织的 403（公开组织的非成员）：只有组织成员能往里建内容。常量单独导出——
 *  四个创建入口在带 org 的请求上按码取用，不带 org 的 403 不受影响 */
export const ORG_FORBIDDEN_HINT =
  'only members of the organization can create content in it — ask an owner or admin to add you as a member, or drop --org to create under your own account';

/**
 * 带 `--org` 的创建请求的失败码 → 能照着做的 hint（org 没给时恒 undefined，调用处不用分叉）。
 * 应答不带 code 的失败按“这个 hub 不支持组织”提示、不写版本号（hub 的发版号未定）；
 * E_SCHEMA **不**按不支持提示——新版 hub 的字段校验错误（422）也是 E_SCHEMA，提示成
 * “不支持组织”会把名字不合规之类的真原因盖掉；老 hub 对不认识的 org 键是静默忽略
 * （不会回 E_SCHEMA），落点没进组织由创建成功后的落点校验兜（见 org.ts）。
 * 其余未知码原样交给 hubFailure 的通用口径。
 */
export function orgLandingHint(code: string | null, orgGiven: boolean): string | undefined {
  if (!orgGiven) return undefined;
  if (code === 'E_FORBIDDEN') return ORG_FORBIDDEN_HINT;
  if (code === null) return 'this hub does not support organizations';
  return ORG_HINTS[code];
}

/**
 * 别名请求被 hub 拒绝时，各个码对应的具体理由与下一步（key = hub 的 code）。2026-12-12 用户定：
 * “只要建不出来，给到 agent 的报错码一定要把理由写具体，不然 agent 不知道是具体为什么。”
 * hub 的原话太短（“That name is already taken”“Alias limit reached”），所以 reason 进 message、
 * hint 是能照着做的下一步；code 仍原样透传——一种原因一个码，agent 按码分支。
 * `--alias <名>` 查无就建（client.ts 的 authedFetchSigned）与 `practi alias create|rename` 共用这张表。
 * E_SCOPE 不给 hint：重登命令由 scopeHint 按凭据现有的范围生成。rateLimited 只在别名请求上给 hint。
 */
export const ALIAS_FAILURES: Record<string, { reason: string; hint?: string }> = {
  E_SCHEMA: {
    reason: 'this is not a valid alias name — 1-20 characters of Unicode letters, digits and combining marks, hyphens or underscores inside',
    hint: 'pick a valid name and run again',
  },
  E_ALIAS_PROTECTED: {
    reason: 'this name is reserved on the hub and cannot be used as an alias',
    hint: 'pick a different name',
  },
  E_ALIAS_FORBIDDEN: {
    reason: 'this name is already another account’s alias',
    hint: 'pick a different name, or sign with one of your own (`practi alias list`)',
  },
  E_ALIAS_NAME_TAKEN: {
    reason: 'this name is already taken — it is in use as an account name or as an alias',
    hint: 'pick a different name, or sign with one of your own (`practi alias list`)',
  },
  E_ALIAS_LIMIT: {
    reason: 'this account already has the maximum number of aliases',
    hint: 'sign as the main account with --alias "", or free a name first — `practi alias delete <name>` moves that alias’s content to the main account name',
  },
  aliasAttemptLimit: {
    reason:
      'this account has used up today’s allowance of alias changes (creating, renaming and deleting all count; it resets at midnight Beijing time)',
    hint: 'until it resets, sign with an alias you already have (`practi alias list`) or as the main account with --alias ""',
  },
  rateLimited: {
    reason: 'too many alias changes from this account within a minute',
    hint: 'wait about a minute and run the command again',
  },
  E_SCOPE: {
    reason: 'this credential has no profile:write scope, which alias operations need',
  },
  E_ALIAS_FAILED: {
    reason: 'the hub ran into an error of its own while handling the alias request',
    hint: 'run the command again; if it keeps failing, the hub is having trouble',
  },
};
