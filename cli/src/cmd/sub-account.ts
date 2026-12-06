import {
  authedFetch,
  grantedScopes,
} from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import {
  deleteIdentity,
  identityFilePath,
  loadIdentity,
  saveIdentity,
  setCurrentIdentity,
  type Identity,
} from '../credentials.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { DEFAULT_LOGIN_SCOPES, KNOWN_SCOPES } from '../cli/scopes.js';
import { hint, printJson } from '../cli/output.js';

export type SubAccountAction = 'list' | 'create' | 'rotate-ak' | 'revoke' | 'set-cap' | 'delete';

export interface SubAccountOpts {
  dataDir?: string;
  action: SubAccountAction;
  positional: string[];
  /** create：--cap（字节，正整数） */
  cap?: string;
  /** delete：--code（主账户手机收到的 6 位验证码） */
  code?: string;
}

const CREATE_USAGE = 'sub-account create <name> [--cap <bytes>]';
const DELETE_USAGE = 'sub-account delete <name> [--code <code>]';
const SET_CAP_USAGE = 'sub-account set-cap <name> <bytes|none>';

/** 子账户自己的身份来调（403 E_SUB_FORBIDDEN）的 hint：切回主账户再跑 */
const SUB_FORBIDDEN_HINT = 'sub-accounts are managed by the main account — switch with `practi --as <main account> …`';

/** delete 的短信码类错误的专项 hint（key = hub 的 code；429 的两个码不给 hint） */
const SMS_HINTS: Record<string, string> = {
  smsCodeInvalid: 'wrong or expired code — run without --code first to send a new one',
  noVerificationMethod: 'the main account has no phone number to verify by SMS',
  smsSendFailed: 'the SMS could not be sent — try again',
};

/** 缺 sub-account:manage（403 E_SCOPE）的 hint：完整的重登命令——当前身份已有的范围全保留，
 *  再补上 sub-account:manage。hubFailure 的自动 hint 不替人加危险范围，所以这里自己拼；
 *  不知道当前范围（PRACTI_TOKEN、AK）就用六项非危险范围打底 */
function manageScopeHint(dataDir: string): string {
  const granted = grantedScopes(dataDir);
  const wanted =
    granted !== null
      ? new Set(granted.split(/\s+/).filter(Boolean))
      : new Set<string>(DEFAULT_LOGIN_SCOPES);
  wanted.add('sub-account:manage');
  const list = KNOWN_SCOPES.filter((s) => wanted.has(s));
  return `this credential has no sub-account:manage — sign in again with:\n  practi login --scopes "${list.join(' ')}"`;
}

/** 盘上该账号名的 AK 身份（oauth 身份不算——只有 AK 身份才随 rotate/revoke/delete 联动） */
function storedAk(dataDir: string, name: string): Extract<Identity, { kind: 'ak' }> | null {
  const id = loadIdentity(dataDir, name.toLowerCase());
  return id !== null && id.kind === 'ak' ? id : null;
}

/** 字节参数（--cap 与 set-cap 的位置参数）：正整数；不是 → 用法错 */
function parseCapBytes(raw: string, usage: string, label: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new UsageError(`${label} expects a positive integer of bytes, got "${raw}"`, usage);
  }
  return Number(raw);
}

/** sub-account 六个接口的统一出口：带凭据发请求（本地不做范围预检——AK 与 PRACTI_TOKEN
 *  不带范围，判不了，由 hub 的 403 来分），非 2xx 一律 hubFailure。三处专项 hint：
 *  缺 sub-account:manage（E_SCOPE）、子账户身份来调（E_SUB_FORBIDDEN）、delete 的短信码 */
async function subRequest(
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
    const customHint =
      res.status === 403 && code === 'E_SCOPE'
        ? manageScopeHint(dataDir)
        : res.status === 403 && code === 'E_SUB_FORBIDDEN'
          ? SUB_FORBIDDEN_HINT
          : SMS_HINTS[code];
    throw await hubFailure(res, customHint, grantedScopes(dataDir));
  }
  return resBody;
}

/** 账号名 → 子账户的 auth user id：列表里按 username 不分大小写找；找不到 → E_LOCAL（1） */
async function subAccountId(dataDir: string, name: string): Promise<string> {
  const body = await subRequest(dataDir, 'GET', '/api/auth/sub-accounts');
  const rows = Array.isArray(body.subAccounts) ? (body.subAccounts as Record<string, unknown>[]) : [];
  const row = rows.find(
    (r) => typeof r.username === 'string' && r.username.toLowerCase() === name.toLowerCase(),
  );
  const id = row !== undefined ? row.id : undefined;
  if (typeof id !== 'string' || id === '') {
    throw new CliError('E_LOCAL', `no sub-account named "${name}" under this account`, EXIT.FAILED);
  }
  return id;
}

/**
 * practi sub-account：主账户管理子账户的六个子命令。身份用当前身份（或 --as、PRACTI_TOKEN），
 * 必须带 sub-account:manage——命令不做本地范围预检，范围不够由 hub 的 403 E_SCOPE 来分
 * （hint 里给完整的重登命令）。create 成功即把 AK 落成身份文件并切为当前身份；
 * revoke / 带码的 delete 成功后删掉它的 AK 身份（钥匙已经死了），当前指针由
 * credentials.ts 的删除逻辑处理（没有别的身份就清空，有就指向剩下的唯一一个）。
 */
export async function runSubAccount(opts: SubAccountOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const hub = hubUrl();
  switch (opts.action) {
    case 'list': {
      printJson(await subRequest(dataDir, 'GET', '/api/auth/sub-accounts'));
      return 0;
    }
    case 'create': {
      const name = opts.positional[0]!;
      const body: Record<string, unknown> = { username: name };
      if (opts.cap !== undefined) body.storageCapBytes = parseCapBytes(opts.cap, CREATE_USAGE, '--cap');
      const created = await subRequest(dataDir, 'POST', '/api/auth/sub-accounts', body);
      // AK 是一次性明文：落成身份文件（照 4a-2 的形状）并切为当前身份
      const ak = typeof created.ak === 'string' ? created.ak : '';
      if (ak === '') {
        throw new CliError('E_HUB_ERROR', 'hub reply carries no access key — nothing to store', EXIT.FAILED);
      }
      const username = name.toLowerCase();
      saveIdentity(dataDir, { schema: 1, kind: 'ak', username, hub, access_token: ak });
      setCurrentIdentity(dataDir, username);
      printJson({
        username,
        id: created.id !== undefined ? created.id : null,
        ak,
        identity_file: identityFilePath(dataDir, username),
        current: true,
      });
      return 0;
    }
    case 'rotate-ak': {
      const name = opts.positional[0]!;
      const id = await subAccountId(dataDir, name);
      const rotated = await subRequest(dataDir, 'POST', `/api/auth/sub-accounts/${encodeURIComponent(id)}/ak`);
      const ak = typeof rotated.ak === 'string' ? rotated.ak : '';
      if (ak === '') {
        throw new CliError('E_HUB_ERROR', 'hub reply carries no access key', EXIT.FAILED);
      }
      const existing = storedAk(dataDir, name);
      let identityUpdated = false;
      if (existing !== null && ak !== '') {
        saveIdentity(dataDir, { ...existing, access_token: ak });
        identityUpdated = true;
      }
      printJson({
        username: name.toLowerCase(),
        ak,
        prefix: rotated.prefix !== undefined ? rotated.prefix : null,
        identity_updated: identityUpdated,
      });
      return 0;
    }
    case 'revoke': {
      const name = opts.positional[0]!;
      const id = await subAccountId(dataDir, name);
      await subRequest(dataDir, 'POST', `/api/auth/sub-accounts/${encodeURIComponent(id)}/revoke`);
      // 盘上有它的 AK 身份就删掉（钥匙已经死了）；当前指针按 credentials 的删除逻辑处理
      const hadIdentity = storedAk(dataDir, name) !== null;
      if (hadIdentity) deleteIdentity(dataDir, name);
      printJson({ username: name.toLowerCase(), revoked: true, identity_removed: hadIdentity });
      return 0;
    }
    case 'set-cap': {
      const [name, capArg] = opts.positional;
      const storageCapBytes =
        capArg === 'none' ? null : parseCapBytes(capArg!, SET_CAP_USAGE, 'the cap');
      const id = await subAccountId(dataDir, name!);
      await subRequest(dataDir, 'PATCH', `/api/auth/sub-accounts/${encodeURIComponent(id)}`, { storageCapBytes });
      printJson({ username: name!.toLowerCase(), storage_cap_bytes: storageCapBytes });
      return 0;
    }
    case 'delete': {
      const name = opts.positional[0]!;
      // 带码：DELETE { code }——码 6 位数字（5 分钟有效、用一次作废）；成功后盘上的
      // AK 身份照 revoke 的做法删掉
      if (opts.code !== undefined) {
        if (!/^\d{6}$/.test(opts.code)) {
          throw new UsageError('--code expects the 6-digit code from the SMS', DELETE_USAGE);
        }
        const id = await subAccountId(dataDir, name);
        await subRequest(dataDir, 'DELETE', `/api/auth/sub-accounts/${encodeURIComponent(id)}`, { code: opts.code });
        const hadIdentity = storedAk(dataDir, name) !== null;
        if (hadIdentity) deleteIdentity(dataDir, name);
        printJson({ username: name.toLowerCase(), deleted: true, identity_removed: hadIdentity });
        return 0;
      }
      // 不带码：只发验证码（发到主账户手机），不删——agent 跑一次拿 phone、向人要码、再带 --code 跑
      const id = await subAccountId(dataDir, name);
      const sent = await subRequest(dataDir, 'POST', `/api/auth/sub-accounts/${encodeURIComponent(id)}/delete-code`);
      const phone = typeof sent.phone === 'string' ? sent.phone : null;
      printJson({ username: name.toLowerCase(), sms_required: true, phone });
      hint(
        `a verification code was sent to the main account's phone (${phone}) — rerun with: practi sub-account delete ${name} --code <code>`,
      );
      return 0;
    }
  }
}
