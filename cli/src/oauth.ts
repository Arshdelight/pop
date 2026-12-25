import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { fetchUrl } from './net.js';
import { CliError } from './cli/errors.js';
import { EXIT } from './cli/exit.js';

/**
 * OAuth 2.1 client（practi cli ↔ practihub 的 Authorization Server）：
 * 发现 AS metadata → DCR 注册 loopback client → PKCE S256 → 浏览器授权 →
 * loopback 回调收 code → token 端点换 access/refresh。全部走标准端点。
 *
 * 登录流程分步组合（login.ts）：
 *   session = createLoopbackSession()          // 绑定端口，得到 redirectUri + state
 *   { client_id } = registerClient(remote, session.redirectUri)
 *   authorizeUrl = buildAuthorizeUrl(...)      // 含 PKCE challenge + resource + state
 *   code = await session.waitForCode()         // 浏览器授权回调
 *   tokens = await exchangeCode(...)           // code + verifier → access/refresh
 */

const CALLBACK_PATH = '/callback';
const TIMEOUT_MS = 5 * 60 * 1000; // 授权页等待上限

export interface AsMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** CLI 的 resource（RFC 8707 audience）= remote origin + /cli */
export function cliResource(remote: string): string {
  return `${new URL(remote).origin}/cli`;
}

/** net.ts 通道上的 JSON 请求（AGENTS.md 网络统一入口：自动走系统代理），文本+解析双给 */
async function jsonFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
): Promise<{ status: number; ok: boolean; json: unknown; text: string }> {
  const r = await fetchUrl(url, init);
  const text = r.bytes.toString('utf8');
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON 响应保留原文（错误信息用）
  }
  return { status: r.status, ok: r.ok, json, text };
}

/** 从 AS metadata 或约定路径发现端点；缺失时按 practihub 约定回退 */
export async function discoverAs(remote: string): Promise<AsMetadata> {
  const origin = new URL(remote).origin;
  const defaults: AsMetadata = {
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/auth/oauth/token`,
    registration_endpoint: `${origin}/api/auth/oauth/register`,
    revocation_endpoint: `${origin}/api/auth/oauth/revoke`,
  };
  try {
    const r = await jsonFetch(`${origin}/.well-known/oauth-authorization-server`, {
      headers: { accept: 'application/json' },
      timeoutMs: 10_000,
    });
    if (!r.ok) return defaults;
    const meta = r.json as Partial<AsMetadata>;
    return {
      authorization_endpoint: meta.authorization_endpoint ?? defaults.authorization_endpoint,
      token_endpoint: meta.token_endpoint ?? defaults.token_endpoint,
      registration_endpoint: meta.registration_endpoint ?? defaults.registration_endpoint,
      revocation_endpoint: meta.revocation_endpoint ?? defaults.revocation_endpoint,
    };
  } catch {
    return defaults;
  }
}

/** DCR（RFC 7591）：注册一个 loopback 回调的 public client，声明这次申请的范围 */
export async function registerClient(
  remote: string,
  redirectUri: string,
  scope: string[]
): Promise<{ client_id: string }> {
  const meta = await discoverAs(remote);
  const r = await jsonFetch(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'practi cli',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: scope.join(' '),
    }),
    timeoutMs: 15_000,
  });
  if (!r.ok) {
    throw new Error(`client registration failed (HTTP ${r.status}): ${r.text}`);
  }
  return r.json as { client_id: string };
}

/** hub 上这条客户端登记的形态：登记还在吗、登记了哪些范围。
 *  GET /api/auth/oauth/client-info?client_id=…：200 → { state: 'exists', scope }；
 *  404 且 body.error === "Client not found" → missing；
 *  其余（网络失败、5xx、形状不对）→ unknown——只有 hub 确认没了才算没。 */
export async function clientInfo(
  remote: string,
  clientId: string
): Promise<{ state: 'exists'; scope: string[] } | { state: 'missing' } | { state: 'unknown' }> {
  let r: { status: number; ok: boolean; json: unknown; text: string };
  try {
    r = await jsonFetch(
      `${new URL(remote).origin}/api/auth/oauth/client-info?client_id=${encodeURIComponent(clientId)}`,
      { headers: { accept: 'application/json' }, timeoutMs: 10_000 },
    );
  } catch {
    return { state: 'unknown' };
  }
  if (r.ok) {
    const body = r.json as { scope?: unknown } | null;
    if (typeof body === 'object' && body !== null && Array.isArray(body.scope)) {
      const scope = body.scope.filter((s): s is string => typeof s === 'string');
      return { state: 'exists', scope };
    }
    // 200 但形状不对（scope 缺失/不是字符串数组）——不能当成确认存在
    return { state: 'unknown' };
  }
  if (r.status === 404) {
    const body = r.json as Record<string, unknown> | null;
    if (typeof body === 'object' && body !== null && body.error === 'Client not found') return { state: 'missing' };
  }
  return { state: 'unknown' };
}

/** PKCE S256：verifier + challenge */
export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export interface LoopbackSession {
  /** 带实际端口号的回调地址（DCR 注册与 authorize 都用它） */
  redirectUri: string;
  /** CSRF state（要放进 authorize URL 并在回调校验） */
  state: string;
  /** 等待浏览器回调，返回 authorization code（拒绝/超时则 reject） */
  waitForCode(): Promise<string>;
  /** 收尾关闭 server（finally 里调用） */
  close(): void;
}

/**
 * 起 loopback server（RFC 8252）并绑定端口。
 * 必须在 DCR 注册前创建（redirectUri 含端口，注册与授权必须一致）。
 * timeoutMs 只是测试把等待上限调短的缝（默认 5 分钟），生产调用不传。
 */
export function createLoopbackSession(timeoutMs: number = TIMEOUT_MS): LoopbackSession {
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const state = randomBytes(16).toString('hex');

  let resolveCode: ((code: string) => void) | null = null;
  let rejectCode: ((err: Error) => void) | null = null;
  const codePromise = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  // noop handler 在创建时挂上：waitForCode 之前流程失败（registerClient 抛错/port 绑定失败）时
  // close() 会 reject 本 promise——零消费者的拒绝会以未处理拒绝炸出第二份堆栈
  codePromise.catch(() => {});

  let port = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const error = url.searchParams.get('error');
    if (error) {
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end(simplePage('Authorization failed', `The authorization server returned an error: ${escapeHtml(error)}`));
      // 拒绝与超时是登录路上的常客（人没做完/点错了）：带 code 与能照着做的 hint，
      // 不落进 E_INTERNAL 的裸堆栈（卡点 3）
      finish(new CliError('E_LOGIN_DENIED', `authorization denied: ${error}`, EXIT.FAILED, undefined, undefined, 'run `practi login` again'));
      return;
    }
    const code = url.searchParams.get('code');
    const stateParam = url.searchParams.get('state');
    if (!code || stateParam !== state) {
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end(simplePage('Authorization failed', 'Missing or mismatched code/state.'));
      finish(new Error('authorization callback missing code or state mismatch'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(simplePage('Logged in', 'You can close this window and return to the terminal.'));
    finish(null, code);
  });
  server.on('error', (err) => finish(err));
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
    timer = setTimeout(
      () =>
        finish(
          new CliError(
            'E_LOGIN_TIMEOUT',
            'authorization timed out — no browser callback received',
            EXIT.FAILED,
            undefined,
            undefined,
            'run `practi login` again',
          ),
        ),
      timeoutMs,
    );
  });

  function finish(err: Error | null, code?: string) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    server.close(() => {});
    // 浏览器会把回调这条连接留着当 keep-alive：只关监听套接字的话，进程要等浏览器自己断开才退
    // （实测几秒，别的浏览器可能更久）。应答已经发完，空闲连接直接收掉，命令拿到结果就走
    server.closeIdleConnections();
    if (err) rejectCode?.(err);
    else resolveCode?.(code ?? '');
  }

  return {
    get redirectUri(): string {
      return `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    },
    state,
    waitForCode: () => codePromise,
    close: () => finish(new Error('login aborted')),
  };
}

/** 组装授权 URL（浏览器打开用；scope=这次申请的范围，空格分隔） */
export function buildAuthorizeUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  scope: string[];
}): string {
  const url = new URL(opts.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', opts.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('code_challenge', opts.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', opts.state);
  url.searchParams.set('scope', opts.scope.join(' '));
  url.searchParams.set('resource', opts.resource);
  return url.toString();
}

/** authorization_code grant：code + verifier → access/refresh */
export async function exchangeCode(
  remote: string,
  opts: { clientId: string; redirectUri: string; code: string; verifier: string }
): Promise<TokenResponse> {
  const meta = await discoverAs(remote);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    code: opts.code,
    code_verifier: opts.verifier,
  });
  return postToken(meta.token_endpoint, body);
}

/** 用 refresh token 换新的 access/refresh 对（rotation） */
export async function refreshAccessToken(
  remote: string,
  clientId: string,
  refreshToken: string
): Promise<TokenResponse> {
  const meta = await discoverAs(remote);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
  });
  return postToken(meta.token_endpoint, body);
}

async function postToken(tokenEndpoint: string, body: URLSearchParams): Promise<TokenResponse> {
  const r = await jsonFetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    timeoutMs: 15_000,
  });
  if (!r.ok) {
    let detail = r.text;
    try {
      const j = JSON.parse(r.text) as { error_description?: string; error?: string };
      detail = j.error_description ?? j.error ?? r.text;
    } catch {
      // 保留原文
    }
    throw new Error(`token endpoint failed (HTTP ${r.status}): ${detail}`);
  }
  const data = r.json as Partial<TokenResponse>;
  if (!data.access_token || !data.refresh_token) {
    throw new Error('token endpoint returned an invalid response (missing access_token/refresh_token)');
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_in: data.expires_in ?? 3600,
    scope: data.scope ?? '',
  };
}

/** 撤销 token（RFC 7009，best-effort：失败不抛错） */
export async function revokeToken(
  remote: string,
  clientId: string,
  token: string,
  tokenTypeHint?: 'access_token' | 'refresh_token'
): Promise<void> {
  try {
    const meta = await discoverAs(remote);
    const body = new URLSearchParams({ token, client_id: clientId });
    if (tokenTypeHint) body.set('token_type_hint', tokenTypeHint);
    await jsonFetch(meta.revocation_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
    });
  } catch {
    // best-effort：本地凭证已删，revoke 失败不阻塞 logout
  }
}

function simplePage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font:16px/1.6 system-ui,sans-serif;margin:40px auto;max-width:480px;text-align:center">
<h1>${title}</h1><p>${body}</p></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
