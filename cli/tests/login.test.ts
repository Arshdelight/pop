import { execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeEach, beforeAll, describe, expect, it } from 'vitest';
import { init, json, pop, restoreHubUrl, tempDataDir, useHubUrl, type PopResult } from './helpers.js';
import { createLoopbackSession } from '../src/oauth.js';

/**
 * practi login（2026-12-06 身份分账版；2026-12-28 起档案按 hub 的 userId 归档）：
 * 默认非危险范围（2026-12-16 起含 org:manage）；申请超出登记范围时重新登记；
 * 登录成功凭据落在 accounts/<userId>.json（schema 2）并成为当前身份（指针 {user_id}），
 * 同一账号按旧布局存的 v1 残档清掉；旧的单文件凭据在登录时迁走（同样落 v2）。
 * 本地 mock hub 打桩 OAuth 端点 + GET /api/auth/me（按 Bearer 令牌认账号，应答带
 * username 与不可变 userId——照真 hub）；浏览器一步由测试扮演：从 --no-open 打到 stderr
 * 的单行 JSON { authorize_url } 里取 redirect_uri 与 state，直打 CLI 自己起的 loopback
 * 回调。登记数按“用例开始时快照 + 增量”断言，不靠等待。
 */

const require = createRequire(import.meta.url);
const TSX_LOADER = pathToFileURL(require.resolve('tsx')).href;
const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_ENTRY = path.join(CLI_ROOT, 'src', 'index.ts');
const SCOPES = 'practice:read practice:write practice:delete';
const DEFAULT_SCOPES = [
  'practice:read', 'practice:write', 'notification:read', 'ticket:read', 'ticket:write', 'profile:write', 'org:manage',
];

/* ── mock hub ── */

/** client-info 的应答姿态：ok=按 knownClients 认；gone=一律 404 Client not found；error=500 */
type InfoMode = 'ok' | 'gone' | 'error';

interface MockHub {
  server: http.Server;
  baseUrl: string;
  /** /register 发出的 client_id，按序 */
  registrations: string[];
  /** 最近一次 /register 请求体（断言 DCR 的 scope 用） */
  lastRegisterBody: Record<string, string> | null;
  /** client_id → 登记的 scope（register 时记下；测试可手动种老登记） */
  clientScopes: Map<string, string[]>;
  /** client-info 认为存在的 id（register 发出的 + 测试手动种的老登记） */
  knownClients: Set<string>;
  /** /api/auth/me：access_token → 账号（username 与不可变 userId，照真 hub 的应答两键） */
  meUsers: Map<string, { username: string; userId: string }>;
  /** 依次发给每次 token 交换的账号名（循环取） */
  accounts: string[];
  accountCursor: number;
  tokenCounter: number;
  infoMode: InfoMode;
  lastTokenRequest: Record<string, string> | null;
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function createMockHub(): Promise<MockHub> {
  return new Promise((resolve) => {
    const hub: MockHub = {
      server: undefined as unknown as http.Server,
      baseUrl: '',
      registrations: [],
      lastRegisterBody: null,
      clientScopes: new Map(),
      knownClients: new Set<string>(),
      meUsers: new Map(),
      accounts: ['tester'],
      accountCursor: 0,
      tokenCounter: 0,
      infoMode: 'ok',
      lastTokenRequest: null,
    };
    const server = http.createServer((req, res) => {
      void (async () => {
        const u = new URL(req.url ?? '/', 'http://mock.local');
        const p = u.pathname;
        if (req.method === 'GET' && p === '/api/auth/oauth/client-info') {
          const id = u.searchParams.get('client_id') ?? '';
          if (hub.infoMode === 'gone') return respond(res, 404, { error: 'Client not found' });
          if (hub.infoMode === 'error') return respond(res, 500, { error: 'boom' });
          if (hub.knownClients.has(id)) {
            return respond(res, 200, { clientId: id, name: 'practi cli', scope: hub.clientScopes.get(id) ?? [] });
          }
          return respond(res, 404, { error: 'Client not found' });
        }
        if (req.method === 'POST' && p === '/api/auth/oauth/register') {
          const body = JSON.parse(await readBody(req)) as Record<string, string>;
          hub.lastRegisterBody = body;
          const id = `client-${hub.registrations.length + 1}`;
          hub.registrations.push(id);
          hub.knownClients.add(id);
          hub.clientScopes.set(id, (body.scope ?? '').split(/\s+/).filter((s) => s !== ''));
          return respond(res, 200, { client_id: id });
        }
        if (req.method === 'POST' && p === '/api/auth/oauth/token') {
          const body = Object.fromEntries(new URLSearchParams(await readBody(req)));
          hub.lastTokenRequest = body;
          const username = hub.accounts[hub.accountCursor % hub.accounts.length]!;
          hub.accountCursor += 1;
          hub.tokenCounter += 1;
          const access = `access-${hub.tokenCounter}`;
          hub.meUsers.set(access, { username, userId: `uid-${username}` });
          return respond(res, 200, {
            access_token: access,
            refresh_token: `refresh-${hub.tokenCounter}`,
            expires_in: 3600,
            scope: (hub.clientScopes.get(body.client_id ?? '') ?? []).join(' '),
          });
        }
        if (req.method === 'GET' && p === '/api/auth/me') {
          const auth = req.headers.authorization ?? '';
          const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
          const who = hub.meUsers.get(token);
          if (who === undefined) return respond(res, 401, { error: 'invalid token' });
          return respond(res, 200, { username: who.username, userId: who.userId });
        }
        if (req.method === 'POST' && p === '/api/auth/oauth/revoke') {
          await readBody(req);
          return respond(res, 200, {});
        }
        return respond(res, 404, { error: 'not found' });
      })().catch(() => respond(res, 500, { error: 'mock failure' }));
    });
    hub.server = server;
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      hub.baseUrl = `http://127.0.0.1:${port}`;
      resolve(hub);
    });
  });
}

/* ── 驱动一次登录：起 CLI 子进程 → 抓授权 URL → 扮浏览器打回调 → 收结果 ── */

interface LoginRun {
  child: ChildProcess;
  done: Promise<PopResult>;
  /** --no-open 模式打印的授权 URL */
  url: Promise<string>;
}

function spawnLogin(home: string, args: string[] = []): LoginRun {
  let settleDone: (r: PopResult) => void = () => {};
  const done = new Promise<PopResult>((resolve) => {
    settleDone = resolve;
  });
  const child = execFile(
    process.execPath,
    ['--import', TSX_LOADER, CLI_ENTRY, 'login', '--no-open', ...args, '--data-dir', home],
    {
      cwd: CLI_ROOT,
      env: { ...process.env, PRACTI_HOME: home, PRACTI_NO_VERSION_CHECK: '1' },
      windowsHide: true,
      timeout: 60_000,
      killSignal: 'SIGKILL',
    },
    (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
      settleDone({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    },
  );
  child.stdin?.on('error', () => {}); // EPIPE when the child never reads — fine
  child.stdin?.end('');

  let out = '';
  let errOut = '';
  child.stdout?.on('data', (d: Buffer) => {
    out += d.toString();
  });
  const url = new Promise<string>((resolve, reject) => {
    // --no-open 的授权网址走 stderr 的一行 JSON（2026-12-07 起 stdout 只留结果对象）；
    // stderr 也收着：子进程在打印授权地址之前出错退出时，原因只在 stderr 里
    child.stderr?.on('data', (d: Buffer) => {
      errOut += d.toString();
      const m = errOut.match(/"authorize_url":\s*"([^"]+)"/);
      if (m) resolve(m[1]);
    });
    child.on('exit', () =>
      reject(new Error(`login exited before printing the authorize URL\n--- stdout ---\n${out}\n--- stderr ---\n${errOut}`))
    );
  });
  return { child, done, url };
}

/** 扮浏览器：按授权 URL 里的 redirect_uri + state 打 CLI 的 loopback 回调 */
async function browserCallback(authorizeUrl: string): Promise<void> {
  const u = new URL(authorizeUrl);
  const redirect = u.searchParams.get('redirect_uri');
  const state = u.searchParams.get('state');
  if (redirect === null || state === null) throw new Error(`authorize URL lacks redirect_uri/state: ${authorizeUrl}`);
  const res = await fetch(`${redirect}?code=${encodeURIComponent('auth-code-e2e')}&state=${encodeURIComponent(state)}`);
  if (res.status !== 200) throw new Error(`loopback callback expected 200, got ${res.status}`);
}

async function driveLogin(home: string, args: string[] = []): Promise<PopResult & { authorizeUrl: string }> {
  const run = spawnLogin(home, args);
  const authorizeUrl = await run.url;
  await browserCallback(authorizeUrl);
  const result = await run.done;
  return { ...result, authorizeUrl };
}

/* ── 断言用的小读盘/读出工具 ── */

function registryOf(home: string): { schema: number; clients: Record<string, { client_id: string; registered_at: string }> } {
  return JSON.parse(fs.readFileSync(path.join(home, 'practi.client.json'), 'utf8'));
}

/** mock hub 的不可变 userId（按账号名确定性生成——同一账号多次登录落同一个文件） */
function userIdOf(username: string): string {
  return `uid-${username}`;
}

function identityPathOf(home: string, username: string): string {
  return path.join(home, 'accounts', `${userIdOf(username)}.json`);
}

function identityOf(home: string, username: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(identityPathOf(home, username), 'utf8'));
}

/** current.json 指针里的键（v2＝user_id；v1＝username） */
function currentOf(home: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(home, 'accounts', 'current.json'), 'utf8')) as {
      user_id?: string;
      username?: string;
    };
    return rec.user_id ?? rec.username ?? null;
  } catch {
    return null;
  }
}

/** accounts/ 下存了哪些账号名（读文件里的 username，不看文件名） */
function accountsOf(home: string): string[] {
  const dir = path.join(home, 'accounts');
  if (!fs.existsSync(dir)) return [];
  const names: string[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f === 'current.json') continue;
    const username = (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { username?: string }).username;
    if (username) names.push(username);
  }
  return names.sort();
}

/** 空配置家：init + 把 CLI 指向本地假 hub（PRACTI_HUB_URL），不写任何凭据/登记 */
function freshHome(baseUrl: string): string {
  const dir = tempDataDir();
  init(dir);
  useHubUrl(baseUrl);
  return dir;
}

/* ── 套件 ── */

let hub!: MockHub;

beforeAll(async () => {
  hub = await createMockHub();
});

beforeEach(() => {
  hub.infoMode = 'ok';
  hub.lastTokenRequest = null;
  hub.lastRegisterBody = null;
  hub.meUsers = new Map();
  hub.accounts = ['tester'];
  hub.accountCursor = 0;
  hub.tokenCounter = 0;
});

afterAll(async () => {
  restoreHubUrl();
  await new Promise<void>((resolve) => hub.server.close(() => resolve()));
});

describe('practi login（身份分账版）', () => {
  it('首次登录：登记恰好一次并记账；凭据落 accounts/<账号名>.json 且成为当前身份', async () => {
    const home = freshHome(hub.baseUrl);
    expect(fs.existsSync(path.join(home, 'practi.client.json'))).toBe(false);
    const before = hub.registrations.length;

    const rs = await driveLogin(home);

    expect(rs.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 1);
    const clientId = hub.registrations[before];
    const reg = registryOf(home);
    expect(reg.schema).toBe(1);
    expect(reg.clients[hub.baseUrl].client_id).toBe(clientId);
    expect(typeof reg.clients[hub.baseUrl].registered_at).toBe('string');
    const identity = identityOf(home, 'tester');
    expect(identity.client_id).toBe(clientId);
    expect(identity.kind).toBe('oauth');
    expect(identity.schema).toBe(2);
    expect(identity.user_id).toBe(userIdOf('tester'));
    expect(identity.username).toBe('tester');
    expect(identity.hub).toBe(hub.baseUrl);
    expect(identity.resource).toBe(`${hub.baseUrl}/cli`);
    expect(identity.access_token).toBe('access-1');
    expect(currentOf(home)).toBe(userIdOf('tester')); // 指针 {user_id}
    // stdout：只有登录结果一个 JSON（--no-open 的授权网址在 stderr）
    const result = json(rs.stdout);
    expect(result).toMatchObject({ username: 'tester', hub: hub.baseUrl });
    expect(result.identity_file).toBe(identityPathOf(home, 'tester'));
    expect(Array.isArray(result.scopes)).toBe(true);
    // 授权网址在 stderr 的一行 JSON 里
    const urlLine = rs.stderr.split('\n').find((l) => l.includes('"authorize_url"'));
    expect(urlLine).toBeDefined();
  });

  it('login 落盘即 v2 并清同账号的 v1 残档：旧布局档删掉、指针指 {user_id}、stdout identity_file 是新路径', async () => {
    const home = freshHome(hub.baseUrl);
    // 预置旧布局残档：同账号（tester）按名字归档的 v1 旧档 + 指针 {username}
    fs.mkdirSync(path.join(home, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'accounts', 'tester.json'),
      `${JSON.stringify(
        {
          schema: 1,
          kind: 'oauth',
          username: 'tester',
          hub: hub.baseUrl,
          client_id: 'old-client',
          resource: `${hub.baseUrl}/cli`,
          scope: 'practice:read',
          access_token: 'stale-access',
          refresh_token: 'stale-refresh',
          expires_at: Date.now() + 3_600_000,
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(home, 'accounts', 'current.json'), `${JSON.stringify({ username: 'tester' }, null, 2)}\n`);

    const rs = await driveLogin(home);

    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    // 新档：accounts/<userId>.json，schema 2；旧布局档删掉
    expect(fs.existsSync(path.join(home, 'accounts', 'tester.json'))).toBe(false);
    const identity = identityOf(home, 'tester');
    expect(identity).toMatchObject({
      schema: 2,
      kind: 'oauth',
      user_id: userIdOf('tester'),
      username: 'tester',
      access_token: 'access-1',
    });
    // 指针换成 {user_id}
    expect(currentOf(home)).toBe(userIdOf('tester'));
    // stdout identity_file 是新路径
    expect(json(rs.stdout).identity_file).toBe(identityPathOf(home, 'tester'));
  });

  it('登出后再登录与 --reauth：不再登记，授权与换令牌都带已存的 client_id', async () => {
    const home = freshHome(hub.baseUrl);
    const before = hub.registrations.length;
    const first = await driveLogin(home);
    expect(first.code).toBe(0);
    const clientId = hub.registrations[before];

    const out = await pop(home, ['logout']);
    expect(out.code).toBe(0);
    expect(json(out.stdout)).toEqual({ logged_out: 'tester' });
    expect(hub.registrations).toHaveLength(before + 1); // 登出删身份文件，不动登记
    expect(fs.existsSync(identityPathOf(home, 'tester'))).toBe(false);

    const second = await driveLogin(home);
    expect(second.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 1);
    expect(new URL(second.authorizeUrl).searchParams.get('client_id')).toBe(clientId);
    expect(hub.lastTokenRequest?.client_id).toBe(clientId);
    expect(identityOf(home, 'tester').client_id).toBe(clientId);

    const third = await driveLogin(home, ['--reauth']);
    expect(third.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 1);
    expect(new URL(third.authorizeUrl).searchParams.get('client_id')).toBe(clientId);
    expect(hub.lastTokenRequest?.client_id).toBe(clientId);
    expect(identityOf(home, 'tester').client_id).toBe(clientId);
  });

  it('登记后放弃（回调未到被杀）：登记已落盘，下次登录复用，登记数仍为 1', async () => {
    const home = freshHome(hub.baseUrl);
    const before = hub.registrations.length;

    const run = spawnLogin(home);
    const authorizeUrl = await run.url;
    expect(new URL(authorizeUrl).searchParams.get('client_id')).toBe(hub.registrations[before]);
    run.child.kill('SIGKILL'); // 模拟用户中途放弃：等回调这一步提前收场
    const killed = await run.done;
    expect(killed.code).not.toBe(0);

    expect(hub.registrations).toHaveLength(before + 1); // 打开浏览器之前登记已发生并落盘
    expect(registryOf(home).clients[hub.baseUrl].client_id).toBe(hub.registrations[before]);

    const rs = await driveLogin(home); // 下一次登录复用，不再登记
    expect(rs.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 1);
    expect(new URL(rs.authorizeUrl).searchParams.get('client_id')).toBe(hub.registrations[before]);
    expect(identityOf(home, 'tester').client_id).toBe(hub.registrations[before]);
  });

  it('服务端已没有这条登记（client-info 404 Client not found）：丢弃旧登记、重新登记、流程照常成功', async () => {
    const home = freshHome(hub.baseUrl);
    const before = hub.registrations.length;
    const first = await driveLogin(home);
    expect(first.code).toBe(0);
    const staleId = hub.registrations[before];

    hub.infoMode = 'gone';
    const rs = await driveLogin(home, ['--reauth']);

    expect(rs.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 2); // 旧登记被丢，重新登记一条
    const freshId = hub.registrations[before + 1];
    expect(freshId).not.toBe(staleId);
    expect(registryOf(home).clients[hub.baseUrl].client_id).toBe(freshId);
    expect(identityOf(home, 'tester').client_id).toBe(freshId);
  });

  it('默认登录：DCR 请求体的 scope 与授权网址的 scope 都是六项非危险范围', async () => {
    const home = freshHome(hub.baseUrl);
    const rs = await driveLogin(home);
    expect(rs.code).toBe(0);
    expect(hub.lastRegisterBody?.scope?.split(/\s+/).sort()).toEqual([...DEFAULT_SCOPES].sort());
    const urlScope = (new URL(rs.authorizeUrl).searchParams.get('scope') ?? '').split(/\s+/).filter((s) => s !== '');
    expect(urlScope.sort()).toEqual([...DEFAULT_SCOPES].sort());
    // 实际拿到的范围 = mock hub 按登记给的（默认非危险范围）
    expect(json(rs.stdout).scopes.sort()).toEqual([...DEFAULT_SCOPES].sort());
  });

  it('--scopes 指定范围：DCR 与授权网址都用它；不认识的名字 → 退出 64', async () => {
    const home = freshHome(hub.baseUrl);
    const rs = await driveLogin(home, ['--scopes', 'practice:read practice:delete']);
    expect(rs.code).toBe(0);
    expect(hub.lastRegisterBody?.scope?.split(/\s+/).sort()).toEqual(['practice:read', 'practice:delete'].sort());
    const urlScope = (new URL(rs.authorizeUrl).searchParams.get('scope') ?? '').split(/\s+/).filter((s) => s !== '');
    expect(urlScope.sort()).toEqual(['practice:read', 'practice:delete'].sort());

    // 不认识的名字：进流程之前就报用法错（等不到授权 URL，直接跑）
    const bad = await pop(home, ['login', '--no-open', '--scopes', 'practice:read not:a:scope']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
    expect(json(bad.stdout).error.message).toContain('not:a:scope');
    // 断在授权之前：stdout 里没有半个对象——恰好只有这一个错误对象，两路都没有授权网址
    expect(bad.stdout).not.toContain('authorize_url');
    expect(bad.stderr).not.toContain('authorize_url');
  });

  it('登记范围不够：申请超出登记范围时重新登记并覆盖登记文件；够用则复用', async () => {
    const home = freshHome(hub.baseUrl);
    const before = hub.registrations.length;
    const first = await driveLogin(home); // 默认范围登记
    expect(first.code).toBe(0);
    const cid1 = hub.registrations[before];

    const second = await driveLogin(home, ['--scopes', 'practice:write practice:delete']);
    expect(second.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 2); // practice:delete 超出六项登记 → 重新登记
    const cid2 = hub.registrations[before + 1];
    expect(cid2).not.toBe(cid1);
    expect(registryOf(home).clients[hub.baseUrl].client_id).toBe(cid2);
    expect(new URL(second.authorizeUrl).searchParams.get('client_id')).toBe(cid2);
    expect(hub.lastTokenRequest?.client_id).toBe(cid2);

    const third = await driveLogin(home, ['--scopes', 'practice:delete']); // 都在登记范围里 → 复用
    expect(third.code).toBe(0);
    expect(hub.registrations).toHaveLength(before + 2);
    expect(new URL(third.authorizeUrl).searchParams.get('client_id')).toBe(cid2);
    expect(hub.lastTokenRequest?.client_id).toBe(cid2);
  });

  it('登录第二个账号：两份身份都在，当前身份是后登录的；--as 用第一个的令牌（hub 按令牌认账号）', async () => {
    const home = freshHome(hub.baseUrl);
    hub.accounts = ['liz', 'amy'];
    hub.accountCursor = 0;

    const first = await driveLogin(home); // liz
    expect(first.code).toBe(0);
    const second = await driveLogin(home); // amy
    expect(second.code).toBe(0);

    expect(accountsOf(home)).toEqual(['amy', 'liz']);
    expect(currentOf(home)).toBe(userIdOf('amy')); // 后登录的成为当前身份

    const asLiz = await pop(home, ['me', '--as', 'liz']);
    expect(asLiz.code).toBe(0);
    const lizBody = json(asLiz.stdout);
    expect(lizBody.identity.source).toBe('named');
    expect(lizBody.identity.username).toBe('liz');
    expect(lizBody.account.username).toBe('liz'); // hub 按 Bearer 令牌认出的是 liz

    // 文档里的写法是 `practi --as <账号> <命令>`：--as 写在命令前面也认，`--as=<账号>` 同理
    const asLizFront = await pop(home, ['--as', 'liz', 'me']);
    expect(asLizFront.code).toBe(0);
    expect(json(asLizFront.stdout).identity).toMatchObject({ source: 'named', username: 'liz' });
    const asLizInline = await pop(home, ['--as=liz', 'me']);
    expect(asLizInline.code).toBe(0);
    expect(json(asLizInline.stdout).account.username).toBe('liz');
    // --as 后面没给账号名 → 用法错
    const asNobody = await pop(home, ['--as']);
    expect(asNobody.code).toBe(64);
    expect(json(asNobody.stdout).error.code).toBe('E_USAGE');

    const asCurrent = await pop(home, ['me']);
    expect(asCurrent.code).toBe(0);
    expect(json(asCurrent.stdout).identity.username).toBe('amy');
    expect(json(asCurrent.stdout).account.username).toBe('amy');
  });

  it('旧凭据迁移：access 新鲜 → 迁成它自己账号名下的身份文件；过期 → 直接丢；旧文件必删', async () => {
    const home = freshHome(hub.baseUrl);
    const before = hub.registrations.length;
    hub.knownClients.add('legacy-client-2007');
    hub.clientScopes.set('legacy-client-2007', SCOPES.split(/\s+/));
    hub.meUsers.set('legacy-access', { username: 'olduser', userId: userIdOf('olduser') });
    fs.writeFileSync(
      path.join(home, 'practi.auth.json'),
      JSON.stringify({
        schema: 1,
        client_id: 'legacy-client-2007',
        resource: `${hub.baseUrl}/cli`,
        scope: SCOPES,
        client_name: 'practi cli',
        access_token: 'legacy-access',
        refresh_token: 'legacy-refresh',
        expires_at: Date.now() + 3_600_000,
      }),
    );

    const rs = await driveLogin(home); // 登录 tester
    expect(rs.code).toBe(0);
    expect(fs.existsSync(path.join(home, 'practi.auth.json'))).toBe(false); // 旧文件没了
    expect(identityOf(home, 'olduser').client_id).toBe('legacy-client-2007'); // 迁成自己的身份（v2）
    expect(identityOf(home, 'olduser').schema).toBe(2);
    expect(identityOf(home, 'olduser').user_id).toBe(userIdOf('olduser'));
    expect(identityOf(home, 'olduser').hub).toBe(hub.baseUrl);
    expect(identityOf(home, 'olduser').refresh_token).toBe('legacy-refresh');
    expect(identityOf(home, 'tester')).toBeTruthy();
    expect(currentOf(home)).toBe(userIdOf('tester')); // 旧迁移不抢当前身份
    expect(hub.registrations).toHaveLength(before + 1); // 登记照常一条（新登录自己的）

    // 过期的旧文件：登录后旧文件没了、没有多出身份
    const home2 = freshHome(hub.baseUrl);
    fs.writeFileSync(
      path.join(home2, 'practi.auth.json'),
      JSON.stringify({
        schema: 1,
        client_id: 'legacy-client-2007',
        resource: `${hub.baseUrl}/cli`,
        scope: SCOPES,
        access_token: 'stale-access',
        refresh_token: 'stale-refresh',
        expires_at: Date.now() - 1_000,
      }),
    );
    const rs2 = await driveLogin(home2);
    expect(rs2.code).toBe(0);
    expect(fs.existsSync(path.join(home2, 'practi.auth.json'))).toBe(false);
    expect(accountsOf(home2)).toEqual(['tester']);
    expect(currentOf(home2)).toBe(userIdOf('tester'));
  });

  it('自动生成的账号名（u- 加 10 位随机）：stderr 提示改名命令与首次免费；普通名字不出这一行', async () => {
    const home = freshHome(hub.baseUrl);
    hub.accounts = ['u-0123456789'];
    hub.accountCursor = 0;
    const rs = await driveLogin(home);
    expect(rs.code).toBe(0);
    expect(json(rs.stdout).username).toBe('u-0123456789');
    expect(rs.stderr).toMatch(/generated automatically/);
    expect(rs.stderr).toMatch(/practi account rename/);
    expect(rs.stderr).toMatch(/first rename is free/);

    const home2 = freshHome(hub.baseUrl);
    hub.accounts = ['tester'];
    hub.accountCursor = 0;
    const plain = await driveLogin(home2);
    expect(plain.code).toBe(0);
    expect(plain.stderr).not.toMatch(/practi account rename/);
  });

  it('--no-open：stdout 只有登录结果一个 JSON；授权网址走 stderr 的一行 JSON', async () => {
    const home = freshHome(hub.baseUrl);
    const rs = await driveLogin(home);
    // stdout 恰好一个 JSON 值（混进任何别的都会抛），字段就是结果对象的四键
    const result = json(rs.stdout);
    expect(Object.keys(result)).toEqual(['username', 'hub', 'scopes', 'identity_file']);
    expect(result.username).toBe('tester');
    // 授权网址：stderr 上单行 JSON（逐行可读），stdout 不再有它
    const line = rs.stderr.split('\n').find((l) => l.includes('"authorize_url"'));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!.trim()) as { authorize_url?: unknown };
    expect(Object.keys(parsed)).toEqual(['authorize_url']);
    expect(typeof parsed.authorize_url).toBe('string');
    expect(rs.stdout).not.toContain('authorize_url');
  });

  it('logout --as <账号>：只删那一个身份文件，另一个账号照常能用', async () => {
    const home = freshHome(hub.baseUrl);
    hub.accounts = ['liz', 'amy'];
    hub.accountCursor = 0;
    await driveLogin(home); // liz
    await driveLogin(home); // amy（当前）

    const out = await pop(home, ['logout', '--as', 'liz']);
    expect(out.code).toBe(0);
    expect(json(out.stdout)).toEqual({ logged_out: 'liz' });
    expect(fs.existsSync(identityPathOf(home, 'liz'))).toBe(false);
    expect(fs.existsSync(identityPathOf(home, 'amy'))).toBe(true);

    const me = await pop(home, ['me']);
    expect(me.code).toBe(0);
    expect(json(me.stdout).identity.username).toBe('amy');
    expect(json(me.stdout).account.username).toBe('amy');
  });
});

describe('login 失败路径的 code 与 hint（卡点 3：不再是 E_INTERNAL 裸堆栈）', () => {
  it('人在授权页点了拒绝：E_LOGIN_DENIED（退出 1）带「重跑 practi login」的 hint，stderr 无堆栈', async () => {
    const home = freshHome(hub.baseUrl);
    const run = spawnLogin(home);
    const authorizeUrl = await run.url;
    const u = new URL(authorizeUrl);
    const redirect = u.searchParams.get('redirect_uri');
    const state = u.searchParams.get('state');
    expect(redirect).not.toBeNull();
    expect(state).not.toBeNull();
    const res = await fetch(`${redirect}?error=access_denied&state=${state}`);
    expect(res.status).toBe(400); // 回调页对 error 的应答
    const rs = await run.done;
    expect(rs.code).toBe(1);
    const err = json(rs.stdout).error;
    expect(err.code).toBe('E_LOGIN_DENIED');
    expect(err.message).toContain('authorization denied: access_denied');
    expect(err.hint).toBe('run `practi login` again');
    expect(rs.stderr).not.toContain('E_INTERNAL');
    expect(rs.stderr).not.toMatch(/^\s+at /m); // 不给人看堆栈
  });

  it('超时：E_LOGIN_TIMEOUT 带「重跑 practi login」的 hint（CliError，测试把等待上限调到 5ms）', async () => {
    const session = createLoopbackSession(5);
    const err = await session.waitForCode().catch((e: unknown) => e as { code?: string; hint?: string });
    expect(err.code).toBe('E_LOGIN_TIMEOUT');
    expect(err.hint).toBe('run `practi login` again');
    session.close();
  });
});
