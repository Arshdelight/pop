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
 * 组织与协作命令（`practi org`、`practi collaborator`、`practi transfer`，2026-12-16 组织席位）
 * 被 hub 拒绝时的专项 hint（key = hub 的 code）：一种原因一个码、理由写具体（总则第 10 条）。
 * E_SCOPE 不进表——重登命令由 scopeHint 按凭据现有的范围生成（hubFailure 的既有口径）。
 * ⑦a 的 ORG_HINTS（E_ORG_NOT_FOUND 等落点语境的）经 membershipHint 一并取到，不重复。
 */
const MEMBERSHIP_HINTS: Record<string, string> = {
  E_ACCOUNT_NOT_FOUND:
    'no account with that name — an alias is not an account and cannot be invited; check the spelling (the account name, not a display name)',
  E_ORG_MEMBER_EXISTS:
    'that account is already a member of the organization (inviting yourself counts as this too)',
  E_ORG_MEMBER_NOT_FOUND:
    'that account is not a member of the organization — `practi org members <org>` lists who is',
  E_ORG_MEMBER_QUOTA:
    'the organization is full — its member seat limit is reached; remove a member first, or raise the limit on the hub',
  E_ORG_JOIN_QUOTA:
    'you have joined the maximum number of organizations — leave one (`practi org leave <org> --yes`) before joining another',
  E_ORG_CREATE_QUOTA:
    'you have created the maximum number of organizations — dissolve or leave one first',
  E_LAST_OWNER:
    'the organization must keep exactly one owner — hand the owner role to another member (web only) or dissolve the organization (web only) first',
  E_INVITATION_NOT_FOUND:
    'no such pending invitation — it may have been withdrawn, already answered, or the id belongs to another organization or account',
  E_INVITATION_STATE:
    'the invitation is no longer pending (it was accepted, rejected or withdrawn) — `practi org invitations` / `practi collaborator invitations` list the ones still open',
  E_COLLABORATOR_REDUNDANT:
    'that account already has access — it is the instance owner, a member of the owning organization, or yourself',
  E_COLLABORATOR_QUOTA:
    'this instance is full — its collaborator seat limit is reached; remove a collaborator first',
  E_COLLABORATOR_ANONYMOUS_UNSUPPORTED:
    'an anonymous practice cannot have collaborators — make it private or public instead',
  E_COLLABORATOR_NOT_FOUND:
    'that account is not a collaborator on this instance — `practi collaborator list <owner>/<name>` lists who is',
  E_CONFIRM_MISMATCH:
    'the confirm address did not match the instance\'s current address — run the command again with the practice\'s current <owner>/<name> (an account may have been renamed since the local copy was made)',
  E_INSTANCE_ALREADY_IN_ORG:
    'the instance already belongs to an organization — only a personal practice can be transferred',
  E_ORG_GOVERNANCE_COOKIE_ONLY:
    'this is done in a web session on the hub only — an API token cannot do it; open the organization\'s page (/o/<org>?tab=settings) in a browser',
  E_INSTANCE_NOT_FOUND:
    'no instance at that address — check <owner>/<name> (`practi ls --remote` lists what you have)',
  E_FORBIDDEN:
    'you do not have the rights for this — owners and admins of the organization (or the instance owner) manage it; check your role with `practi org ls`',
  E_DUPLICATE:
    'that name is already taken (an organization name, or an instance name inside the organization) — pick a different one',
  E_NAME_REJECTED:
    'the name did not pass content review — try another one',
  E_ORG_PROTECTED:
    'that name is reserved on the hub and cannot be used for an organization — pick a different one',
  E_ORG_NAME_SAME: 'That is already the organization\'s name — nothing to rename.',
  E_ORG_RENAME_LIMIT: 'The daily rename limit for this organization is reached — try again tomorrow.',
  E_ORG_RENAME_CONFLICT:
    'The organization was renamed by someone else at the same moment — run `practi org show <org>` and retry with the current name.',
  E_CONTENT_REJECTED: 'The text did not pass content review — rephrase and retry.',
};

/** org／collaborator／transfer 的失败码 → hint；⑦a 的落点表（E_ORG_NOT_FOUND 等）一并取到。
 *  表里没有的码返回 undefined，交给 hubFailure 的通用口径。 */
export function membershipHint(code: string): string | undefined {
  return MEMBERSHIP_HINTS[code] ?? ORG_HINTS[code];
}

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
