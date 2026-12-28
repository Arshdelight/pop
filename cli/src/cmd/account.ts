import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { authedFetch, authedRequest, grantedScopes, requireIdentity } from '../client.js';
import { defaultDataDir } from '../state.js';
import {
  currentIdentityKey,
  identityFilePath,
  identityKeyOf,
  listIdentities,
  listIdentityNames,
  renameIdentity,
  setCurrentIdentity,
  updateIdentityUsername,
  type Identity,
} from '../credentials.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { HUB_HINTS } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
// account use 的名字匹配归一（trim→NFKC→小写；与身份存档里的 username 同源）
import { normalizeName } from '@arshdelight/pop-sdk/names';

export interface AccountRenameOpts {
  dataDir?: string;
  positional: string[];
  /** --code（主账户手机收到的 6 位验证码）；不带＝只发码 */
  code?: string;
}

const RENAME_USAGE = 'account rename <new-name> [--code <code>]';

/** account 各接口的统一出口：带凭据发请求（本地不做范围预检——AK 与
 *  PRACTI_TOKEN 不带范围，判不了，由 hub 的 403 来分），非 2xx 一律 hubFailure。
 *  hub 的 code 原样透传；短信码与改名类错误带 HUB_HINTS 的专项 hint；
 *  E_SCOPE 的 hint 由 hubFailure 按契约自动生成（profile:write 不是危险范围） */
async function accountRequest(
  dataDir: string,
  method: 'POST' | 'PATCH',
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
    throw await hubFailure(res, HUB_HINTS[code], grantedScopes(dataDir));
  }
  return resBody;
}

/**
 * practi account rename <新名> [--code <验证码>]（2026-12-07 账号名可改）：改**当前身份**
 * 的账号名——主账户改自己，子账户改自己（码都发主账户手机）。两步：不带 --code 只发验证码
 * （agent 跑一次拿 phone、向人要码、再带 --code 跑）；带 --code 验码改名。改名不吊销任何
 * 凭据——令牌照旧可用。本地收尾按档案布局分两路（2026-12-28 定案：档案按 userId 归档）：
 * v2 档案只原地更新 username 字段（文件名＝userId 不动、署名表键不动）；v1 旧档走文件迁移
 * （挪文件、重指指针、迁署名键）。PRACTI_TOKEN、旧单文件凭据没有档案可动，
 * identity_migrated 为 false。
 */
export async function runAccountRename(opts: AccountRenameOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const newName = opts.positional[0]!;
  // 不带码：只发验证码（发到主账户手机），不改名
  if (opts.code === undefined) {
    const current = requireIdentity(dataDir);
    const sent = await accountRequest(dataDir, 'POST', '/api/auth/account-name/code');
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
  const renamed = await accountRequest(dataDir, 'POST', '/api/auth/account-name', {
    username: newName,
    code: opts.code,
  });
  const username = typeof renamed.username === 'string' ? renamed.username : '';
  const previousUsername = typeof renamed.previousUsername === 'string' ? renamed.previousUsername : '';
  if (username === '' || previousUsername === '') {
    throw new CliError('E_HUB_ERROR', 'hub reply carries no account names — nothing to migrate locally', EXIT.FAILED);
  }
  // hub 改名成功后才动本地：迁移失败不能谎报改名失败——E_LOCAL 说清 hub 已改名、本地没挪成，
  // 并给出手工修法（令牌并不受影响；v2 档案再跑一次 `practi me` 就会把 username 补上）
  const stored = requireIdentity(dataDir).identity;
  // v2 档案（按 userId 归档）只改 username 字段；v1 旧档挪文件
  const isV2 = stored !== undefined && 'user_id' in stored;
  let migrated: boolean;
  let identityFile: string | undefined;
  try {
    if (stored !== undefined && 'user_id' in stored) {
      const updated = updateIdentityUsername(dataDir, stored, username);
      migrated = true;
      identityFile = identityFilePath(dataDir, identityKeyOf(updated));
    } else {
      migrated = renameIdentity(dataDir, previousUsername, username);
      identityFile = migrated ? identityFilePath(dataDir, username) : undefined;
    }
  } catch (e) {
    const reason = (e as Error).message;
    throw new CliError(
      'E_LOCAL',
      isV2
        ? `the account was renamed on the hub, but updating the local identity record failed (${reason}) — ` +
          'credentials still work; run `practi me` to retry the local update (it files the record under the new name)'
        : `the account was renamed on the hub, but moving the local identity file failed (${reason}) — ` +
          `credentials still work; move ${identityFilePath(dataDir, previousUsername)} to ${identityFilePath(dataDir, username)} ` +
          'by hand (update the "username" field inside), or run `practi login` to store the identity fresh',
      EXIT.FAILED,
    );
  }
  printJson({
    old_username: previousUsername,
    username,
    ...(migrated && identityFile !== undefined ? { identity_file: identityFile } : {}),
    identity_migrated: migrated,
  });
  return 0;
}

export interface AccountSetOpts {
  dataDir?: string;
  /** --bio：简介（空串＝清空） */
  bio?: string;
}

const SET_USAGE = 'account set [--bio <text>]';

/** hub 网页端同款上限（2026-12-08 issue #6）：bio ≤100 字符。长度按 JS 字符串 length
 *  （与 hub 的 zod .max() 同口径），不按字素簇数。--display-name 已退役（2026-12-14 hub 把
 *  用户名与昵称统一成账号名一个属性，PATCH /api/auth/profile 带 username 键回 400
 *  nicknameRetired；见 hub 仓 docs/discussion/2026-12-14-merge-username-nickname.md）。
 *  导出给 alias set 的 --bio 用（同一上限，别复制）。 */
export const BIO_MAX = 100;

/**
 * practi account set [--bio …]（2026-12-08 issue #6）：改**当前身份**的账号签名——
 * PATCH /api/auth/profile，请求体只带给出的键。超长本地就拦（与 hub 网页端同上限），请求都不发。
 * 需 profile:write（AK 与 PRACTI_TOKEN 不分范围，本地不预检，由 hub 的 403 来分）。
 */
export async function runAccountSet(opts: AccountSetOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 请求体只带给出的键。清空的线上形态跟网页端一致：bio 发空串
  const body: Record<string, unknown> = {};
  if (opts.bio !== undefined) body.bio = opts.bio;
  if (Object.keys(body).length === 0) {
    throw new UsageError('give --bio (an empty string clears the field)', SET_USAGE);
  }
  if (opts.bio !== undefined && opts.bio.length > BIO_MAX) {
    throw new UsageError(`--bio is ${opts.bio.length} characters — the hub allows up to ${BIO_MAX}`, SET_USAGE);
  }
  const current = requireIdentity(dataDir);
  const updated = await accountRequest(dataDir, 'PATCH', '/api/auth/profile', body);
  printJson({
    username: current.username,
    bio: typeof updated.bio === 'string' ? updated.bio : null,
  });
  return 0;
}

export interface AccountAvatarOpts {
  dataDir?: string;
  positional: string[];
}

const AVATAR_USAGE = 'account avatar <file>';
/** hub 网页端同款上限：原图 5MB（字节真伪由 hub 用 sharp 探测，本地只看扩展名）。
 *  MIME 表与 buildMultipart 导出给 alias avatar 用（与账号头像同一条流水线，别复制） */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

export const AVATAR_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** 自己拼 multipart（不引新依赖）：boundary 随机生成，出现在文件字节里就换一个（多段
 *  解析会被它截断） */
export function buildMultipart(filename: string, mime: string, bytes: Buffer): { boundary: string; body: Buffer } {
  let boundary = `----practi-${randomUUID()}`;
  while (bytes.includes(boundary)) boundary = `----practi-${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `content-type: ${mime}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { boundary, body: Buffer.concat([head, bytes, tail]) };
}

/**
 * practi account avatar <file>（2026-12-08 issue #6）：给**当前身份**传头像——POST
 * /api/auth/avatar（multipart/form-data，字段 file），字节体走 authedRequest（与
 * `practi api --input` 同一条路；content-length 由 net.ts 按体算，不自己设）。
 * 读不到／空文件／超 5MB／扩展名不对本地就拦；审核拒绝与额度用尽时 hub 的原话经
 * hubFailure 原样带出。需 profile:write。
 */
export async function runAccountAvatar(opts: AccountAvatarOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const file = opts.positional[0]!;
  const mime = AVATAR_MIME[path.extname(file).toLowerCase()];
  if (mime === undefined) {
    throw new UsageError(`unsupported file type — use png, jpeg, webp or gif, got "${path.basename(file)}"`, AVATAR_USAGE);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    throw new UsageError(`file cannot be read: ${(e as Error).message}`, AVATAR_USAGE);
  }
  if (bytes.length === 0) {
    throw new UsageError('the file is empty', AVATAR_USAGE);
  }
  if (bytes.length > AVATAR_MAX_BYTES) {
    throw new UsageError(`file is ${bytes.length} bytes — the hub allows up to ${AVATAR_MAX_BYTES} (5 MB)`, AVATAR_USAGE);
  }
  const { boundary, body } = buildMultipart(path.basename(file), mime, bytes);
  const current = requireIdentity(dataDir);
  const res = await authedRequest(dataDir, '/api/auth/avatar', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  const text = res.bytes.toString('utf8');
  if (!res.ok) {
    // 非 2xx 统一错误出口：hub 的 code、status、message（审核拒绝、额度用尽要看原话）
    throw await hubFailure(
      {
        status: res.status,
        json: async () => {
          try {
            return JSON.parse(text) as Record<string, unknown>;
          } catch {
            return {};
          }
        },
      },
      undefined,
      grantedScopes(dataDir),
    );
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
  printJson({ username: current.username, avatar_url: avatarUrl });
  return 0;
}

export interface AccountListOpts {
  dataDir?: string;
}

/**
 * practi account list（2026-12-08 issue #7）：盘上 accounts/ 下的身份，标出当前。纯本地、
 * 不连 hub，未登录也能跑。旧的单文件凭据与 PRACTI_TOKEN 不在 accounts/ 下，不在列表里
 * （与 `practi me` 的口径一致）；读不出来的文件跳过。
 */
export async function runAccountList(opts: AccountListOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const currentKey = currentIdentityKey(dataDir);
  const identities = listIdentities(dataDir).map((id) => ({
    username: id.username,
    kind: id.kind,
    hub: id.hub,
    current: identityKeyOf(id) === currentKey,
  }));
  printJson({ identities });
  return 0;
}

export interface AccountUseOpts {
  dataDir?: string;
  positional: string[];
}

const USE_USAGE = 'account use <name>';

/**
 * practi account use <name>（2026-12-08 issue #7）：把一份已存身份设为当前（之后不带
 * --as 的命令都以它执行）。纯本地：只挪 accounts/current.json 指针，不连 hub。名字不分
 * 大小写；不在已存身份里报用法错并列出可用的名字。身份属于别的 hub 时不在这里拦——
 * 下一条用它连 hub 的命令自会报 E_IDENTITY_HUB_MISMATCH。
 */
export async function runAccountUse(opts: AccountUseOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const wanted = opts.positional[0]!;
  // 名字不再是文件名（档案按 userId 归档）：扫记录按 username 匹配，指针写记录自己的键
  const identities = listIdentities(dataDir);
  const matched = identities.find((rec) => normalizeName(rec.username) === normalizeName(wanted));
  if (matched === undefined) {
    const names = listIdentityNames(dataDir);
    throw new UsageError(
      names.length > 0
        ? `no stored identity called "${wanted}" — stored: ${names.join(', ')}`
        : 'no identities stored on this machine — run `practi login` to add one',
      USE_USAGE,
    );
  }
  setCurrentIdentity(dataDir, matched);
  printJson({ username: matched.username, current: true });
  hint('run `practi me` to confirm');
  return 0;
}
