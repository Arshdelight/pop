import {
  identityKeyOf,
  isAccessTokenFresh,
  loadIdentity,
  loadLegacyCredentials,
  saveIdentity,
  saveLegacyCredentials,
  type Identity,
  type LegacyCredentials,
} from './credentials.js';
import { refreshAccessToken } from './oauth.js';
import { fetchUrl, type FetchUrlResult } from './net.js';
import { neverLoggedIn, NotLoggedInError, resolveIdentity, type ResolvedIdentity } from './cli/identity.js';
import { CliError, hubErrorMessage, hubFailure, missingScopesOf, scopeHint } from './cli/errors.js';
import { ALIAS_FAILURES, MIN_HUB_POP3_VERSION, publishPermissionHint } from './cli/hub-hints.js';
import { hint } from './cli/output.js';
import { EXIT } from './cli/exit.js';
import { withRefreshLock } from './cli/refresh-lock.js';
import type { Signing } from './signature.js';

// hubErrorMessage 的定义挪到了 cli/errors.ts（hubFailure 与错误出口共用）；cmd/collection.ts
// 仍从这里 import，re-export 保住旧引法（本步不动 collection）
export { hubErrorMessage };

/** refresh 被服务端拒绝（token 端点有应答但 HTTP 报错）——凭据已死，需重新 login（退出 2） */
export class RefreshRejectedError extends CliError {
  constructor(message: string) {
    super('E_NOT_LOGGED_IN', message, EXIT.NOT_LOGGED_IN, undefined, undefined, 'practi login');
  }
}
/** token 端点不可达（网络/超时）——凭据生死未知，报"连不上"而非"已过期"（退出 1） */
export class HubUnreachableError extends CliError {
  constructor(message: string) {
    super('E_HUB_UNREACHABLE', message, EXIT.FAILED);
  }
}

/**
 * authedFetch 的返回面：旧 Response 形状的极简子集（ok/status/json/text），
 * 底座是 net.ts#fetchUrl（AGENTS.md 网络统一入口：自动走系统代理）。body 已在内存，
 * json()/text() 是同一份文本的两种读法。
 */
export interface ApiReply {
  ok: boolean;
  status: number;
  json(): Promise<Record<string, unknown>>;
  text(): Promise<string>;
}

/**
 * authedRequest 的返回面（4c-1，practi api 用）：应答体保持**字节**，调用方决定怎么解释
 * （api 逐字节原样输出；authedFetch 在它之上包出文本视图）。headers 是 net.ts 回传的
 * 应答头投影（目前只有 content-type，缺省为空对象）。
 */
export interface AuthedResult {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  bytes: Buffer;
}

function toAuthed(r: FetchUrlResult): AuthedResult {
  return {
    ok: r.ok,
    status: r.status,
    headers: r.contentType !== undefined ? { 'content-type': r.contentType } : {},
    bytes: r.bytes,
  };
}

/** 文本视图包装：AuthedResult（authedRequest）与 FetchUrlResult（匿名的 fetchUrl 直调）都收 */
function toReply(r: { ok: boolean; status: number; bytes: Buffer }): ApiReply {
  const text = r.bytes.toString('utf8');
  return {
    ok: r.ok,
    status: r.status,
    json: async () => {
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return {};
      }
    },
    text: async () => text,
  };
}

/**
 * 登录态之上的远程请求层：保证请求带有效 Bearer access token。基址取自已解析的身份
 * （resolveIdentity：PRACTI_TOKEN > --as > 当前身份 > 唯一身份 > 旧的单文件）。
 * - access token 已过期（仅 oauth）→ 用 refresh token 换新对（rotation），回写该账号的
 *   身份文件（或旧的单文件）。续签前先拿配置家的文件锁（refresh.lock，见 cli/refresh-lock.ts），
 *   拿到后重读身份文件——别的进程刚续过就直接用它的凭据，不再发请求
 * - 401 且 oauth（token 被服务端撤销/aud 不符）→ 刷新一次并重试；ak/static 不重试，
 *   按“凭据已失效”抛 NotLoggedInError（退出码 2）
 * 刷新失败（refresh 也被撤销/过期）→ 抛错提示 `practi login`。
 */

/** 同步解析身份，不续签（只要令牌本体或“登录了没有”的判断用） */
export function requireIdentity(dataDir: string): ResolvedIdentity {
  return resolveIdentity(dataDir);
}

/** 当前身份已获的范围（空格分隔）。PRACTI_TOKEN、AK 这类不带范围的身份、或没登录 → null
 *  （给 hubFailure 生成 E_SCOPE 的 hint 用：重登命令要带上人已有的范围，不能弄丢） */
export function grantedScopes(dataDir: string): string | null {
  try {
    const id = resolveIdentity(dataDir);
    if (id.identity && id.identity.kind === 'oauth') return id.identity.scope ?? null;
    if (id.legacy) return id.legacy.scope ?? null;
    return null;
  } catch {
    return null;
  }
}

/** 身份文件里的 oauth 形（有 refresh_token 可续签）；ak 身份不可续签 */
function oauthOf(id: ResolvedIdentity): Extract<Identity, { kind: 'oauth' }> | null {
  return id.identity && id.identity.kind === 'oauth' ? id.identity : null;
}

/** 身份里 access token 的新鲜度（expires_at 在身份文件或旧文件上） */
function identityFresh(id: ResolvedIdentity): boolean {
  return isAccessTokenFresh({ access_token: id.accessToken, expires_at: oauthOf(id)?.expires_at ?? id.legacy?.expires_at });
}

/** 锁内双检的重读：同一份身份档案（按记录自己的键——userId / 归一账号名）现在盘上的记录；
 *  读不到或不再是 oauth → null（legacy 走旧的单文件） */
function reloadIdentity(dataDir: string, id: ResolvedIdentity): ResolvedIdentity | null {
  if (id.identity) {
    const rec = loadIdentity(dataDir, identityKeyOf(id.identity));
    return rec !== null && rec.kind === 'oauth' ? { ...id, accessToken: rec.access_token ?? '', identity: rec } : null;
  }
  if (id.legacy) {
    const rec = loadLegacyCredentials(dataDir);
    return rec !== null ? { ...id, accessToken: rec.access_token ?? '', legacy: rec } : null;
  }
  return null;
}

async function refreshAndSave(dataDir: string, id: ResolvedIdentity): Promise<ResolvedIdentity> {
  // 跨进程文件锁：几个进程共用一个配置家时，refresh_token 也是同一个——不加锁的话各拿旧
  // token 去换，hub 的轮换把后到的判成“重用”，整族令牌连坐吊销。锁内先重读身份文件：
  // 别的进程刚续过就直接用它的凭据，不发第二个请求。
  return withRefreshLock(dataDir, async () => {
    const latest = reloadIdentity(dataDir, id);
    const base = latest ?? id;
    if (latest !== null && identityFresh(latest)) return latest;
    const oauth = oauthOf(base);
    const clientId = oauth?.client_id ?? base.legacy?.client_id ?? '';
    const refreshToken = oauth?.refresh_token ?? base.legacy?.refresh_token ?? '';
    let next: { access_token: string; refresh_token: string; expires_in: number; scope: string };
    try {
      next = await refreshAccessToken(id.hub, clientId, refreshToken);
    } catch (e) {
      const msg = (e as Error).message;
      if (/^token endpoint failed \(HTTP/.test(msg)) {
        if (msg.includes('rotated concurrently')) {
          // hub 的宽限窗（并发续签的输家）：锁没拦住，或别的进程没走锁。赢家若已把新对写回，
          // 重读一次直接用它的；没写回就直说重试——这不是凭据死了，别让人去重新登录
          const latest = reloadIdentity(dataDir, id);
          if (latest !== null && identityFresh(latest)) return latest;
          throw new CliError(
            'E_NOT_LOGGED_IN',
            'refreshed by another process at the same time — run the command again',
            EXIT.NOT_LOGGED_IN,
            undefined,
            undefined,
            'run the command again',
          );
        }
        if (msg.includes('reuse detected')) {
          // hub 判“重用”＝这族令牌已被吊销——并发进程拿同一个旧 refresh_token 各换过一次，
          // 或这份凭据被复制走了。赢家的凭据同样活不成，静默收口救不了：直说重新登录
          throw new RefreshRejectedError(
            'sign-in was revoked — its refresh token was used twice (concurrent refresh or a stolen copy); run `practi login` again',
          );
        }
        throw new RefreshRejectedError(`session expired or revoked — run \`practi login\` again (${msg})`);
      }
      throw new HubUnreachableError(`cannot reach ${id.hub} — is the hub running? (${msg})`);
    }
    if (oauth) {
      const updated: Extract<Identity, { kind: 'oauth' }> = {
        ...oauth,
        access_token: next.access_token,
        refresh_token: next.refresh_token,
        expires_at: Date.now() + next.expires_in * 1000,
        scope: next.scope || oauth.scope,
      };
      // 回写该账号的身份文件；当前身份为空时 saveIdentity 会顺手指过去
      saveIdentity(dataDir, updated);
      return { ...id, accessToken: next.access_token, identity: updated };
    }
    const updated: LegacyCredentials = {
      ...base.legacy!,
      access_token: next.access_token,
      refresh_token: next.refresh_token,
      expires_at: Date.now() + next.expires_in * 1000,
      scope: next.scope || base.legacy!.scope,
    };
    saveLegacyCredentials(dataDir, updated);
    return { ...id, accessToken: next.access_token, legacy: updated };
  });
}

/** 拿到一个可用的身份（oauth 且过期时自动刷新；ak/static 原样返回，不续签） */
export async function validAccessToken(dataDir: string): Promise<ResolvedIdentity> {
  const id = requireIdentity(dataDir);
  if (id.kind !== 'oauth' || identityFresh(id)) return id;
  return refreshAndSave(dataDir, id);
}

export interface AuthedRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/**
 * 带凭据请求的字节底座（4c-1）：解析身份、过期续签、401（oauth）刷新一次重试——这份
 * 带凭据的逻辑只有这一份；返回状态与应答体字节，不解释应答体。authedFetch（文本/JSON
 * 视图）与 `practi api`（2xx 应答体逐字节原样输出）共用它。
 */
export async function authedRequest(
  dataDir: string,
  path: string,
  init?: AuthedRequest
): Promise<AuthedResult> {
  const id = await validAccessToken(dataDir);
  const url = /^https?:\/\//i.test(path) ? path : `${id.hub}${path}`;
  const call = (token: string) =>
    fetchUrl(url, {
      method: init?.method,
      headers: { ...(init?.headers ?? {}), authorization: `Bearer ${token}` },
      body: init?.body,
    });

  let res = await call(id.accessToken);
  if (res.status === 401) {
    if (id.kind === 'static') {
      throw new NotLoggedInError('PRACTI_TOKEN was rejected by the hub (401) — it may have expired');
    }
    // 并发续签的互斥在 refreshAndSave 里（文件锁 + 锁内双检）：这里刷新失败就直接往上抛，
    // 不做静默收口——hub 判重用时整族令牌已吊销，赢家的凭据也救不回来
    const refreshed = await refreshAndSave(dataDir, id);
    res = await call(refreshed.accessToken);
  }
  return toAuthed(res);
}

/** 发带 Bearer 的请求（基址=身份的 hub）；401 且 oauth 时刷新一次并重试。
 *  authedRequest 之上的文本视图（json()/text() 是同一份字节的两种读法）——既有调用方
 *  的形状与行为一字不变。 */
export async function authedFetch(
  dataDir: string,
  path: string,
  init?: AuthedRequest
): Promise<ApiReply> {
  return toReply(await authedRequest(dataDir, path, init));
}

/** readFetch 的返回面：ApiReply 多一个 anonymous——这一笔是不是以匿名发的（调用处给 404 配“先登录”的提示用） */
export interface ReadReply extends ApiReply {
  anonymous: boolean;
}

/** 匿名读到的 404：hub 对不存在与不公开同一个码，没登录的人先该怀疑的是“要登录才看得到” */
const ANONYMOUS_404_HINT =
  'not found — or not public: without signing in you can only read public content; run `practi login` to read your own practices and the ones shared with you';

/**
 * 读请求：有身份就带凭据（私密、协作的内容读得到）；这台机器上没有任何身份时以匿名发——
 * 只读得到公开面，hub 对匿名读不到的一律 404、与不存在同口径，调用处照常按 404 说话（提示里叫人
 * 先登录）。只有读路径用它：写命令照旧走 authedFetch，没登录在请求前就被拦下（零请求、退出码 2）。
 * 盘上有身份却用不了（没有当前身份要 --as、凭据已死刷新被拒）不降级成匿名——那是登录了的事，
 * 得让人把登录态理顺，不能悄悄换成另一个视角。
 */
export async function readFetch(dataDir: string, remote: string, path: string, init?: AuthedRequest): Promise<ReadReply> {
  try {
    const reply = await authedFetch(dataDir, path, init);
    return { ...reply, anonymous: false };
  } catch (e) {
    if (e instanceof NotLoggedInError && neverLoggedIn(dataDir)) {
      return { ...toReply(await fetchUrl(`${remote}${path}`, init)), anonymous: true };
    }
    throw e;
  }
}

/** 读路径的非 2xx 统一出错（HubApiError，口径同各处原写法）；匿名读到的 404 带上“先登录”的提示，
 *  调用处自己给了提示的以它为准；hub 的应答体里写了 `hint` 的（2026-12-24 起），前两者都没有时兜底带出 */
export function readFailure(
  res: ReadReply,
  body: Record<string, unknown>,
  currentScope?: string | null,
  hint?: string
): HubApiError {
  return new HubApiError(
    res.status,
    text(body.code),
    hubErrorMessage(res.status, body),
    currentScope,
    hint ?? (res.anonymous && res.status === 404 ? ANONYMOUS_404_HINT : (text(body.hint) ?? undefined)),
  );
}

/** hub 那次应答的短记：`hub: HTTP <status> <code> — <hub 原话>`（给 message 收尾用；没有码就只有状态） */
function hubNote(res: ApiReply, body: Record<string, unknown>): string {
  const code = text(body.code);
  const detail = text(body.message) ?? text(body.error) ?? 'failed';
  return `hub: HTTP ${res.status}${code !== null ? ` ${code}` : ''} — ${detail}`;
}

/** 显式 --alias 查无时替人建别名（authedFetchSigned 的后半段）。建成在 stderr 打一行提示——
 *  stdout 仍是那条命令自己的应答，形状不变。建不出来一律抛 CliError，一种原因一个码（2026-12-12
 *  用户定：“只要建不出来，给到 agent 的报错码一定要把理由写具体”）：code、status、退出码照 hub 那次
 *  应答（表见 ALIAS_FAILURES，E_SCOPE 的 hint 由 scopeHint 生成）；hub 没给已知理由的照原码报、message
 *  带上状态与原话；hub 没有别名接口（v0.2.59 之前的版本）是 E_HUB_UNSUPPORTED（与发现面、实践集同
 *  码）；连不上是 E_HUB_UNREACHABLE。这些情况下带署名的那个请求已被 hub 拒绝在先，什么都没发出去。 */
async function createAliasForFlag(dataDir: string, name: string): Promise<void> {
  const lead = `--alias ${name}: no alias with that name under this account, and creating it failed — `;
  let res: ApiReply;
  try {
    res = await authedFetch(dataDir, '/api/v1/aliases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  } catch (e) {
    if (e instanceof CliError) throw e; // 未登录／凭据失效：NotLoggedInError 已带码与提示
    throw new HubUnreachableError(
      `${lead}the hub could not be reached — nothing was published; run the command again (${(e as Error).message})`,
    );
  }
  if (res.ok) {
    hint(`no alias '${name}' under this account yet — created it (\`practi alias list\` to see your aliases)`);
    return;
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 404) {
    // 与发现面、实践集同一口径（discover.ts、CollectionUnsupportedError）：旧 hub 没有这个接口
    throw new CliError(
      'E_HUB_UNSUPPORTED',
      `${lead}this hub cannot create aliases yet — it needs practihub v0.2.59 or later; nothing was published`,
      EXIT.FAILED,
    );
  }
  const failure = await hubFailure(res, undefined, grantedScopes(dataDir));
  const known = ALIAS_FAILURES[failure.code];
  throw new CliError(
    failure.code,
    `${lead}${known?.reason ?? 'the hub rejected it without a known reason'} — nothing was published (${hubNote(res, body)})`,
    failure.exitCode,
    undefined,
    failure.status,
    failure.hint ?? known?.hint,
  );
}

/**
 * 带署名落点的请求（2026-12-12 用户定：“别名没被占用的时候，用 --alias xxx 就可以快速使用
 * xxx 作为别名”）：显式 --alias 给的名字在这个账号下还没有时，替人建一次再发一遍。
 * - signing＝resolveSigning 的结果；undefined 或主名（name 为 ''）就是普通请求。
 * - 做法：请求原样发，hub 回 400 E_ALIAS_NOT_FOUND（这个账号下没有这个别名）才建、才重发。
 *   别名已在时零额外请求——查清单与建别名都要 profile:write，先查后发会让不带这个范围的
 *   旧凭据连已有的别名都用不了。
 * - 署名来自 PRACTI_ALIAS 或本机记录时查无不建：那可能是别的机器上改名、删除之后留下的旧值，
 *   静默重建会把一个笔名劈成两个——报 E_ALIAS_NOT_FOUND，message 点名是哪一档给的、hint 给三条出路。
 * - 别的别名类拒绝（保护名、别人的别名）也在这里换成带具体理由的错误，开头点明署名是哪一档给的；
 *   其余应答原样交给调用处。
 * - send 只发这一个请求，且请求体里带 alias＝signing.name；重试就是再调一次。hub 对未知别名的
 *   拒绝排在机审与额度之前，第一遍不留下任何东西，重发是安全的。
 */
export async function authedFetchSigned(
  dataDir: string,
  signing: Signing | undefined,
  send: () => Promise<ApiReply>
): Promise<ApiReply> {
  const res = await send();
  if (signing === undefined || signing.name === '' || res.ok) return res;
  const body = await res.json();
  const code = text(body.code);
  const note = hubNote(res, body);
  if (res.status === 400 && code === 'E_ALIAS_NOT_FOUND') {
    if (signing.source === 'flag') {
      await createAliasForFlag(dataDir, signing.name);
      return send();
    }
    const from =
      signing.source === 'env' ? 'the PRACTI_ALIAS environment variable' : 'this machine’s `practi alias use` record';
    throw new CliError(
      'E_ALIAS_NOT_FOUND',
      `no alias '${signing.name}' under this account — the signature came from ${from}, which may be stale (the alias was renamed or deleted elsewhere); nothing was published (${note})`,
      EXIT.FAILED,
      undefined,
      res.status,
      `run \`practi alias list\` to see the aliases you have; create '${signing.name}' with \`practi alias create ${signing.name}\`, switch with \`practi alias use <name>\`, or pass --alias '${signing.name}' on the command to create it on the spot`,
    );
  }
  const known = code === null ? undefined : ALIAS_FAILURES[code];
  if ((code === 'E_ALIAS_PROTECTED' || code === 'E_ALIAS_FORBIDDEN') && known !== undefined) {
    const failure = await hubFailure(res, undefined, grantedScopes(dataDir));
    // 署名不是命令上给的（环境变量、本机记录）时 agent 不一定知道自己带着它：开头与 hint 都点明来自哪一档，
    // 只写“--alias <名>”它会去命令上找一个不存在的参数
    const origin =
      signing.source === 'env' ? 'the PRACTI_ALIAS environment variable' : 'the `practi alias use` record on this machine';
    const onCommand = signing.source === 'flag';
    const lead = onCommand ? `--alias ${signing.name}` : `the name '${signing.name}' from ${origin}`;
    const next = onCommand
      ? known.hint
      : `${known.hint ?? 'pick a different name'}; this name comes from ${origin} — change it there, or pass --alias on the command`;
    throw new CliError(
      failure.code,
      `${lead}: ${known.reason} — nothing was published (${note})`,
      failure.exitCode,
      undefined,
      failure.status,
      next,
    );
  }
  return res;
}

// ── 发现面（practi ls me / ls <owner> / search）：hub 实例的 CLI 侧投影 ──

/** hub 实例一行。owner/name 就是 pull 的地址（匿名实例的地址是三段 ref）；title=头文档
 *  标题（POP 根 name），excerpt=实例描述、回落头文档描述 */
export interface RemoteInstance {
  owner: string;
  name: string;
  /** 引用串：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（行缺失时回落 owner/name） */
  ref: string;
  title: string | null;
  excerpt: string | null;
  /** PRIVATE | PUBLIC | ANONYMOUS */
  visibility: string;
  /** 版本数；hub 没给=null（组织实例行按“有就用”，键不在时输出里不出 revisions） */
  revisions: number | null;
  /** 是不是 fork：true/false＝hub 给了；null＝接口没给（旧版 hub，不知道） */
  isFork: boolean | null;
  /** fork 自谁；null = 不是 fork，或上游此刻不可见 */
  forkedFrom: { owner: string; name: string; ref: string } | null;
  /** 镜像开着（跟随上游，不存自己的版本）：true/false＝hub 给了；null＝接口没给 */
  mirror: boolean | null;
  /** ISO 时间；hub 没给=null */
  updatedAt: string | null;
  /** 落点种类："profile"＝账号、"org"＝组织；hub 没给=null（2026-12-16 组织席位起给） */
  ownerKind: string | null;
  /** 名下 open 状态的讨论数（owner 视角行才带，2026-12-30）；hub 没给=null——行里不写，不补零 */
  openIssues: number | null;
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function hubError(status: number, body: Record<string, unknown>): string {
  const code = text(body.code);
  const detail = text(body.message) ?? text(body.error) ?? 'failed';
  return `hub returned HTTP ${status}${code ? ` (${code})` : ''} — ${detail}`;
}

/** `forked_from` 的读法（公开检索行与主页行共用）：对象且 owner/name 都非空才取，
 *  上游此刻不可见时 hub 给 null。ref 缺省回落 `<owner>/<name>`（旧版 hub 不给 ref） */
function forkedFromOf(v: unknown): { owner: string; name: string; ref: string } | null {
  const ff = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  const owner = ff !== null ? text(ff.owner) : null;
  const name = ff !== null ? text(ff.name) : null;
  if (owner === null || name === null) return null;
  const ref = ff !== null ? text(ff.ref) : null;
  return { owner, name, ref: ref ?? `${owner}/${name}` };
}

function toInstance(row: Record<string, unknown>, owner: string | null): RemoteInstance | null {
  const name = text(row.name);
  if (name === null || owner === null) return null;
  return {
    owner,
    name,
    ref: text(row.ref) ?? `${owner}/${name}`,
    title: text(row.head_name),
    excerpt: text(row.description) ?? text(row.head_content),
    visibility: text(row.visibility) ?? 'PUBLIC',
    revisions: typeof row.revision_count === 'number' ? row.revision_count : 0,
    // 键不在＝旧版 hub（不知道）；给了 false＝确定不是 fork
    isFork: row.is_fork === true ? true : row.is_fork === false ? false : null,
    forkedFrom: forkedFromOf(row.forked_from),
    mirror: row.mirror_on === true ? true : row.mirror_on === false ? false : null,
    updatedAt: text(row.updated_at),
    ownerKind: text(row.owner_kind),
    // 讨论数（owner 视角行才有）：键不在＝旧版 hub / 公开面行（不知道），null＝行里不写
    openIssues: typeof row.open_issues === 'number' ? row.open_issues : null,
  };
}

/** 我的实例全量（GET /api/v1/instances：owner 视角，私密/公开都在）。需登录。
 *  hub 非 2xx 抛 HubApiError（ls me / search 的统一错误出口）。 */
export async function fetchMyInstances(home: string, remote: string): Promise<RemoteInstance[]> {
  const res = await authedFetch(home, '/api/v1/instances');
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body), grantedScopes(home));
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  return results.flatMap((r) => {
    const instance = toInstance(r, text(r.owner_account));
    return instance ? [instance] : [];
  });
}

/** 公开实例的浏览与检索（GET /api/v1/search/instances，匿名）：q 为空=按更新时间倒序浏览，
 *  非空=hub 的词法排名（按整串匹配）。total=浏览时的公开总数 / 检索时的命中总数。
 *  返回 null = 这个 hub 还没有该端点（404）。 */
export async function fetchPublicInstances(
  remote: string,
  q: string,
  limit: number
): Promise<{ results: RemoteInstance[]; total: number } | null> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (q !== '') qs.set('q', q);
  let res: ApiReply;
  try {
    res = toReply(await fetchUrl(`${remote}/api/v1/search/instances?${qs}`));
  } catch (e) {
    throw new Error(`cannot reach ${remote} — is the hub running? (${(e as Error).message})`);
  }
  if (res.status === 404) return null;
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (!res.ok) throw new Error(hubError(res.status, body));
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  return {
    results: results.flatMap((r) => {
      const instance = toInstance(r, text(r.owner));
      return instance ? [instance] : [];
    }),
    total: typeof body.total === 'number' ? body.total : results.length,
  };
}

/** 别人的公开实践（GET /api/v1/users/:username 的 instances；匿名可读）。该接口不给版本数、
 *  可见性（都是公开的）；fork 三键新版 hub 给、旧版不给 */
export interface AccountPractice {
  owner: string;
  name: string;
  title: string | null;
  description: string | null;
  /** ISO 时间；hub 没给=null */
  updated: string | null;
  /** 是不是 fork：true/false＝hub 给了；null＝接口没给（旧版 hub，不知道） */
  isFork: boolean | null;
  /** fork 自谁；null = 不是 fork，或上游此刻不可见 */
  forkedFrom: { owner: string; name: string; ref: string } | null;
  /** 镜像开着（跟随上游，不存自己的版本）：true/false＝hub 给了；null＝接口没给 */
  mirror: boolean | null;
}

/** GET /api/v1/users/:username：某个账号的公开实践。匿名请求。返回 null = 没有这个账号（404） */
export async function fetchAccountPractices(remote: string, owner: string): Promise<AccountPractice[] | null> {
  let res: ApiReply;
  try {
    res = toReply(await fetchUrl(`${remote}/api/v1/users/${encodeURIComponent(owner)}`));
  } catch (e) {
    throw new Error(`cannot reach ${remote} — is the hub running? (${(e as Error).message})`);
  }
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (res.status === 404) return null;
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body));
  const rows = Array.isArray(body.instances) ? (body.instances as Record<string, unknown>[]) : [];
  return rows.flatMap((r) => {
    const name = text(r.name);
    return name === null
      ? []
      : [
          {
            owner,
            name,
            title: text(r.head_name),
            description: text(r.description) ?? text(r.head_content),
            updated: text(r.updated_at),
            // 键不在＝旧版 hub（不知道）；给了 false＝确定不是 fork
            isFork: r.is_fork === true ? true : r.is_fork === false ? false : null,
            forkedFrom: forkedFromOf(r.forked_from),
            mirror: r.mirror_on === true ? true : r.mirror_on === false ? false : null,
          },
        ];
  });
}

/** GET /api/v1/orgs/<org>/instances：组织名下的实例（2026-12-16 组织席位；需登录，scope
 *  practice:read）。行的 head_name/head_content/revision_count/is_fork/forked_from/mirror_on
 *  按“有就用、没有就回落”处理（hub 侧在补），title 缺头文档名时回落实例名、excerpt 按
 *  head_content ?? description 取。返回 null＝查无或私密组织的非成员（hub 一律 404
 *  E_ORG_NOT_FOUND——调用方决定两条都查无时报什么）；老 hub 没有这条路由（404 无码）或不认识
 *  org 的应答（400 E_SCHEMA）→ E_HUB_UNSUPPORTED；其余非 2xx 抛 HubApiError。 */
export async function fetchOrgInstances(home: string, remote: string, org: string): Promise<RemoteInstance[] | null> {
  const res = await authedFetch(home, `/api/v1/orgs/${encodeURIComponent(org)}/instances`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const code = text(body.code);
  if (res.status === 404 && code === 'E_ORG_NOT_FOUND') return null;
  if (res.status === 404 || (res.status === 400 && code === 'E_SCHEMA')) {
    throw new CliError(
      'E_HUB_UNSUPPORTED',
      'this hub cannot list an organization\'s practices — it does not support organizations yet',
      EXIT.FAILED,
    );
  }
  if (!res.ok) throw new HubApiError(res.status, code, hubErrorMessage(res.status, body), grantedScopes(home));
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  return results.flatMap((r) => {
    const name = text(r.name);
    if (name === null) return [];
    return [
      {
        owner: org,
        name,
        ref: text(r.ref) ?? `${org}/${name}`,
        title: text(r.head_name) ?? name,
        excerpt: text(r.head_content) ?? text(r.description),
        visibility: text(r.visibility) ?? 'PRIVATE',
        revisions: typeof r.revision_count === 'number' ? r.revision_count : null,
        isFork: r.is_fork === true ? true : r.is_fork === false ? false : null,
        forkedFrom: forkedFromOf(r.forked_from),
        mirror: r.mirror_on === true ? true : r.mirror_on === false ? false : null,
        updatedAt: text(r.updated_at),
        ownerKind: text(r.owner_kind) ?? 'org',
        openIssues: typeof r.open_issues === 'number' ? r.open_issues : null,
      },
    ];
  });
}

/** 我协作的实例一行（GET /api/auth/me 的 collaborations；2026-12-16 组织席位起带）。
 *  ref 缺失回落 owner/name；role 与 owner_kind 照 hub，没给=null（匿名期间的实例不列——hub 的口径）。 */
export interface CollaborationRow {
  owner: string;
  name: string;
  ref: string;
  role: string | null;
  ownerKind: string | null;
}

/** GET /api/auth/me：我协作的实例（cookie 与 Bearer 都行，这里走带凭据的通道）。旧版 hub
 *  的应答没有 collaborations 键 → 空数组。非 2xx 抛 HubApiError。 */
export async function fetchMyCollaborations(home: string): Promise<CollaborationRow[]> {
  const res = await authedFetch(home, '/api/auth/me');
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body), grantedScopes(home));
  const rows = Array.isArray(body.collaborations) ? (body.collaborations as Record<string, unknown>[]) : [];
  return rows.flatMap((r) => {
    const owner = text(r.owner);
    const name = text(r.name);
    if (owner === null || name === null) return [];
    return [
      {
        owner,
        name,
        ref: text(r.ref) ?? `${owner}/${name}`,
        role: text(r.role),
        ownerKind: text(r.owner_kind),
      },
    ];
  });
}

/** hub 节点一行。nodeHash 是 GET /api/v1/pop/<hash> 的地址（按哈希取字节）；rootHash 是包含它的那篇
 *  文档（回上下文用）；source 是出处实践（与 practi source 同口径）。 */
export interface RemoteNode {
  nodeHash: string;
  /** action | practice；hub 没给或不认识 = null */
  type: string | null;
  name: string;
  description: string | null;
  /** 机审判定（APPROVED / null …），原样透传 */
  reviewResult: string | null;
  /** 被包含 N 次 */
  refCount: number;
  /** 被多少独立推送人（真实主账户）原样引用过——改写衍生不计入（POP 3.0.0）；hub 没给 = 0 */
  authorRefCount: number;
  /** 声明的父亲数（origin 数组长度，POP 3.0.0）；hub 没给 = 0 */
  originCount: number;
  /** 节点首次入库时间（ISO）；hub 没给 = null */
  createdAt: string | null;
  /** 包含它的根文档哈希；hub 没给 = null */
  rootHash: string | null;
  /** 出处实践；hub 没给 = null */
  source: { owner: string; name: string; ref: string; publishedAt: string | null } | null;
  /** 两个照做结果数（useful/not_useful，契约第 4 节；永不相加、不进排序）。
   *  旧版 hub 不给这个键 = undefined（行里不写，不补零） */
  outcomes?: { useful: number; not_useful: number };
}

/** 节点检索行的映射：node_hash 或 name 不是非空字符串的行丢弃；source 不是对象或缺 owner/name
 *  → null；source.ref 缺省回落 `<owner>/<name>`（与 forkedFromOf 同思路）；ref_count、
 *  author_ref_count、origin_count 不是数字 → 0；其余字符串键用 text()（hub 没给 = null） */
function toNode(row: Record<string, unknown>): RemoteNode | null {
  const nodeHash = text(row.node_hash);
  const name = text(row.name);
  if (nodeHash === null || name === null) return null;
  const rawSource = typeof row.source === 'object' && row.source !== null ? (row.source as Record<string, unknown>) : null;
  const srcOwner = rawSource !== null ? text(rawSource.owner) : null;
  const srcName = rawSource !== null ? text(rawSource.name) : null;
  const rawOutcomes = typeof row.outcomes === 'object' && row.outcomes !== null ? (row.outcomes as Record<string, unknown>) : null;
  return {
    nodeHash,
    type: text(row.type),
    name,
    description: text(row.description),
    reviewResult: text(row.review_result),
    refCount: typeof row.ref_count === 'number' ? row.ref_count : 0,
    authorRefCount: typeof row.author_ref_count === 'number' ? row.author_ref_count : 0,
    originCount: typeof row.origin_count === 'number' ? row.origin_count : 0,
    createdAt: text(row.created_at),
    rootHash: text(row.root_hash),
    source:
      rawSource !== null && srcOwner !== null && srcName !== null
        ? {
            owner: srcOwner,
            name: srcName,
            ref: text(rawSource.ref) ?? `${srcOwner}/${srcName}`,
            publishedAt: text(rawSource.published_at),
          }
        : null,
    // 照做结果两个数：hub 行里有且两个都是数字才写（旧版 hub 没有这个键、形状不对就不写）
    ...(rawOutcomes !== null && typeof rawOutcomes.useful === 'number' && typeof rawOutcomes.not_useful === 'number'
      ? { outcomes: { useful: rawOutcomes.useful, not_useful: rawOutcomes.not_useful } }
      : {}),
  };
}

/** 节点检索（GET /api/v1/pop/search?scope=nodes，匿名）：hub 的词法排名（按整串匹配）。
 *  total = 命中总数（hub 封顶 50）。
 *  返回 null = 这个 hub 还没有节点检索（scope=nodes 不被识别：400 E_SCHEMA——这条函数自己拼的请求，
 *  支持它的 hub 不会回这个码）。其他非 2xx 抛 HubApiError（hub 的码原样透传）。 */
export async function fetchPublicNodes(
  remote: string,
  q: string,
  limit: number
): Promise<{ results: RemoteNode[]; total: number } | null> {
  const qs = new URLSearchParams({ q, scope: 'nodes', limit: String(limit) });
  let res: ApiReply;
  try {
    res = toReply(await fetchUrl(`${remote}/api/v1/pop/search?${qs}`));
  } catch (e) {
    throw new Error(`cannot reach ${remote} — is the hub running? (${(e as Error).message})`);
  }
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (res.status === 400 && text(body.code) === 'E_SCHEMA') return null;
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body));
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  return {
    results: results.flatMap((r) => {
      const node = toNode(r);
      return node ? [node] : [];
    }),
    total: typeof body.total === 'number' ? body.total : results.length,
  };
}

/** 当前登录账号（auth username）——实例地址的 owner 段（/u/{account}/{name}） */
export async function fetchMyUsername(home: string, remote: string): Promise<string> {
  const res = await authedFetch(home, '/api/auth/me');
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  const username = text(body.username);
  if (username === null) {
    throw new Error(`cannot tell which account is signed in — ${res.ok ? 'no username in the reply' : hubError(res.status, body)}`);
  }
  return username;
}

/** 实例地址的 owner 段：裸 <名>＝我自己的实例，缺省由登录账号补全（各实例命令共用一个口径） */
export async function resolveInstanceOwner(dataDir: string, remote: string, owner: string | undefined): Promise<string> {
  return owner ?? fetchMyUsername(dataDir, remote);
}

/** 实例与实践集 URL 路径段的唯一拼法（2026-12-01 匿名三段起）：实名两段
 *  `<owner>/<name>`，匿名三段 `anonymous/<name>/<seq>`（给了 seq 即匿名形）。
 *  段内 encodeURIComponent（实践集名可中文）。旧版 hub 不认三段路径（404）。 */
export function hubRefPath(owner: string, name: string, seq?: number): string {
  return seq !== undefined
    ? `anonymous/${encodeURIComponent(name)}/${seq}`
    : `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** 出处登记（hub 的 source 对象）：这份内容在 hub 上现存最早的公开（或匿名）登记所在的实践；
 *  与观察者无关。source 缺键 / null / 字段残缺一律按 null（= hub 上没有公开登记）——
 *  旧版 hub 不给这个键，同样按没有。 */
export interface PopSourceRow {
  ref: string;
  owner: string;
  name: string;
  published_at: string | null;
}

function sourceRow(v: unknown): PopSourceRow | null {
  if (typeof v !== 'object' || v === null) return null;
  const raw = v as Record<string, unknown>;
  const ref = text(raw.ref);
  const owner = text(raw.owner);
  const name = text(raw.name);
  return ref !== null && owner !== null && name !== null
    ? { ref, owner, name, published_at: text(raw.published_at) }
    : null;
}

/** outcomes 汇总（契约第 2 节：{ useful, not_useful, mine }）的读法：两个数齐全的对象才认
 *  ——缺任何一个数（旧 hub 没有这个键、或形状不对）返回 null，调用处整个不写；
 *  mine 照 hub 原样（自己的照做结果或 null，匿名读恒 null）。 */
export function outcomesSummary(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'object' || v === null) return null;
  const raw = v as Record<string, unknown>;
  return typeof raw.useful === 'number' && typeof raw.not_useful === 'number' ? raw : null;
}

/** GET /api/v1/pop/source/<hash>：按内容哈希查出处登记（`practi source` 用）。
 *  404 = hub 上读不到那份文档（不存在/不可读），以 HubApiError(status 404) 抛出。 */
export async function fetchPopSource(dataDir: string, remote: string, hash: string): Promise<{ hash: string; source: PopSourceRow | null }> {
  const res = await readFetch(dataDir, remote, `/api/v1/pop/source/${encodeURIComponent(hash)}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  return { hash: text(body.hash) ?? hash, source: sourceRow(body.source) };
}

/** hub 端点一律要 `sha256:` 全形 root_hash；CLI 面子统一接受裸 64-hex 自动补前缀。
 *  前缀短哈希这里不猜——直传端点的命令没法可靠解析任意公开文档的前缀，
 *  宁要全哈希也不要猜错。返回 null = 不是全哈希。 */
export function normalizeHashRef(ref: string): string | null {
  const hex = ref.replace(/^sha256:/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? `sha256:${hex}` : null;
}

/** GET /api/v1/pop/<hash>：按哈希读文档信封，回 `document` 字段（展开过的完整文档）。
 *  调用方 parseDocument 验根（内容寻址的客户端责任）。非 2xx 抛 HubApiError
 *  （404 = hub 上读不到：不存在/私密/封禁）。 */
export async function fetchPopDocument(dataDir: string, remote: string, hash: string): Promise<unknown> {
  const res = await readFetch(dataDir, remote, `/api/v1/pop/${encodeURIComponent(hash)}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  if (body.document === undefined || body.document === null) {
    throw new Error(`${hash} — response missing document`);
  }
  return body.document;
}

/** GET /api/v1/pop/<hash> 信封里的 created_at（节点行全局首存时间，裁决 25b 用）：
 *  读不到（404＝未公开的改写叶子）或字段缺失/不成日期 → null，调用方跳过时间比较。 */
export async function fetchPopCreatedAt(dataDir: string, remote: string, hash: string): Promise<Date | null> {
  const res = await readFetch(dataDir, remote, `/api/v1/pop/${encodeURIComponent(hash)}`);
  if (!res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const c = body.created_at;
  return typeof c === 'string' && !Number.isNaN(Date.parse(c)) ? new Date(c) : null;
}

/** lineage/check 的一行（children/siblings 行，POP 3.0.0 §5.3）。source 是出处实践
 *  （DocSourceView 同口径）：ref 缺省回落 `<owner>/<name>`；owner_kind hub 给了才带
 *  （null=没给）。content_hash hub 给了才带（步骤本体哈希，POP 3.0.0 §9.1 更新发现的
 *  排除键——与叶子的相同＝同一个步骤、只差接线或来路，不算更新）。upstream 行筛选归
 *  调用方（outdated 只报 true 的）。 */
export interface LineageRow {
  hash: string;
  name: string;
  /** 节点行全局首存时间（裁决 25b 的判定键：同主体候选早于叶子自身＝自己更早的平行改写）；
   *  hub 一直发，旧 hub 可能没有 → 可选，缺了就跳过 25b 那条排除 */
  created_at?: string;
  upstream: boolean;
  source: { ref: string; owner: string; owner_kind: string | null; name: string } | null;
  content_hash?: string;
}

/** lineage/check 的单输入结果：parents 是该节点声明的 origin 原值数组（供客户端递归），
 *  children＝改写了它的后代（verbatim 叶子的更新），siblings＝同父亲的其它改写体
 *  （改写叶子的上游新版）；has_more＝各方向被 10 条封顶后还有更多 */
export interface LineageCheckResult {
  hash: string;
  parents: string[];
  children: LineageRow[];
  siblings: LineageRow[];
  childrenHasMore: boolean;
  siblingsHasMore: boolean;
}

function lineageRow(v: unknown): LineageRow | null {
  if (typeof v !== 'object' || v === null) return null;
  const raw = v as Record<string, unknown>;
  const hash = text(raw.hash);
  const name = text(raw.name);
  if (hash === null || name === null) return null;
  const src = typeof raw.source === 'object' && raw.source !== null ? (raw.source as Record<string, unknown>) : null;
  const owner = src !== null ? text(src.owner) : null;
  const sname = src !== null ? text(src.name) : null;
  const row: LineageRow = {
    hash,
    name,
    upstream: raw.upstream === true,
    source:
      src !== null && owner !== null && sname !== null
        ? {
            owner,
            name: sname,
            ref: text(src.ref) ?? `${owner}/${sname}`,
            owner_kind: text(src.owner_kind),
          }
        : null,
  };
  if (typeof raw.content_hash === 'string') row.content_hash = raw.content_hash; // 应答里是字符串才带上，没有就不出现这个键
  if (typeof raw.created_at === 'string') row.created_at = raw.created_at; // 首存时间（裁决 25b 的判定键），没有就不出现这个键
  return row;
}

function lineageResult(v: unknown): LineageCheckResult | null {
  if (typeof v !== 'object' || v === null) return null;
  const raw = v as Record<string, unknown>;
  const hash = text(raw.hash);
  if (hash === null) return null;
  const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
  const rows = (x: unknown): LineageRow[] =>
    arr(x).flatMap((r) => {
      const row = lineageRow(r);
      return row ? [row] : [];
    });
  return {
    hash,
    parents: arr(raw.parents).filter((p): p is string => typeof p === 'string'),
    children: rows(raw.children),
    siblings: rows(raw.siblings),
    childrenHasMore: raw.children_has_more === true,
    siblingsHasMore: raw.siblings_has_more === true,
  };
}

/**
 * POST /api/v1/pop/lineage/check（POP 3.0.0 §5.3，批量更新检测）：1–50 个哈希一批
 * （>50 客户端分批，调用方负责），应答 results 顺序与输入一致；查不到的输入统一空形状
 * （与「没有更新」不可区分，无存在性探针）。hub 没有这个端点（旧版路由不落：404/405）→
 * E_HUB_UNSUPPORTED、hint 写最低 hub 版本；其余非 2xx 抛 HubApiError（401→2、403→3、其余 1）。
 */
export async function checkLineage(dataDir: string, remote: string, hashes: string[]): Promise<LineageCheckResult[]> {
  const res = await readFetch(dataDir, remote, '/api/v1/pop/lineage/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hashes }),
  });
  if (res.status === 404 || res.status === 405) {
    throw new CliError(
      'E_HUB_UNSUPPORTED',
      'this hub does not have the lineage check endpoint yet',
      EXIT.FAILED,
      undefined,
      res.status,
      `it needs practihub v${MIN_HUB_POP3_VERSION} or later`,
    );
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body), grantedScopes(dataDir));
  const results = Array.isArray(body.results) ? body.results : [];
  return results.flatMap((r) => {
    const mapped = lineageResult(r);
    return mapped ? [mapped] : [];
  });
}

/** GET /api/v1/pop/<hash>/lineage 的多跳应答（2026-12-31 老板定案的多跳追溯）：行内字段
 *  hub 给什么就是什么（CLI 不解释），按方向取对应的数组（back→ancestors、forward→
 *  descendants、latest→tips）。depth＝行所在层（祖先链比 n 浅时停在最深层），只 back/
 *  forward 有；truncated＝预算截断、结果不全。 */
export interface LineageTraceResult {
  hash: string;
  ancestors?: unknown[];
  descendants?: unknown[];
  tips?: unknown[];
  depth?: number;
  truncated: boolean;
}

/**
 * GET /api/v1/pop/<hash>/lineage?dir=<parents|children>&depth=<n|latest>（多跳谱系）：
 * dir=parents 回溯第 n 级祖先、dir=children 精确第 n 层后代、depth=latest 全部末端后代。
 * 非 2xx 照读路径统一出口抛 HubApiError（404＝不可达，与按哈希读同门）。行原样透传——
 * 行的解释归调用方；步数大由 hub 的节点预算截断（truncated）。
 */
export async function fetchLineageTrace(
  dataDir: string,
  remote: string,
  hash: string,
  dir: 'parents' | 'children',
  depth: number | 'latest',
): Promise<LineageTraceResult> {
  const res = await readFetch(
    dataDir,
    remote,
    `/api/v1/pop/${encodeURIComponent(hash)}/lineage?dir=${dir}&depth=${depth}`,
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  const rows = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);
  const d = body.depth;
  return {
    hash: text(body.hash) ?? hash,
    ...(dir === 'parents' ? { ancestors: rows(body.ancestors) } : {}),
    ...(dir === 'children' && depth !== 'latest' ? { descendants: rows(body.descendants) } : {}),
    ...(dir === 'children' && depth === 'latest' ? { tips: rows(body.tips) } : {}),
    ...(typeof d === 'number' ? { depth: d } : {}),
    truncated: body.truncated === true,
  };
}

// ── 直读面（带地址直接操作 hub，2026-11-27）：不落 workspace 的实例视图与修订读取 ──

/** 实例视图的直读形态（GET /api/v1/instances/{o}/{n}?branch=）：比 InstanceChainView
 *  多带元数据与修订详情（message/created_at/status），供 show/log/set 直连 hub 用。
 *  text() 复用下方发现面的同名工具 */

/** 实例视图里的 fork 信息（非 fork 时 hub 给 null，CLI 侧也 null）；旧版 hub 不给
 *  fork 字段时同样按 null。upstream=上游地址（对观察者不可见时 null） */
export interface DirectForkInfo {
  upstream_available: boolean;
  /** 上游的引用串（匿名上游是三段 anonymous/<name>/<seq>）；旧版 hub 没给时缺省 */
  upstream: { owner: string; name: string; ref?: string } | null;
  mirror_on: boolean;
  upstream_lost: boolean;
  can_mirror: boolean;
}

export interface DirectInstanceView {
  name: string;
  /** 引用串：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（行缺失时回落地址段） */
  ref: string;
  description: string | null;
  visibility: string;
  /** 被改进实践的根哈希（refines 边）；null=无 */
  refines: string | null;
  owner: { account: string };
  branches: { name: string; head_hash: string | null; is_default: boolean }[];
  branch: string;
  /** 当前支 tip（null=尚无版本） */
  branch_head_hash: string | null;
  /** 当前支历史，新的在先 */
  revisions: { seq: number; root_hash: string; parent_hash: string | null; message: string; created_at: string; status: string }[];
  /** fork 信息（非 fork 为 null）；旧版 hub 不给这个字段时也按 null */
  fork: DirectForkInfo | null;
  /** 讨论开关 */
  issues_enabled: boolean;
  /** 当前观察者能否写内容（hub 的 writable 位，10.1 第 1 条的本地预检用）；旧版 hub
   *  不给这个键 → undefined（预检随之跳过，写请求由 hub 的门接） */
  writable?: boolean;
  /** 当前观察者是否主人级（hub 的 manageable 位，历史改写的本地预检用）；旧版 hub 不给 → undefined */
  manageable?: boolean;
  /** 内部读者位（协作者／组织成员在列，hub 的 privileged）——区分「viewer 协作者」与
   *  「旁人」好把话说准；旧版 hub 不给 → undefined */
  privileged?: boolean;
}

/** hub 应答的非 2xx：带 status 与 E_ 码，写路径按码给可执行的下一步
 *  （E_INSTANCE_NOT_FOUND → 提示 new、E_BRANCH_NOT_FOUND → 建支、E_HEAD_MOVED → 重读）。
 *  message 与 hubErrorMessage 同形——`hub returned HTTP <s> (<code>) — <detail>`；
 *  并进 CliError 体系（4b-1）：code 是 hub 的码（缺省 E_HUB_ERROR）、status 带上，
 *  退出码 401→2、403→3、其余 1；403 且 E_SCOPE 时 hint 按 scopeHint 生成（调用处拿得到配置家的传 currentScope，hint 里才带得上人已有的范围）。 */
export class HubApiError extends CliError {
  constructor(
    readonly status: number,
    code: string | null,
    message: string,
    currentScope?: string | null,
    // 写路径在抛出点手里有应答体时，把发布闸的动态 hint（publishPermissionHint）传进来——
    // 体里的 subject/missing 不进 message，构造器自己生成不了
    hint?: string,
  ) {
    // code 归一后交给基类（继承的 .code 即生效码：应答没给 → E_HUB_ERROR）
    super(
      code ?? 'E_HUB_ERROR',
      message,
      status === 401 ? EXIT.NOT_LOGGED_IN : status === 403 ? EXIT.FORBIDDEN : EXIT.FAILED,
      undefined,
      status,
      hint ??
        (status === 403 && code === 'E_SCOPE' ? scopeHint(currentScope ?? null, missingScopesOf(message)) : undefined),
    );
  }
}

/** GET 实例视图（show/log 直读共用口径）。走 readFetch：没登录以匿名读公开面，读不到按 404 抛 */
export async function fetchDirectInstance(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  branch?: string
): Promise<DirectInstanceView> {
  const q = branch !== undefined ? `?branch=${encodeURIComponent(branch)}` : '';
  const res = await readFetch(
    dataDir,
    remote,
    `/api/v1/instances/${hubRefPath(owner, name, seq)}${q}`
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  const revisions = Array.isArray(body.revisions) ? (body.revisions as Record<string, unknown>[]) : [];
  // fork 字段：不是对象就给 null；upstream 不是带两个非空字符串的对象就给 null；四个布尔缺省 false
  const forkRaw = typeof body.fork === 'object' && body.fork !== null ? (body.fork as Record<string, unknown>) : null;
  const upRaw = forkRaw !== null && typeof forkRaw.upstream === 'object' && forkRaw.upstream !== null ? (forkRaw.upstream as Record<string, unknown>) : null;
  const upOwner = upRaw !== null ? text(upRaw.owner) : null;
  const upName = upRaw !== null ? text(upRaw.name) : null;
  const upRef = upRaw !== null ? text(upRaw.ref) : null;
  const fork: DirectForkInfo | null =
    forkRaw === null
      ? null
      : {
          upstream_available: forkRaw.upstream_available === true,
          upstream:
            upOwner !== null && upName !== null
              ? { owner: upOwner, name: upName, ...(upRef !== null ? { ref: upRef } : {}) }
              : null,
          mirror_on: forkRaw.mirror_on === true,
          upstream_lost: forkRaw.upstream_lost === true,
          can_mirror: forkRaw.can_mirror === true,
        };
  const viewName = text(body.name) ?? name;
  return {
    name: viewName,
    ref: text(body.ref) ?? hubRefPath(owner, viewName, seq),
    description: text(body.description),
    visibility: text(body.visibility) ?? 'PRIVATE',
    refines: text(body.refines),
    owner: { account: (body.owner as { account?: unknown } | undefined)?.account === undefined ? owner : String((body.owner as { account: unknown }).account) },
    branches: (Array.isArray(body.branches) ? (body.branches as Record<string, unknown>[]) : [])
      .filter((b) => text(b.name) !== null)
      .map((b) => ({
        name: text(b.name) as string,
        head_hash: text(b.head_hash),
        is_default: b.is_default === true,
      })),
    branch: text(body.branch) ?? branch ?? 'main',
    branch_head_hash: text(body.branch_head_hash),
    revisions: revisions
      .filter((r) => text(r.root_hash) !== null && typeof r.seq === 'number')
      .map((r) => ({
        seq: r.seq as number,
        root_hash: text(r.root_hash) as string,
        parent_hash: text(r.parent_hash),
        message: text(r.message) ?? '',
        created_at: text(r.created_at) ?? '',
        status: text(r.status) ?? 'PRIVATE',
      })),
    fork,
    issues_enabled: typeof body.issues_enabled === 'boolean' ? body.issues_enabled : true,
    // 三个权限位：hub 给了布尔才带（旧版 hub 不给 → undefined）
    ...(typeof body.writable === 'boolean' ? { writable: body.writable } : {}),
    ...(typeof body.manageable === 'boolean' ? { manageable: body.manageable } : {}),
    ...(typeof body.privileged === 'boolean' ? { privileged: body.privileged } : {}),
  };
}

/** GET 单修订（show 直读）：返回展开过的完整文档。哈希验算在调用方（show 要先
 *  parseDocument 再对根，两步并一步就不重复解析了）。withSource 路径带 `?source=1&outcomes=1`、
 *  其余带 `?outcomes=1`（照做结果第一批：一律要结果汇总——旧版 hub 不认这个参数也不报错，
 *  只是应答没有这个键）；应答多带出处登记 `source`（hub 侧多几次数组库查询——只有 show
 *  用，clone/pull 不带）与结果汇总 `outcomes`（outcomesSummary 的读法，旧 hub / 形状不对 = null）。 */
export async function fetchDirectRevision(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  hash: string,
  opts?: { withSource?: boolean }
): Promise<{ root_hash: string; document: unknown; status: string; source: PopSourceRow | null; outcomes: Record<string, unknown> | null }> {
  const query = opts?.withSource === true ? '?source=1&outcomes=1' : '?outcomes=1';
  const res = await readFetch(
    dataDir,
    remote,
    `/api/v1/instances/${hubRefPath(owner, name, seq)}/revisions/${encodeURIComponent(hash)}${query}`
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  if (body.document === undefined || body.document === null) {
    throw new Error(`${hash} — response missing document`);
  }
  return {
    root_hash: text(body.root_hash) ?? hash,
    document: body.document,
    status: text(body.status) ?? 'PRIVATE',
    source: sourceRow(body.source),
    outcomes: outcomesSummary(body.outcomes),
  };
}

/** PATCH 实例元数据（set / visibility）：body 只带调用方给的字段。
 *  signing（改署名时传）：这一步带非空 alias 且是显式 --alias 给的，才走 authedFetchSigned。 */
export async function patchInstanceMetadata(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  patch: Record<string, unknown>,
  signing?: Signing
): Promise<Record<string, unknown>> {
  const send = () =>
    authedFetch(dataDir, `/api/v1/instances/${hubRefPath(owner, name, seq)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
  const res =
    signing !== undefined && typeof patch.alias === 'string' && patch.alias !== ''
      ? await authedFetchSigned(dataDir, signing, send)
      : await send();
  const body = (await res.json().catch(() => ({})) as Record<string, unknown>);
  if (!res.ok)
    throw new HubApiError(
      res.status,
      text(body.code),
      hubErrorMessage(res.status, body),
      grantedScopes(dataDir),
      publishPermissionHint(body), // 改署名等写请求撞发布闸（E_PUBLISH_NOT_ALLOWED）时带上 subject/missing 的 hint
    );
  return body;
}

/** POST fork：把上游的公开版本复制成自己名下的实例（hub 的 ForkResult 原样返回；
 *  forked_from.ref 旧版 hub 不给——可选） */
export interface ForkResult {
  id: string;
  name: string;
  visibility: string;
  owner: string;
  forked_from: { owner: string; name: string; ref?: string };
  mirror: boolean;
}

/** POST /api/v1/instances/<ref 路径>/forks：fork 一个实践到自己（或组织，2026-12-16 起
 *  body.org＝组织落点，带 org 时不带 alias）名下。
 *  body 只带调用方给的字段（name/visibility/mirror 都可省——缺省由 hub 决定：
 *  名字沿用上游、可见性跟随上游、mirror=false；alias=署名落点，''＝主名）。
 *  signing（body.alias 的来源）：显式 --alias 给的非空署名走 authedFetchSigned（查无就建）。 */
export async function forkInstanceOnHub(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  body: { name?: string; visibility?: 'PRIVATE' | 'PUBLIC'; mirror?: boolean; alias?: string; org?: string },
  signing?: Signing
): Promise<ForkResult> {
  const payload: Record<string, unknown> = {};
  if (body.name !== undefined) payload.name = body.name;
  if (body.visibility !== undefined) payload.visibility = body.visibility;
  if (body.mirror !== undefined) payload.mirror = body.mirror;
  if (body.alias !== undefined) payload.alias = body.alias;
  if (body.org !== undefined) payload.org = body.org;
  const send = (): Promise<ApiReply> =>
    authedFetch(dataDir, `/api/v1/instances/${hubRefPath(owner, name, seq)}/forks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const res =
    signing !== undefined && typeof payload.alias === 'string' && payload.alias !== ''
      ? await authedFetchSigned(dataDir, signing, send)
      : await send();
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new HubApiError(
      res.status,
      text(resBody.code),
      hubErrorMessage(res.status, resBody),
      grantedScopes(dataDir),
      publishPermissionHint(resBody), // fork 落点撞发布闸（E_PUBLISH_NOT_ALLOWED）时带上 subject/missing 的 hint
    );
  return resBody as unknown as ForkResult;
}

// ── 实践集（collection，hub v0.2.32 起）读取面：清单视图的 CLI 侧投影 ──

/** 实践集（hub v0.2.32 起）：用户自己建的有序清单，把自己的或他人的实践收藏进去 */
export interface CollectionListItem {
  name: string;
  description: string | null;
  visibility: string;
  items: number;
  /** ISO 时间；hub 没给=null */
  updated: string | null;
  /** 署名段（hub v0.2.59 起带）：这份实践集所在空间的对外名字——主名空间＝账号名，别名空间＝
   *  别名名。操作它的坐标是 `<owner>/<name>`；两个空间可以同名。旧版 hub 不给这个键＝null */
  owner: string | null;
  /** 别名署名时＝别名名；主名署名、或旧版 hub 不给这个键＝null */
  alias: string | null;
}

/** 条目指向的实践（对当前观察者可见时才有）；null=已不可用 */
export interface CollectionItemInstance {
  owner: string;
  name: string;
  /** 引用串：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（行缺失时回落 owner/name） */
  ref: string;
  visibility: string;
  isFork: boolean;
  mirror: boolean;
  /** 当前观察者在这个实践上能看到的最新版本；null=看不到任何版本 */
  head: string | null;
}

export interface CollectionItem {
  id: string;
  position: number;
  instance: CollectionItemInstance | null;
  added: string | null;
}

export interface CollectionView {
  name: string;
  /** 引用串：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（行缺失时回落 owner/name） */
  ref: string;
  description: string | null;
  visibility: string;
  owner: string;
  mine: boolean;
  items: CollectionItem[];
  created: string | null;
  updated: string | null;
}

/** 旧版 hub：还没有读单个实践集的接口（v0.2.32 及更早）——退出 1（CliError 体系） */
export class CollectionUnsupportedError extends CliError {
  constructor(message: string) {
    super('E_HUB_UNSUPPORTED', message, EXIT.FAILED);
  }
}

/** 实践集列表应答体 → 条目行（自己的列表与某账号的公开列表共用同一映射） */
function collectionList(body: Record<string, unknown>): CollectionListItem[] {
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  return results.flatMap((r) => {
    const name = text(r.name);
    if (name === null) return [];
    return [
      {
        name,
        description: text(r.description),
        visibility: text(r.visibility) ?? 'PRIVATE',
        items: typeof r.item_count === 'number' ? r.item_count : 0,
        updated: text(r.updated_at),
        owner: text(r.owner_account),
        alias: text(r.alias),
      },
    ];
  });
}

/** GET /api/v1/collections：登录者自己的全部实践集（含私密）。非 2xx 抛 HubApiError */
export async function fetchMyCollections(dataDir: string, remote: string): Promise<CollectionListItem[]> {
  const res = await authedFetch(dataDir, '/api/v1/collections');
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body), grantedScopes(dataDir));
  return collectionList(body);
}

/** 某个账号的公开实践集（GET /api/v1/users/:username/collections，hub v0.2.34 起；匿名可读）。
 *  返回 null = 没有这个账号（404 `{ error: "User not found" }`）；旧版 hub 没有这条路由、回的是 404 的
 *  HTML 页面——抛 CollectionUnsupportedError */
export async function fetchAccountCollections(remote: string, owner: string): Promise<CollectionListItem[] | null> {
  let res: ApiReply;
  try {
    res = toReply(await fetchUrl(`${remote}/api/v1/users/${encodeURIComponent(owner)}/collections`));
  } catch (e) {
    throw new Error(`cannot reach ${remote} — is the hub running? (${(e as Error).message})`);
  }
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (res.status === 404) {
    if (body.error === "User not found") return null;
    throw new CollectionUnsupportedError(hubErrorMessage(res.status, body));
  }
  if (!res.ok) throw new HubApiError(res.status, text(body.code), hubErrorMessage(res.status, body));
  return collectionList(body);
}

/** GET /api/v1/collections/<ref 路径>：单个实践集视图（公开任何人可读，匿名集匿名可读，
 *  私密仅 owner）。405、或 404 但应答体不是带 E_COLLECTION_NOT_FOUND 码的 JSON → 旧版 hub
 *  没有这个端点，抛 CollectionUnsupportedError；其余非 2xx 抛 HubApiError（同
 *  fetchDirectInstance 的写法）。 */
export async function fetchCollection(dataDir: string, remote: string, owner: string, name: string, seq?: number): Promise<CollectionView> {
  const res = await readFetch(
    dataDir,
    remote,
    `/api/v1/collections/${hubRefPath(owner, name, seq)}`
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const code = text(body.code);
  if (res.status === 405 || (res.status === 404 && code !== 'E_COLLECTION_NOT_FOUND')) {
    throw new CollectionUnsupportedError(hubErrorMessage(res.status, body));
  }
  if (!res.ok) throw readFailure(res, body, grantedScopes(dataDir));
  // 条目按 position 升序；instance 是对象且 owner/name 都非空才映射，否则按「已不可用」null；
  // 文本字段缺失给 null、布尔缺省 false
  const rawItems = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  const items: CollectionItem[] = rawItems.flatMap((r) => {
    const id = text(r.id);
    if (id === null || typeof r.position !== 'number') return [];
    const raw = typeof r.instance === 'object' && r.instance !== null ? (r.instance as Record<string, unknown>) : null;
    const instOwner = raw !== null ? text(raw.owner) : null;
    const instName = raw !== null ? text(raw.name) : null;
    const instance: CollectionItemInstance | null =
      raw !== null && instOwner !== null && instName !== null
        ? {
            owner: instOwner,
            name: instName,
            ref: text(raw.ref) ?? `${instOwner}/${instName}`,
            visibility: text(raw.visibility) ?? 'PRIVATE',
            isFork: raw.is_fork === true,
            mirror: raw.mirror_on === true,
            head: text(raw.head_hash),
          }
        : null;
    return [{ id, position: r.position, instance, added: text(r.added_at) }];
  });
  items.sort((a, b) => a.position - b.position);
  // 对外序号按列表顺序编成 1..n：hub 删条目后原始 position 不重排（会留 1、3、4 这样的空档），
  // 而 `#N`、`--to N`、show 打出来的序号说的都是「列表里的第几个」，不是 hub 的原始 position
  items.forEach((it, i) => {
    it.position = i + 1;
  });
  const ownerAccount =
    typeof body.owner === 'object' && body.owner !== null ? text((body.owner as Record<string, unknown>).account) : null;
  const viewName = text(body.name) ?? name;
  return {
    name: viewName,
    ref: text(body.ref) ?? `${ownerAccount ?? owner}/${viewName}`,
    description: text(body.description),
    visibility: text(body.visibility) ?? 'PRIVATE',
    owner: ownerAccount ?? owner,
    mine: body.mine === true,
    items,
    created: text(body.created_at),
    updated: text(body.updated_at),
  };
}

// ── blob 通道（hub 扩展端点 /api/v1/blobs/{hash}，spec §5/§8；hub 2026-11-18 正门） ──

/** 递归收集文档树全部附件 hash（action-only，practice 无附件表；ChildRef 子树的字节
 *  随其自身 push 已在 hub，不在此列） */
export function collectAttachmentHashes(node: unknown, out: Set<string> = new Set()): Set<string> {
  if (node === null || typeof node !== 'object') return out;
  const n = node as { attachments?: { hash?: unknown }[]; children?: unknown[] };
  for (const a of n.attachments ?? []) {
    if (typeof a.hash === 'string' && a.hash !== '') out.add(a.hash);
  }
  for (const c of n.children ?? []) collectAttachmentHashes(c, out);
  return out;
}
