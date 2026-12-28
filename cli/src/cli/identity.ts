import { CliError, NotLoggedInError } from './errors.js';
import { EXIT } from './exit.js';
import { hint } from './output.js';
import { hubUrl } from './hub.js';
import {
  currentIdentityRec,
  listIdentities,
  listIdentityNames,
  loadIdentityByName,
  loadLegacyCredentials,
  type Identity,
  type LegacyCredentials,
} from '../credentials.js';

// NotLoggedInError 的唯一定义在 errors.ts；这里 re-export 给身份解析的调用方（client.ts 等）
export { NotLoggedInError } from './errors.js';

export type IdentitySource = 'env' | 'named' | 'current' | 'only' | 'legacy';

export interface ResolvedIdentity {
  source: IdentitySource;
  /** 账号名；来自环境变量时不知道（null） */
  username: string | null;
  /** 这次请求的基址 */
  hub: string;
  /** oauth＝可续签；ak＝退役（选中即抛，运行时不可达）；static＝环境变量给的裸令牌
   *  （不是 prak_ 开头，也不续签） */
  kind: 'oauth' | 'ak' | 'static';
  accessToken: string;
  /** kind 是 oauth、且来自身份文件或旧文件时有；续签要回写它 */
  identity?: Identity;
  legacy?: LegacyCredentials;
}

/** 本次进程 `--as` 指到的账号名（分发器在解析完参数后调 selectIdentity 记下） */
let selectedAs: string | undefined;

/** 这次进程选定的身份（分发器在解析完参数后调一次）。一次进程只跑一条命令，所以进程级一份就够 */
export function selectIdentity(opts: { as?: string }): void {
  selectedAs = opts.as;
}

/** 存好的身份（身份文件）必须属于这次要连的 hub；不等＝换错了 hub，按未登录处理（退出码 2） */
function hubMismatch(username: string, issued: string, hub: string): CliError {
  return new CliError(
    'E_IDENTITY_HUB_MISMATCH',
    `identity "${username}" was issued by ${issued}, but this command connects to ${hub} — re-run without PRACTI_HUB_URL or log in again`,
    EXIT.NOT_LOGGED_IN,
  );
}

function fromStoredIdentity(source: IdentitySource, id: Identity, hub: string): ResolvedIdentity {
  // AK＝退役（2026-12-11）：盘上旧文件照读（类型可达性），选中即报退役错误——
  // named/current/only 三条选中路径都经这里，一处拦全。不静默跳到别的身份
  // （身份不存在了，不是换个人）
  if (id.kind === 'ak') {
    throw new NotLoggedInError(
      `stored identity "${id.username}" uses a retired access key — sign in again with \`practi login\``,
      'practi login',
    );
  }
  if (id.hub !== hub) throw hubMismatch(id.username, id.hub, hub);
  return {
    source,
    username: id.username,
    hub,
    kind: id.kind,
    accessToken: id.access_token ?? '',
    identity: id,
  };
}

/**
 * 按优先级解析这次进程的身份：PRACTI_TOKEN > --as > 当前身份 > 唯一身份 > 旧的单文件 >
 * 没有就抛 NotLoggedInError（退出码 2）。
 * 存好的身份的 hub 必须等于 hubUrl()，不等抛 CliError('E_IDENTITY_HUB_MISMATCH', …, 2)；
 * 旧的单文件凭据不查这个（它不知道自己属于哪个 hub 配置，以它自己的 resource 为准，
 * 换 hub 的老用法到这一版就没有了，但不该因此把人锁在外面）。
 * hubUrl() 抛的 UsageError 原样往上抛（退出码 64）。
 */
export function resolveIdentity(dataDir: string): ResolvedIdentity {
  const hub = hubUrl();

  const envToken = process.env.PRACTI_TOKEN?.trim();
  if (envToken) {
    hint('PRACTI_TOKEN is set — --as and the stored identity are ignored');
    // prak_ 开头＝退役的子账户访问令牌：零网络请求、确定性退出 2（hub 侧裸打照旧 401，两面对齐）
    if (envToken.startsWith('prak_')) {
      throw new NotLoggedInError(
        'access keys (prak_…) are retired — sign in with `practi login`',
        'practi login',
      );
    }
    return {
      source: 'env',
      username: null,
      hub,
      kind: 'static',
      accessToken: envToken,
    };
  }

  if (selectedAs !== undefined) {
    // 名字不再是文件名（2026-12-28 起档案按 userId 归档）：扫 accounts/ 按记录的 username 匹配
    const id = loadIdentityByName(dataDir, selectedAs);
    if (id === null) {
      const stored = listIdentityNames(dataDir);
      if (stored.length > 0) {
        throw new NotLoggedInError(
          `no stored identity for "${selectedAs}" — stored: ${stored.join(', ')} — run \`practi login\` to add one — ` +
            'renamed on the hub recently? run `practi me` once to refresh stored names',
        );
      }
      throw new NotLoggedInError();
    }
    return fromStoredIdentity('named', id, hub);
  }

  const current = currentIdentityRec(dataDir);
  if (current !== null) return fromStoredIdentity('current', current, hub);

  const identities = listIdentities(dataDir);
  const names = [...new Set(identities.map((rec) => rec.username))].sort();
  if (identities.length === 1 && identities[0] !== undefined) {
    return fromStoredIdentity('only', identities[0], hub);
  }

  const legacy = loadLegacyCredentials(dataDir);
  if (legacy !== null) {
    return {
      source: 'legacy',
      username: null,
      // 以旧凭据自己的 resource 为准（去掉结尾的 /cli）——不与 hubUrl() 比对
      hub: legacy.resource.replace(/\/cli$/, ''),
      kind: 'oauth',
      accessToken: legacy.access_token ?? '',
      legacy,
    };
  }

  // 盘上有好几个身份却没有当前身份（当前的那个被登出或删掉了）：说清楚有哪些、怎么挑，别让人白去登录
  if (names.length > 1) {
    throw new NotLoggedInError(
      `no current identity — pick one with --as (stored: ${names.join(', ')})`,
      'practi --as <account> <command>',
    );
  }

  throw new NotLoggedInError();
}

/** 有没有可用身份（不抛错；`--as` 点了不存在的名字算没有）——给“未登录时换个行为”的命令用 */
export function hasIdentity(dataDir: string): boolean {
  try {
    resolveIdentity(dataDir);
    return true;
  } catch {
    return false;
  }
}

/** 这台配置家从没登录过（没有身份文件、没有旧的单文件），也没用 --as 点名——只有这时读命令才降级成
 *  匿名请求（client.ts readFetch）。盘上有身份却解析不出可用的（要 --as、凭据已死）不算：那是登录了的事。 */
export function neverLoggedIn(dataDir: string): boolean {
  return listIdentities(dataDir).length === 0 && loadLegacyCredentials(dataDir) === null && selectedAs === undefined;
}
