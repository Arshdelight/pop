import { spawn } from 'node:child_process';
import { defaultDataDir, describeDataDir } from '../state.js';
import { CLI_VERSION, POP_SPEC_VERSION } from '../version.js';
import {
  deleteIdentity,
  deleteLegacyCredentials,
  identityFilePath,
  isAccessTokenFresh,
  loadLegacyCredentials,
  saveIdentity,
  setCurrentIdentity,
  type Identity,
} from '../credentials.js';
import { KNOWN_SCOPES, DEFAULT_LOGIN_SCOPES } from '../cli/scopes.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, UsageError } from '../cli/errors.js';
import { EXIT } from '../cli/exit.js';
import { hint, printJson } from '../cli/output.js';
import { NotLoggedInError, resolveIdentity, type ResolvedIdentity } from '../cli/identity.js';
import {
  cliResource,
  clientInfo,
  discoverAs,
  registerClient,
  createLoopbackSession,
  generatePkcePair,
  buildAuthorizeUrl,
  exchangeCode,
  revokeToken,
} from '../oauth.js';
import {
  loadRegisteredClientId,
  saveRegisteredClientId,
  forgetRegisteredClientId,
} from '../client-registry.js';
import { validAccessToken } from '../client.js';
import { fetchUrl } from '../net.js';
import { resolveSignature } from '../signature.js';
import { draftsDir } from '../drafts.js';

/** 打开系统默认浏览器的进程调用（命令 + 参数 + 是否 verbatim），按平台给；单独导出以便测试 */
export function browserOpenCommand(
  platform: string,
  url: string
): { cmd: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    // cmd 把 & 当命令分隔符，URL 必须整体加引号（否则带 query 的 OAuth 授权 URL 被截断在首个 &——
    // 2026-10-20 实例文件夹模型重构时丢了引号，登录页报「授权请求不完整」）；
    // start 的首个引号参数是窗口标题占位；/d /s + verbatim 让 cmd 按原样解析这条命令行
    return { cmd: 'cmd', args: ['/d', '/s', '/c', `start "" "${url}"`], verbatim: true };
  }
  return { cmd: platform === 'darwin' ? 'open' : 'xdg-open', args: [url], verbatim: false };
}

/** 打不开浏览器时的兜底（无头环境常见）：说明 + 授权网址的一行 JSON 都走 stderr（与
 *  --no-open 同款，逐行可读）；stdout 只留最后的结果对象，不能被网址打破（卡点 8） */
export function browserOpenFallback(url: string): void {
  hint('could not open the browser');
  process.stderr.write(JSON.stringify({ authorize_url: url }) + '\n');
}

/** 打开系统默认浏览器（oauth 登录流程共用）；打不开时兜底把授权网址转交 stderr */
export function openBrowser(url: string): void {
  const { cmd, args, verbatim } = browserOpenCommand(process.platform, url);
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: verbatim });
    child.on('error', () => browserOpenFallback(url));
    child.unref();
  } catch {
    browserOpenFallback(url);
  }
}

export interface LoginOpts {
  dataDir?: string;
  /** 不自动开浏览器，授权 URL 走 stderr（单行 JSON：{ authorize_url }；适合无头环境/agent） */
  noOpen?: boolean;
  /** 保留兼容旧调用，不再做事——现在每次登录都是“给这个账号换一份凭据”，不需要先退出 */
  reauth?: boolean;
  /** 申请的范围（原始串：空格或逗号分隔；缺省=全部非危险范围） */
  scopes?: string;
}

/** 登录范围：没给就是默认的非危险范围（KNOWN_SCOPES 去掉 practice:delete）；给了就拆开、去重、
 *  按 KNOWN_SCOPES 的顺序排；有不认识的报用法错 */
export function resolveScopes(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_LOGIN_SCOPES];
  const picked = [...new Set(raw.split(/[\s,]+/).filter((s) => s !== ''))];
  const unknown = picked.filter((s) => !(KNOWN_SCOPES as readonly string[]).includes(s));
  if (unknown.length > 0) {
    throw new UsageError(
      `unknown scope${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} — valid scopes: ${KNOWN_SCOPES.join(' ')}`,
    );
  }
  return picked.sort((a, b) => KNOWN_SCOPES.indexOf(a as (typeof KNOWN_SCOPES)[number]) - KNOWN_SCOPES.indexOf(b as (typeof KNOWN_SCOPES)[number]));
}

/** 问 hub 这个 access token 是哪个账号的（GET /api/auth/me）；问不出 → null */
async function usernameForToken(hub: string, accessToken: string): Promise<string | null> {
  try {
    const r = await fetchUrl(`${hub}/api/auth/me`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    const body = JSON.parse(r.bytes.toString('utf8')) as { username?: unknown };
    return typeof body.username === 'string' && body.username !== '' ? body.username.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * practi login [--scopes …] [--no-open]：OAuth 2.1 Authorization Code + PKCE（loopback 回调）
 * 登录 practihub。默认申请全部非危险范围；申请超出已登记客户端的登记范围时重新登记客户端
 * （新 client_id 覆盖记进登记文件）。成功后凭据落在该账号名下（accounts/<账号名>.json）
 * 并成为当前身份。多身份下再登录是正常操作（没有 already logged in 一说）。
 * 升级衔接：盘上还有旧的单文件凭据（practi.auth.json）时，登录顺手把它迁入新布局——
 * 问得出账号名就存成它自己的身份，问不出（过期/另一个 hub 签的）直接丢，旧文件必删。
 */
export async function runLogin(opts: LoginOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const hub = hubUrl();
  const resource = cliResource(hub);
  const scopes = resolveScopes(opts.scopes);

  const session = createLoopbackSession();
  try {
    // client_id 复用：登记文件里有就先问 hub——missing（确认没了）→ 丢掉重登记；
    // exists 且申请的范围超出登记范围 → 重新登记一个（声明这次申请的范围）；unknown → 复用。
    let clientId = loadRegisteredClientId(dataDir, hub);
    if (clientId !== null) {
      const info = await clientInfo(hub, clientId);
      if (info.state === 'missing') {
        forgetRegisteredClientId(dataDir, hub);
        clientId = null;
      } else if (
        info.state === 'exists' &&
        !scopes.every((s) => info.scope.includes(s))
      ) {
        clientId = null;
      }
    }
    if (clientId === null) {
      const { client_id: fresh } = await registerClient(hub, session.redirectUri, scopes);
      // 立刻记账，赶在打开浏览器之前：授权随时可能被中途放弃，登记先落盘，下次登录直接复用
      saveRegisteredClientId(dataDir, hub, fresh);
      clientId = fresh;
    }
    const meta = await discoverAs(hub);
    const pkce = generatePkcePair();
    const url = buildAuthorizeUrl({
      authorizationEndpoint: meta.authorization_endpoint,
      clientId,
      redirectUri: session.redirectUri,
      state: session.state,
      codeChallenge: pkce.challenge,
      resource,
      scope: scopes,
    });
    if (opts.noOpen === true) {
      // 授权网址走 stderr 的一行 JSON（方便逐行读）；stdout 只留最后的结果对象
      process.stderr.write(JSON.stringify({ authorize_url: url }) + '\n');
    } else {
      openBrowser(url);
      hint(`opened ${hub} in the browser — waiting for the authorization…`);
    }

    const code = await session.waitForCode();
    const tokens = await exchangeCode(hub, {
      clientId,
      redirectUri: session.redirectUri,
      code,
      verifier: pkce.verifier,
    });

    // 问 hub 账号名：凭据按账号名落文件，没有它就没法落盘
    const grantedScopes = tokens.scope.split(/\s+/).filter((s) => s !== '');
    const username = await usernameForToken(hub, tokens.access_token);
    if (username === null) {
      throw new CliError('E_LOGIN_ME_FAILED', 'login succeeded but the account name could not be read from the hub', EXIT.FAILED);
    }

    const identity: Identity = {
      schema: 1,
      kind: 'oauth',
      username,
      hub,
      client_id: clientId,
      resource,
      scope: tokens.scope || scopes.join(' '),
      client_name: 'practi cli',
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + tokens.expires_in * 1000,
    };
    // 先落新身份并设为当前（登录＝切到这个账号），再迁旧文件——顺序保证旧迁移不抢当前身份
    saveIdentity(dataDir, identity);
    setCurrentIdentity(dataDir, username);

    // 旧的单文件凭据迁走：access 还新鲜就问出它的账号名，是另一个账号就存成它自己的身份；
    // 问不出（过期、另一个 hub 签的）直接丢。无论哪种，旧文件必删。
    const legacy = loadLegacyCredentials(dataDir);
    if (legacy !== null) {
      if (isAccessTokenFresh(legacy)) {
        const legacyHub = legacy.resource.replace(/\/cli$/, '');
        const legacyName = await usernameForToken(legacyHub, legacy.access_token ?? '');
        if (legacyName !== null && legacyName !== username) {
          saveIdentity(dataDir, {
            schema: 1,
            kind: 'oauth',
            username: legacyName,
            hub: legacyHub,
            client_id: legacy.client_id,
            resource: legacy.resource,
            scope: legacy.scope,
            client_name: legacy.client_name,
            access_token: legacy.access_token,
            expires_at: legacy.expires_at,
            refresh_token: legacy.refresh_token,
          });
        }
      }
      deleteLegacyCredentials(dataDir);
    }

    // 自动生成的账号名（2026-12-14 起＝`u-` + 10 位随机）不提示的话，第一次公开的署名与
    // 地址就是这串随机字符——人不知道它是什么，更不知道能改（卡点 6）
    if (/^u-[0-9a-z]{10}$/i.test(username)) {
      hint('this account name was generated automatically — rename it with `practi account rename <new-name>`; the first rename is free (the SMS code goes to your phone)');
    }

    printJson({
      username,
      hub,
      scopes: grantedScopes.length > 0 ? grantedScopes : scopes,
      identity_file: identityFilePath(dataDir, username),
    });
    return 0;
  } finally {
    session.close();
  }
}

/**
 * practi logout [--as <账号>]：oauth 身份先对它的 hub 尽力 revoke（best-effort，不阻塞），
 * 再删那一个身份文件（--as 或当前身份；来自旧文件的删旧文件）；PRACTI_TOKEN 环境身份
 * 什么都不删。输出 JSON { logged_out: <账号名 | null> }。
 */
export async function runLogout(opts: { dataDir?: string }): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const id = resolveIdentity(dataDir);
  if (id.kind === 'oauth') {
    const oauth = id.identity && id.identity.kind === 'oauth' ? id.identity : null;
    const clientId = oauth?.client_id ?? id.legacy?.client_id ?? '';
    const refreshToken = oauth?.refresh_token ?? id.legacy?.refresh_token ?? '';
    await revokeToken(id.hub, clientId, refreshToken, 'refresh_token');
  }
  if (id.source === 'legacy') {
    deleteLegacyCredentials(dataDir);
  } else if (id.source !== 'env') {
    if (id.username !== null) deleteIdentity(dataDir, id.username);
  }
  printJson({ logged_out: id.username });
  return 0;
}

export interface MeOpts {
  dataDir?: string;
}

/**
 * practi me：版本、配置家、这次连的 hub、身份与 hub 应答（全 JSON）。未登录抛
 * NotLoggedInError（冒到最外层：JSON 错误、退出码 2）。/api/auth/me 不是 200 → account: null。
 * 身份按旧名归档而 hub 报的是新名（2026-12-07 账号名可改）→ stderr 一行提示：令牌照旧
 * 可用，跑 `practi login` 可按新名重新归档；stdout 形状不变。
 */
export async function runMe(opts: MeOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const { dir } = describeDataDir(opts.dataDir);
  // oauth 身份的 access token 过期就先续签；续签失败不拦（me 是用来看现状的，account 报 null 即可）。
  // 没登录时抛 NotLoggedInError。身份解析自己抛的 NotLoggedInError（没有身份、退役的 prak_ 令牌）原样抛：
  // 退回去再解析一次结果一样，只会把“PRACTI_TOKEN is set”那句提示打两遍。
  let id: ResolvedIdentity;
  try {
    id = await validAccessToken(dataDir);
  } catch (e) {
    if (e instanceof NotLoggedInError) throw e;
    id = resolveIdentity(dataDir);
  }
  let account: Record<string, unknown> | null = null;
  try {
    const r = await fetchUrl(`${id.hub}/api/auth/me`, {
      headers: { authorization: `Bearer ${id.accessToken}`, accept: 'application/json' },
    });
    if (r.ok) account = JSON.parse(r.bytes.toString('utf8')) as Record<string, unknown>;
  } catch {
    account = null;
  }
  const scope = id.identity && id.identity.kind === 'oauth' ? id.identity.scope : id.legacy?.scope;
  const scopes = typeof scope === 'string' && scope !== '' ? scope.split(/\s+/).filter((s) => s !== '') : undefined;
  // 改名后的旧归档：盘上的身份文件还叫旧名，hub 已认新名（改名的机器重装/换机常见）
  const hubName = account !== null && typeof account.username === 'string' ? account.username.toLowerCase() : null;
  if (hubName !== null && id.username !== null && hubName !== id.username) {
    hint(
      `this identity is filed under the old name "${id.username}" — the hub now calls it "${hubName}"; the token still works, run \`practi login\` to file it under the new name`,
    );
  }
  // 生效署名（三级选法）：仅别名署名（非主名）时带该键；env 身份（username=null）下
  // PRACTI_ALIAS 仍可解析出署名——照解析器语义
  const signature = resolveSignature(dataDir);
  printJson({
    version: CLI_VERSION,
    pop_spec: POP_SPEC_VERSION,
    data_dir: dir,
    // 工作稿目录（practi 1.0：本地只有工作稿——agent 断点续作时直接看这里）
    drafts_dir: draftsDir(dir),
    hub: id.hub,
    identity: {
      username: id.username,
      source: id.source,
      kind: id.kind,
      ...(scopes !== undefined ? { scopes } : {}),
      ...(signature !== '' ? { signature } : {}),
    },
    account,
  });
  return 0;
}
