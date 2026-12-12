import { authedFetch, grantedScopes, requireIdentity } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hasIdentity, NotLoggedInError } from '../cli/identity.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { HUB_HINTS, ALIAS_FAILURES } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { writeSignature } from '../signature.js';

export type AliasAction = 'list' | 'create' | 'rename' | 'delete' | 'use';

export interface AliasOpts {
  dataDir?: string;
  action: AliasAction;
  positional: string[];
}

const LIST_USAGE = 'alias list';
const CREATE_USAGE = 'alias create <name>';
const RENAME_USAGE = 'alias rename <old> <new>';
const DELETE_USAGE = 'alias delete <name>';
const USE_USAGE = 'alias use <name>';

/** 别名/账号名的本地预检，与 hub 的 ACCOUNT_PATTERN 同源复制（hub 仓
 *  src/lib/account-pattern.ts:7；正则＋上限两行，改一处两边同改）：
 *  字母开头 1-20 位、可含单个连字符、不以连字符结尾、连字符不连续；发送前小写归一。
 *  导出给改署名入口（set / collection set）复用同一份预检 */
export const ACCOUNT_PATTERN = /^[a-zA-Z](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9]))*$/;
export const ACCOUNT_NAME_MAX = 20;

/** create 与 rename 的新名的本地预检：不合法 → UsageError（64，不发请求）。
 *  保护名、占名、数量上限由 hub 判 */
function checkName(raw: string, usage: string): string {
  const name = raw.trim().toLowerCase();
  if (name === '' || name.length > ACCOUNT_NAME_MAX || !ACCOUNT_PATTERN.test(name)) {
    throw new UsageError(
      `alias names are 1-${ACCOUNT_NAME_MAX} characters: start with a letter, then letters, digits or single dashes (no leading/trailing dash) — got "${raw}"`,
      usage,
    );
  }
  return name;
}

/** alias 四个远程子命令的统一出口：带凭据发请求（本地不做范围预检——范围不足由 hub 的
 *  403 E_SCOPE 分，hubFailure 自动给重登 hint），非 2xx 一律 hubFailure；别名错误码的
 *  专项 hint 在 HUB_HINTS 表（E_ALIAS_NOT_FOUND、E_ALIAS_COLLISION） */
async function aliasRequest(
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
    // 码在 ALIAS_FAILURES 里：message 带上具体理由、hint 给下一步（hub 的原话太短）；其余照 HUB_HINTS，
    // E_SCOPE 的重登命令由 hubFailure 生成
    const known = ALIAS_FAILURES[code];
    const failure = await hubFailure(res, known?.hint ?? HUB_HINTS[code], grantedScopes(dataDir));
    throw known === undefined
      ? failure
      : new CliError(failure.code, `${known.reason} (${failure.message})`, failure.exitCode, undefined, failure.status, failure.hint);
  }
  return resBody;
}

/**
 * practi alias：别名（署名命名空间）的五个子命令。list/create/rename/delete 连 hub
 * （需登录；范围由 hub 分），use 纯本地（把当前署名写进 signature 存储，与 `account use`
 * 同款不做存在性校验——敲错由下次创建/改署名的 hub E_ALIAS_NOT_FOUND＋hint 暴露）。
 * 成功 stdout＝hub 应答原样（delete 另在同一个对象上加 warnings，契约总则 6）；失败一律
 * throw（统一错误出口）。
 */
export async function runAlias(opts: AliasOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  switch (opts.action) {
    case 'list': {
      printJson(await aliasRequest(dataDir, 'GET', '/api/v1/aliases'));
      return 0;
    }
    case 'create': {
      const name = checkName(opts.positional[0] ?? '', CREATE_USAGE);
      printJson(await aliasRequest(dataDir, 'POST', '/api/v1/aliases', { name }));
      return 0;
    }
    case 'rename': {
      const oldName = checkName(opts.positional[0] ?? '', RENAME_USAGE);
      const newName = checkName(opts.positional[1] ?? '', RENAME_USAGE);
      printJson(await aliasRequest(dataDir, 'PATCH', `/api/v1/aliases/${encodeURIComponent(oldName)}`, { name: newName }));
      return 0;
    }
    case 'delete': {
      // 删别名不做本地名字预检——查无此名由 hub 的 E_ALIAS_NOT_FOUND 分
      const name = (opts.positional[0] ?? '').trim().toLowerCase();
      // warnings 文案要引主账户名（署名已回主名，公布过的引用要人改）。无名身份
      // （PRACTI_TOKEN/旧单文件）拿不到主名：删除照做，提示里不带主名
      const main = requireIdentity(dataDir).username;
      const body = await aliasRequest(dataDir, 'DELETE', `/api/v1/aliases/${encodeURIComponent(name)}`);
      printJson({
        ...body,
        warnings: [
          main === null
            ? `content under '${name}/…' now lives in the main account namespace; old /u/${name}/… addresses no longer resolve`
            : `content under '${name}/…' now lives in the main account namespace — update published references from '${name}/<practice>' to '${main}/<practice>'; old /u/${name}/… addresses no longer resolve`,
        ],
      });
      return 0;
    }
    case 'use': {
      const raw = opts.positional[0] ?? '';
      // 需要一个可归键的身份：完全没有 → 未登录；PRACTI_TOKEN/旧单文件（username=null）
      // 无法归键 → E_LOCAL
      if (!hasIdentity(dataDir)) throw new NotLoggedInError();
      const username = requireIdentity(dataDir).username;
      if (username === null) {
        throw new CliError(
          'E_LOCAL',
          'cannot key a signature to an unnamed env identity — use a stored identity (`practi login`)',
          EXIT.FAILED,
        );
      }
      const account = username.toLowerCase();
      const target = raw.trim().toLowerCase();
      // 与当前身份账号名不分大小写相等 → 清空该账号的署名记录（回主名）；否则存为署名
      const signature = target === account ? null : target;
      writeSignature(dataDir, account, signature);
      printJson({ account, signature });
      hint('run `practi me` to confirm');
      return 0;
    }
  }
}
