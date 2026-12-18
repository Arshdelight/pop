import { authedFetch, grantedScopes, hubRefPath, resolveInstanceOwner } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError, hubFailure } from '../cli/errors.js';
import { membershipHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';
// 账号名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';

/**
 * practi collaborator：实例的协作者（2026-12-16 组织席位）。viewer 可读可讨论，editor
 * 另可 push、建删分支。邀请要被邀人本人接受（accept/reject）。匿名实践没有协作者、
 * 实例主人与所在组织的成员本来就是“有权限的人”——hub 以 E_COLLABORATOR_* 系列码区分，
 * CLI 经 membershipHint 配专项 hint。输出契约：list/members 类包成 { results }，
 * 其余子命令是 hub 应答原样；`--yes` 缺失是 E_USAGE（64，不发请求）；账号名发请求前
 * 先过 SDK 名字规则（不合规 E_USAGE，省一次往返）。
 */

export type CollaboratorAction = 'list' | 'invite' | 'role' | 'remove' | 'invitations' | 'accept' | 'reject';

export interface CollaboratorOpts {
  dataDir?: string;
  action: CollaboratorAction;
  positional: string[];
  /** invite：--role（viewer｜editor，缺省 viewer） */
  role?: string;
  /** remove：--yes */
  yes?: boolean;
}

const USAGES: Record<CollaboratorAction, string> = {
  list: 'collaborator list <ref>',
  invite: 'collaborator invite <ref> <account> [--role viewer|editor]',
  role: 'collaborator role <ref> <account> <viewer|editor>',
  remove: 'collaborator remove <ref> <account> --yes',
  invitations: 'collaborator invitations',
  accept: 'collaborator accept <id>',
  reject: 'collaborator reject <id>',
};

/** 账号名发请求前的本地预检（SDK names，1-20 码点）：不合规 → E_USAGE 64 不发请求 */
function checkAccount(raw: string | undefined, usage: string): string {
  if (raw === undefined || raw === '') {
    throw new UsageError('give the account name', usage);
  }
  const v = validateNameInput(raw, { maxLength: ACCOUNT_NAME_MAX });
  if (!v.ok) {
    throw new UsageError(
      `"${raw}" is not a valid account name — 1-${ACCOUNT_NAME_MAX} characters of Unicode letters, digits and combining marks, hyphens or underscores inside`,
      usage,
    );
  }
  return v.value;
}

/** 实例坐标：`<owner>/<name>`，或裸 <名>＝我自己的实例（owner 由登录账号补全）；匿名实践
 *  没有协作者（三段地址不收）、分支段不认。 */
async function takeRef(dataDir: string, raw: string | undefined, usage: string): Promise<{ owner: string; name: string }> {
  const parsed = raw !== undefined ? parseCloneRef(raw) : null;
  if (!parsed || parsed.seq !== undefined || parsed.branch !== undefined) {
    throw new UsageError('give the instance address <owner>/<name> — or a bare <name> of your own', usage);
  }
  const owner = await resolveInstanceOwner(dataDir, hubUrl(), parsed.owner);
  return { owner, name: parsed.name };
}

/** collaborator 各接口的统一出口：带凭据发请求（practice:write 非危险档，本地不做范围
 *  预检——AK 与 PRACTI_TOKEN 不带范围，判不了，由 hub 的 403 来分），非 2xx 一律
 *  hubFailure，协作类错误码配 membershipHint 的专项 hint */
async function collabRequest(
  dataDir: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await authedFetch(dataDir, path, {
    method,
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof resBody.code === 'string' ? resBody.code : '';
    throw await hubFailure(res, membershipHint(code), grantedScopes(dataDir));
  }
  return resBody;
}

export async function runCollaborator(opts: CollaboratorOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const action = opts.action;
  const usage = USAGES[action];

  switch (action) {
    case 'list': {
      const { owner, name } = await takeRef(dataDir, opts.positional[0], usage);
      const rows = await collabRequest(dataDir, 'GET', `/api/v1/instances/${hubRefPath(owner, name)}/collaborators`);
      printJson({ results: Array.isArray(rows) ? rows : [] });
      return 0;
    }
    case 'invite': {
      if (opts.positional.length < 2) {
        throw new UsageError('invite takes the instance address and the account to invite', usage);
      }
      const { owner, name } = await takeRef(dataDir, opts.positional[0], usage);
      const account = checkAccount(opts.positional[1], usage);
      if (opts.role !== undefined && opts.role !== 'viewer' && opts.role !== 'editor') {
        throw new UsageError('--role expects viewer or editor (default: viewer)', usage);
      }
      const created = await collabRequest(
        dataDir,
        'POST',
        `/api/v1/instances/${hubRefPath(owner, name)}/collaborators`,
        { account, role: opts.role ?? 'viewer' },
      );
      hint('the invitee accepts it themselves — they list it with `practi collaborator invitations` and run `practi collaborator accept <id>`');
      printJson(created);
      return 0;
    }
    case 'role': {
      if (opts.positional.length < 3) {
        throw new UsageError('role takes the instance address, the account and the new role (viewer|editor)', usage);
      }
      const { owner, name } = await takeRef(dataDir, opts.positional[0], usage);
      const account = checkAccount(opts.positional[1], usage);
      const role = opts.positional[2]!;
      if (role !== 'viewer' && role !== 'editor') {
        throw new UsageError('the new role is viewer or editor', usage);
      }
      printJson(
        await collabRequest(
          dataDir,
          'PATCH',
          `/api/v1/instances/${hubRefPath(owner, name)}/collaborators/${encodeURIComponent(account)}`,
          { role },
        ),
      );
      return 0;
    }
    case 'remove': {
      if (opts.positional.length < 2) {
        throw new UsageError('remove takes the instance address and the account to remove', usage);
      }
      const raw = opts.positional[0]!;
      const { owner, name } = await takeRef(dataDir, raw, usage);
      const account = checkAccount(opts.positional[1], usage);
      if (opts.yes !== true) {
        throw new UsageError(
          `this removes ${account} as a collaborator from ${owner}/${name} — their access ends.\nre-run with --yes to confirm.`,
          `collaborator remove ${raw} ${account} --yes`,
        );
      }
      printJson(
        await collabRequest(dataDir, 'DELETE', `/api/v1/instances/${hubRefPath(owner, name)}/collaborators/${encodeURIComponent(account)}`),
      );
      return 0;
    }
    case 'invitations': {
      // 发给本人的实例邀请（{ results }）
      printJson(await collabRequest(dataDir, 'GET', '/api/v1/instances/invitations'));
      return 0;
    }
    case 'accept':
    case 'reject': {
      const id = opts.positional[0];
      if (id === undefined || id === '') {
        throw new UsageError(`${action} takes the invitation id (from \`practi collaborator invitations\`)`, usage);
      }
      printJson(await collabRequest(dataDir, 'POST', `/api/v1/instances/invitations/${encodeURIComponent(id)}/${action}`));
      return 0;
    }
  }
}
