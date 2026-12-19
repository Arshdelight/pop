import fs from 'node:fs';
import path from 'node:path';
import { authedFetch, authedRequest, grantedScopes } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { membershipHint } from '../cli/hub-hints.js';
import { parsePublishPermissions, publishKindsOf } from '../cli/permissions.js';
import { hint, printJson } from '../cli/output.js';
// 组织名／账号名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';
// 头像上传与账号/别名头像同一条流水线（上限、MIME 表、multipart 拼法共用 account.ts 这一份，别复制）
import { AVATAR_MIME, AVATAR_MAX_BYTES, buildMultipart } from './account.js';

/**
 * practi org：组织（2026-12-16 组织席位）的命令行面——成员名册、邀请与组织的实践。
 * 组织治理里只有所有权转让与解散在 hub 只开网页会话（Bearer 一律 403
 * E_ORG_GOVERNANCE_COOKIE_ONLY）：transfer/dissolve 两个子命令**不调 hub**，本地直接报
 * E_WEB_ONLY，message/hint 与 details.web_url 带上组织的网页设置页地址；改名与改资料/
 * 发布权限走 PATCH /api/v1/orgs/<org>（Bearer 带 org:manage 就能调，默认登录集里有）。
 * 读走 GET、写走统一出口 orgRequest（非 2xx 按 membershipHint 配专项 hint 抛 hubFailure）。
 * 输出契约（docs/output-contract.md）：hub 应答原样（hub 给数组的 members/list 类包成
 * { results }）；`--yes` 缺失是 E_USAGE（64，不发请求），文案说清后果并给重跑命令；
 * 组织名与账号名发请求前先过 SDK 名字规则（不合规 E_USAGE，省一次往返）。
 */

export type OrgAction =
  | 'ls' | 'show' | 'create' | 'instances' | 'members' | 'invite' | 'withdraw'
  | 'role' | 'remove' | 'leave' | 'invitations' | 'accept' | 'reject'
  | 'transfer' | 'dissolve' | 'rename' | 'set' | 'avatar';

export interface OrgOpts {
  dataDir?: string;
  action: OrgAction;
  positional: string[];
  /** create：--bio */
  bio?: string;
  /** set：--permissions（public/anonymous 的逗号列表或 none，见 parsePublishPermissions） */
  permissions?: string;
  /** invite：--role（member｜admin，缺省 member） */
  role?: string;
  /** withdraw/remove/leave：--yes */
  yes?: boolean;
  /** avatar：--remove（删组织头像，幂等；与文件两形态互斥） */
  avatarRemove?: boolean;
}

const USAGES: Record<OrgAction, string> = {
  ls: 'org ls',
  show: 'org show <org>',
  create: 'org create <name> [--bio <text>]',
  instances: 'org instances <org>',
  members: 'org members <org>',
  invite: 'org invite <org> <account> [--role member|admin]',
  withdraw: 'org withdraw <org> <id> --yes',
  role: 'org role <org> <account> <member|admin>',
  remove: 'org remove <org> <account> --yes',
  leave: 'org leave <org> --yes',
  invitations: 'org invitations [<org>]',
  accept: 'org accept <id>',
  reject: 'org reject <id>',
  transfer: 'org transfer <org>',
  dissolve: 'org dissolve <org>',
  rename: 'org rename <org> <new-name>',
  set: 'org set <org> [--bio <text>] [--permissions public,anonymous|none]',
  avatar: 'org avatar <org> <file> | org avatar <org> --remove',
};

/** 治理两个子命令（只在网页做）的一句话；transfer 的所有权变动同一页 */
const WEB_ONLY_PHRASES: Partial<Record<OrgAction, string>> = {
  transfer: 'organization transfer is web-only',
  dissolve: 'organization dissolution is web-only',
};

/** 组织名／账号名发请求前的本地预检（SDK names，1-20 码点）：不合规 → E_USAGE 64 不发请求；
 *  返回归一后的名字（与 hub 同一套规则） */
function checkName(raw: string, kind: 'organization' | 'account', usage: string): string {
  const v = validateNameInput(raw, { maxLength: ACCOUNT_NAME_MAX });
  if (!v.ok) {
    throw new UsageError(
      `"${raw}" is not a valid ${kind} name — 1-${ACCOUNT_NAME_MAX} characters of Unicode letters, digits and combining marks, hyphens or underscores inside`,
      usage,
    );
  }
  return v.value;
}

function takeOrg(positional: string[], usage: string): string {
  const raw = positional[0];
  if (raw === undefined || raw === '') {
    throw new UsageError('give the organization name', usage);
  }
  return checkName(raw, 'organization', usage);
}

function takeAccount(raw: string | undefined, usage: string): string {
  if (raw === undefined || raw === '') {
    throw new UsageError('give the account name', usage);
  }
  return checkName(raw, 'account', usage);
}

/** --yes 缺失（照 delete.ts 的写法：说清后果、给出重跑的命令） */
function requireYes(yes: boolean | undefined, consequence: string, rerun: string): void {
  if (yes !== true) {
    throw new UsageError(`${consequence}\nre-run with --yes to confirm.`, rerun);
  }
}

/** org 各接口的统一出口：带凭据发请求（org:manage 非危险档，本地不做范围预检——AK 与
 *  PRACTI_TOKEN 不带范围，判不了，由 hub 的 403 来分），非 2xx 一律 hubFailure；
 *  组织与协作类错误码配 membershipHint 的专项 hint（E_SCOPE 的重登命令由 hubFailure 自动给） */
async function orgRequest(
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

/** 治理两子命令（transfer/dissolve）的统一出口：不调 hub，直接报 E_WEB_ONLY——message/hint
 *  带组织的网页设置页（hub 的 API 与网页同源），details 给 { web_url } 让 agent 能直接打开 */
function webOnlyError(phrase: string, org: string): CliError {
  const webUrl = `${hubUrl()}/o/${encodeURIComponent(org)}?tab=settings`;
  const message = `${phrase} — open ${webUrl} in a browser (an API token cannot do it)`;
  return new CliError(
    'E_WEB_ONLY',
    message,
    EXIT.FAILED,
    [{ code: 'E_WEB_ONLY', message, web_url: webUrl }],
    undefined,
    message,
  );
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

export async function runOrg(opts: OrgOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const action = opts.action;
  const usage = USAGES[action];

  // 治理两个子命令：不调 hub（连 hub 也是 403 E_ORG_GOVERNANCE_COOKIE_ONLY），本地直接指网页
  const webOnlyPhrase = WEB_ONLY_PHRASES[action];
  if (webOnlyPhrase !== undefined) {
    const org = opts.positional[0];
    if (org === undefined || org.trim() === '') {
      throw new UsageError(`org ${action} takes the organization name — the change is done on the hub's web pages`, usage);
    }
    throw webOnlyError(webOnlyPhrase, org.trim());
  }

  switch (action) {
    case 'ls': {
      // GET /api/auth/me 的 memberships：{ results: [{ org, role }] }，按组织名排序；
      // 旧版 hub 没有这个键 → { results: [] }
      const me = await orgRequest(dataDir, 'GET', '/api/auth/me');
      const rows = Array.isArray(me.memberships) ? (me.memberships as Record<string, unknown>[]) : [];
      const results = rows
        .flatMap((r) => {
          const org = text(r.org);
          return org !== null ? [{ org, role: text(r.role) }] : [];
        })
        .sort((a, b) => a.org.localeCompare(b.org));
      printJson({ results });
      return 0;
    }
    case 'show': {
      const org = takeOrg(opts.positional, usage);
      printJson(await orgRequest(dataDir, 'GET', `/api/v1/orgs/${encodeURIComponent(org)}`));
      return 0;
    }
    case 'create': {
      const raw = opts.positional[0];
      if (raw === undefined || raw === '') {
        throw new UsageError('give the organization name', usage);
      }
      const name = checkName(raw, 'organization', usage);
      const body: Record<string, unknown> = { name };
      if (opts.bio !== undefined) body.bio = opts.bio;
      printJson(await orgRequest(dataDir, 'POST', '/api/v1/orgs', body));
      return 0;
    }
    case 'instances': {
      const org = takeOrg(opts.positional, usage);
      printJson(await orgRequest(dataDir, 'GET', `/api/v1/orgs/${encodeURIComponent(org)}/instances`));
      return 0;
    }
    case 'members': {
      const org = takeOrg(opts.positional, usage);
      const rows = await orgRequest(dataDir, 'GET', `/api/v1/orgs/${encodeURIComponent(org)}/members`);
      printJson({ results: Array.isArray(rows) ? rows : [] });
      return 0;
    }
    case 'invite': {
      if (opts.positional.length < 2) {
        throw new UsageError('invite takes the organization and the account to invite', usage);
      }
      const org = takeOrg(opts.positional, usage);
      const account = takeAccount(opts.positional[1], usage);
      if (opts.role !== undefined && opts.role !== 'member' && opts.role !== 'admin') {
        throw new UsageError('--role expects member or admin (default: member)', usage);
      }
      const created = await orgRequest(dataDir, 'POST', `/api/v1/orgs/${encodeURIComponent(org)}/invitations`, {
        account,
        role: opts.role ?? 'member',
      });
      hint('the invitee accepts it themselves — they list it with `practi org invitations` and run `practi org accept <id>`');
      printJson(created);
      return 0;
    }
    case 'withdraw': {
      if (opts.positional.length < 2 || opts.positional[1] === '') {
        throw new UsageError('withdraw takes the organization and the invitation id', usage);
      }
      const org = takeOrg(opts.positional, usage);
      const id = opts.positional[1]!;
      requireYes(
        opts.yes,
        `this withdraws the pending invitation ${id} of ${org}.`,
        `org withdraw ${org} ${id} --yes`,
      );
      printJson(
        await orgRequest(dataDir, 'DELETE', `/api/v1/orgs/${encodeURIComponent(org)}/invitations/${encodeURIComponent(id)}`),
      );
      return 0;
    }
    case 'role': {
      if (opts.positional.length < 3) {
        throw new UsageError('role takes the organization, the account and the new role (member|admin)', usage);
      }
      const org = takeOrg(opts.positional, usage);
      const account = takeAccount(opts.positional[1], usage);
      const role = opts.positional[2]!;
      if (role !== 'member' && role !== 'admin') {
        throw new UsageError('the new role is member or admin', usage);
      }
      printJson(
        await orgRequest(dataDir, 'PATCH', `/api/v1/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(account)}`, { role }),
      );
      return 0;
    }
    case 'remove': {
      if (opts.positional.length < 2) {
        throw new UsageError('remove takes the organization and the account to remove', usage);
      }
      const org = takeOrg(opts.positional, usage);
      const account = takeAccount(opts.positional[1], usage);
      requireYes(
        opts.yes,
        `this removes ${account} from ${org} — their membership ends (content they created there stays).`,
        `org remove ${org} ${account} --yes`,
      );
      printJson(await orgRequest(dataDir, 'DELETE', `/api/v1/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(account)}`));
      return 0;
    }
    case 'leave': {
      const org = takeOrg(opts.positional, usage);
      requireYes(
        opts.yes,
        `this leaves ${org} — you lose your membership and everything it allowed.`,
        `org leave ${org} --yes`,
      );
      printJson(await orgRequest(dataDir, 'POST', `/api/v1/orgs/${encodeURIComponent(org)}/leave`));
      return 0;
    }
    case 'invitations': {
      if (opts.positional.length > 1) {
        throw new UsageError('invitations takes at most one positional: the organization', usage);
      }
      const org = opts.positional[0];
      // 不带参数：发给本人的待处理邀请；带 <org>：本组织发出的待接受邀请（owner/admin 可读）
      const reply =
        org === undefined
          ? await orgRequest(dataDir, 'GET', '/api/v1/orgs/invitations')
          : await orgRequest(dataDir, 'GET', `/api/v1/orgs/${encodeURIComponent(checkName(org, 'organization', usage))}/invitations`);
      printJson(reply);
      return 0;
    }
    case 'accept':
    case 'reject': {
      const id = opts.positional[0];
      if (id === undefined || id === '') {
        throw new UsageError(`${action} takes the invitation id (from \`practi org invitations\`)`, usage);
      }
      printJson(await orgRequest(dataDir, 'POST', `/api/v1/orgs/invitations/${encodeURIComponent(id)}/${action}`));
      return 0;
    }
    case 'rename': {
      // 改名走 PATCH（org:manage）：新名先过本地预检，与旧名归一后相同就不发请求
      if (opts.positional.length < 2 || opts.positional[1] === '') {
        throw new UsageError('rename takes the organization and the new name', usage);
      }
      const org = takeOrg(opts.positional, usage);
      const name = checkName(opts.positional[1]!, 'organization', usage);
      if (name === org) {
        throw new UsageError(`"${name}" is already the organization's name — nothing to rename`, usage);
      }
      printJson(await orgRequest(dataDir, 'PATCH', `/api/v1/orgs/${encodeURIComponent(org)}`, { name }));
      hint(`the old address /o/${org} now redirects to /o/${name}`);
      return 0;
    }
    case 'set': {
      // 改资料/发布权限走 PATCH（org:manage）：两个选项至少给一个；--permissions 的取值
      // 校验在 parsePublishPermissions（非法 E_USAGE 64 不发请求），归一成两布尔整组替换
      // （只有组织所有者能改——非所有者由 hub 的 403 E_ORG_OWNER_ONLY 分，hint 在表里）
      const org = takeOrg(opts.positional, usage);
      if (opts.bio === undefined && opts.permissions === undefined) {
        throw new UsageError(
          'give at least one of --bio <text> or --permissions public,anonymous|none — nothing to change',
          usage,
        );
      }
      const body: Record<string, unknown> = {};
      if (opts.bio !== undefined) body.bio = opts.bio; // "" 原样发送＝清空简介
      if (opts.permissions !== undefined) body.permissions = parsePublishPermissions(opts.permissions, usage);
      printJson(await orgRequest(dataDir, 'PATCH', `/api/v1/orgs/${encodeURIComponent(org)}`, body));
      if (body.permissions !== undefined) {
        const kinds = publishKindsOf(body.permissions as { public: boolean; anonymous: boolean });
        hint(
          kinds !== ''
            ? `this organization now publishes: ${kinds}`
            : 'this organization now publishes nothing — its content stays private',
        );
      }
      return 0;
    }
    case 'avatar': {
      // 组织头像（规格 4.4）：照 alias avatar 的做法——本地拦名字/扩展名/读不到/空文件/
      // 超 5MB，手工拼 multipart POST（字段 file）；--remove 走 DELETE（hub 幂等，本来就
      // 没有也回 ok）。两个形态互斥，都不给 → UsageError。输出与另两个头像命令同形：
      // { avatar_url }（hub 的组织端点回的是 avatarUrl／{ ok: true }，这里归一），失败一律
      // 统一错误出口（查无 404、非管理员 403 等，membershipHint 配专项 hint）
      const org = checkName(opts.positional[0] ?? '', 'organization', usage);
      const file = opts.positional[1];
      if (opts.avatarRemove === true && file !== undefined) {
        throw new UsageError('give a file or --remove, not both', usage);
      }
      if (opts.avatarRemove !== true && file === undefined) {
        throw new UsageError('give an image file, or --remove to drop the organization avatar', usage);
      }
      if (opts.avatarRemove === true) {
        await orgRequest(dataDir, 'DELETE', `/api/v1/orgs/${encodeURIComponent(org)}/avatar`);
        printJson({ avatar_url: null });
        return 0;
      }
      const mime = AVATAR_MIME[path.extname(file!).toLowerCase()];
      if (mime === undefined) {
        throw new UsageError(`unsupported file type — use png, jpeg, webp or gif, got "${path.basename(file!)}"`, usage);
      }
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(file!);
      } catch (e) {
        throw new UsageError(`file cannot be read: ${(e as Error).message}`, usage);
      }
      if (bytes.length === 0) {
        throw new UsageError('the file is empty', usage);
      }
      if (bytes.length > AVATAR_MAX_BYTES) {
        throw new UsageError(`file is ${bytes.length} bytes — the hub allows up to ${AVATAR_MAX_BYTES} (5 MB)`, usage);
      }
      const { boundary, body } = buildMultipart(path.basename(file!), mime, bytes);
      const res = await authedRequest(dataDir, `/api/v1/orgs/${encodeURIComponent(org)}/avatar`, {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body,
      });
      const text = res.bytes.toString('utf8');
      if (!res.ok) {
        // 非 2xx 统一错误出口：hub 的 code、status、message（审核拒绝、额度用尽、非管理员
        // 要看原话）；组织类错误码的专项 hint 照 orgRequest 既有口径
        let errorBody: Record<string, unknown> = {};
        try {
          errorBody = JSON.parse(text) as Record<string, unknown>;
        } catch {
          errorBody = {};
        }
        const code = typeof errorBody.code === 'string' ? errorBody.code : '';
        throw await hubFailure({ status: res.status, json: async () => errorBody }, membershipHint(code), grantedScopes(dataDir));
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const avatarUrl = typeof parsed.avatarUrl === 'string' ? parsed.avatarUrl : '';
      if (avatarUrl === '') {
        throw new CliError('E_HUB_ERROR', 'hub reply carries no avatarUrl', EXIT.FAILED);
      }
      printJson({ avatar_url: avatarUrl });
      return 0;
    }
    default: {
      // 治理两个子命令（transfer/dissolve）在进 switch 之前已拦下；类型收口的兜底
      throw new CliError('E_INTERNAL', `org ${action} is not implemented`, EXIT.FAILED);
    }
  }
}
