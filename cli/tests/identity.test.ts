import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';
import {
  currentIdentityName,
  deleteIdentity,
  identityFilePath,
  listIdentityNames,
  loadIdentity,
  renameIdentity,
  saveIdentity,
  setCurrentIdentity,
  type Identity,
} from '../src/credentials.js';
import { hasIdentity, resolveIdentity, selectIdentity, NotLoggedInError } from '../src/cli/identity.js';
import { isAccessTokenFresh } from '../src/credentials.js';

/**
 * 身份解析（2026-12-06 身份分账）：PRACTI_TOKEN > --as > 当前身份 > 唯一身份 > 旧的单文件。
 * 解析函数是纯本地操作，直接调（不起子进程）；请求层（AK/裸令牌 401 不重试、oauth 过期续签
 * 回写）起子进程打本地假 hub。测试全程不联网。
 */

const DEFAULT_HUB = 'https://practihub.com';

function oauthIdentity(hub: string, overrides: Partial<Extract<Identity, { kind: 'oauth' }>> = {}): Extract<Identity, { kind: 'oauth' }> {
  return {
    schema: 1,
    kind: 'oauth',
    username: 'liz',
    hub,
    client_id: 'c-1',
    resource: `${hub}/cli`,
    scope: 'practice:read practice:write',
    client_name: 'practi cli',
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_at: Date.now() + 3_600_000,
    ...overrides,
  };
}

function freshDir(): string {
  const dir = tempDataDir();
  init(dir);
  return dir;
}

describe('resolveIdentity（直接调函数）', () => {
  let savedToken: string | undefined;
  let savedHub: string | undefined;

  beforeEach(() => {
    savedToken = process.env.PRACTI_TOKEN;
    savedHub = process.env.PRACTI_HUB_URL;
    delete process.env.PRACTI_TOKEN;
    delete process.env.PRACTI_HUB_URL;
    selectIdentity({ as: undefined });
  });

  afterEach(() => {
    selectIdentity({ as: undefined });
    if (savedToken === undefined) delete process.env.PRACTI_TOKEN;
    else process.env.PRACTI_TOKEN = savedToken;
    if (savedHub === undefined) delete process.env.PRACTI_HUB_URL;
    else process.env.PRACTI_HUB_URL = savedHub;
  });

  it('都没有 → NotLoggedInError；hasIdentity false', () => {
    const dir = freshDir();
    expect(() => resolveIdentity(dir)).toThrow(NotLoggedInError);
    expect(hasIdentity(dir)).toBe(false);
  });

  it('只有旧的单文件 → source legacy，hub 取自 resource；hasIdentity true', () => {
    const dir = freshDir();
    fs.writeFileSync(
      path.join(dir, 'practi.auth.json'),
      JSON.stringify({
        schema: 1,
        client_id: 'legacy-c',
        resource: 'https://else.example.com/cli',
        refresh_token: 'r',
        access_token: 'a',
        expires_at: Date.now() + 3_600_000,
      }),
    );
    const id = resolveIdentity(dir);
    expect(id.source).toBe('legacy');
    expect(id.hub).toBe('https://else.example.com'); // 与默认 hub 不同也不报错——以它自己的 resource 为准
    expect(id.kind).toBe('oauth');
    expect(id.username).toBeNull();
    expect(hasIdentity(dir)).toBe(true);
  });

  it('一个身份文件（无指针）→ only；有指针 → current', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB));
    setCurrentIdentity(dir, null); // saveIdentity 顺手设了当前，清掉才是“无指针”态
    expect(resolveIdentity(dir).source).toBe('only');
    setCurrentIdentity(dir, 'liz');
    const id = resolveIdentity(dir);
    expect(id.source).toBe('current');
    expect(id.username).toBe('liz');
    expect(id.kind).toBe('oauth');
  });

  it('--as 指到存在的 → named；指到不存在的 → 抛错且列出已有的', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));
    setCurrentIdentity(dir, 'liz');

    selectIdentity({ as: 'amy' });
    const id = resolveIdentity(dir);
    expect(id.source).toBe('named');
    expect(id.username).toBe('amy');

    selectIdentity({ as: 'ghost' });
    try {
      resolveIdentity(dir);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as NotLoggedInError).message).toContain('no stored identity for "ghost"');
      expect((e as NotLoggedInError).message).toContain('liz');
      expect((e as NotLoggedInError).message).toContain('amy');
    }
    expect(hasIdentity(dir)).toBe(false); // --as 点了不存在的名字算没有
  });

  it('PRACTI_TOKEN=prak_… → 退役错误（E_NOT_LOGGED_IN、退出 2、hint 含 practi login）；非 prak_ → static 照旧；static 压过 --as', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB));
    setCurrentIdentity(dir, 'liz');
    selectIdentity({ as: 'liz' });

    // AK 退役（2026-12-11）：prak_ 令牌在身份解析处即拦下，确定性退出 2、零请求
    process.env.PRACTI_TOKEN = 'prak_abc';
    try {
      resolveIdentity(dir);
      expect.unreachable('should have thrown');
    } catch (e) {
      const err = e as NotLoggedInError & { code?: string; exitCode?: number; hint?: string };
      expect(err).toBeInstanceOf(NotLoggedInError);
      expect(err.code).toBe('E_NOT_LOGGED_IN');
      expect(err.exitCode).toBe(2);
      expect(err.message).toContain('access keys (prak_…) are retired');
      expect(err.hint).toBe('practi login');
    }

    process.env.PRACTI_TOKEN = 'bare-token';
    const st = resolveIdentity(dir);
    expect(st.source).toBe('env');
    expect(st.kind).toBe('static');
    expect(st.username).toBeNull();
    expect(st.accessToken).toBe('bare-token');
  });

  it('身份文件的 hub 与 PRACTI_HUB_URL 不等 → E_IDENTITY_HUB_MISMATCH（CLI 上退出码 2）', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity('https://else.example.com'));
    process.env.PRACTI_HUB_URL = 'http://127.0.0.1:1';
    try {
      resolveIdentity(dir);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as { code?: string }).code).toBe('E_IDENTITY_HUB_MISMATCH');
    }
  });

  it('账号名 con：文件名是 _con.json，读写得回', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'con' }));
    expect(path.basename(identityFilePath(dir, 'con'))).toBe('_con.json');
    expect(fs.existsSync(path.join(dir, 'accounts', '_con.json'))).toBe(true);
    expect(loadIdentity(dir, 'con')?.username).toBe('con');
    expect(listIdentityNames(dir)).toEqual(['con']);
  });

  it('盘上有好几个身份却没有当前身份 → E_NOT_LOGGED_IN（退出码 2），列出已有的并提示用 --as', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'liz' }));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));
    setCurrentIdentity(dir, null);
    process.env.PRACTI_HUB_URL = DEFAULT_HUB;
    try {
      resolveIdentity(dir);
      expect.unreachable('should have thrown');
    } catch (e) {
      const err = e as { code?: string; message?: string; hint?: string; exitCode?: number };
      expect(err.code).toBe('E_NOT_LOGGED_IN');
      expect(err.exitCode).toBe(2);
      expect(err.message).toContain('no current identity');
      expect(err.message).toContain('amy');
      expect(err.message).toContain('liz');
      expect(err.hint).toBe('practi --as <account> <command>');
    }
  });
});

describe('saveIdentity / deleteIdentity / 指针', () => {
  it('saveIdentity 在指针为空时设当前；已有指针时不抢', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'liz' }));
    expect(currentIdentityName(dir)).toBe('liz'); // 指针为空 → 顺手设为当前
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));
    expect(currentIdentityName(dir)).toBe('liz'); // 已有指针 → 不抢
  });

  it('deleteIdentity：删掉当前身份后剩一个就指那一个，一个不剩就清空指针', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'liz' }));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'bea', client_id: 'c-3' }));
    setCurrentIdentity(dir, 'liz');

    deleteIdentity(dir, 'liz'); // 删的是当前身份，还剩两个 → 不指（指针清空）
    expect(currentIdentityName(dir)).toBeNull();

    setCurrentIdentity(dir, 'amy');
    deleteIdentity(dir, 'amy'); // 剩 bea 一个 → 指过去
    expect(currentIdentityName(dir)).toBe('bea');

    deleteIdentity(dir, 'bea'); // 一个不剩 → 清空
    expect(currentIdentityName(dir)).toBeNull();
    expect(listIdentityNames(dir)).toEqual([]);
  });
});

describe('renameIdentity（账号改名后的本地迁移，直接调函数）', () => {
  it('文件改名、记录里的 username 更新、旧文件不留', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'liz' }));
    expect(renameIdentity(dir, 'liz', 'liz2')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'accounts', 'liz.json'))).toBe(false);
    expect(loadIdentity(dir, 'liz')).toBeNull();
    const moved = loadIdentity(dir, 'liz2');
    expect(moved).toMatchObject({ kind: 'oauth', username: 'liz2', refresh_token: 'refresh-1' });
    expect(listIdentityNames(dir)).toEqual(['liz2']);
  });

  it('指针指向旧名 → 跟到新名；指向别的身份 → 不动', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'liz' }));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));

    setCurrentIdentity(dir, 'amy');
    renameIdentity(dir, 'liz', 'liz2');
    expect(currentIdentityName(dir)).toBe('amy'); // 指针不指旧名 → 不动

    setCurrentIdentity(dir, 'liz2');
    renameIdentity(dir, 'liz2', 'liz3');
    expect(currentIdentityName(dir)).toBe('liz3'); // 指针指旧名 → 跟过去
  });

  it('盘上没有旧名的身份文件 → 返回 false，什么都不动', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy' }));
    expect(renameIdentity(dir, 'ghost', 'ghost2')).toBe(false);
    expect(listIdentityNames(dir)).toEqual(['amy']);
    expect(currentIdentityName(dir)).toBe('amy');
  });
});

/* ── 请求层（子进程打本地假 hub） ── */

interface MockRequest {
  method: string;
  path: string;
  authorization: string | null;
}

describe('请求层：AK / 裸令牌 / oauth 续签', () => {
  let hub!: { server: http.Server; baseUrl: string; requests: MockRequest[]; instances401: boolean; tokenRequests: number };
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    hub = await new Promise((resolve) => {
      const state: typeof hub = {
        server: undefined as unknown as http.Server,
        baseUrl: '',
        requests: [],
        instances401: false,
        tokenRequests: 0,
      };
      const server = http.createServer((req, res) => {
        void (async () => {
          const u = new URL(req.url ?? '/', 'http://mock.local');
          state.requests.push({ method: req.method ?? '', path: u.pathname, authorization: req.headers.authorization ?? null });
          if (u.pathname === '/api/v1/instances') {
            if (state.instances401) {
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid token' }));
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ results: [] }));
            return;
          }
          if (u.pathname === '/api/auth/oauth/token' && req.method === 'POST') {
            state.tokenRequests += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600, scope: 'practice:read' }));
            return;
          }
          if (u.pathname === '/api/auth/me') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ username: 'liz' }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        })().catch(() => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'mock failure' }));
        });
      });
      state.server = server;
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as net.AddressInfo;
        state.baseUrl = `http://127.0.0.1:${port}`;
        resolve(state);
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => hub.server.close(() => resolve()));
  });

  beforeEach(() => {
    savedEnv.TOKEN = process.env.PRACTI_TOKEN;
    delete process.env.PRACTI_TOKEN;
    hub.requests = [];
    hub.instances401 = false;
    hub.tokenRequests = 0;
    useHubUrl(hub.baseUrl);
  });

  afterEach(() => {
    restoreHubUrl();
    if (savedEnv.TOKEN === undefined) delete process.env.PRACTI_TOKEN;
    else process.env.PRACTI_TOKEN = savedEnv.TOKEN;
  });

  function seedAccount(dir: string, identity: Identity): void {
    saveIdentity(dir, identity);
    setCurrentIdentity(dir, null); // 不设指针 → 唯一身份解析
  }

  it('AK 身份文件：选中即退役错误（退出码 2、hint 含 practi login），零请求', async () => {
    const dir = freshDir();
    const ak: Identity = { schema: 1, kind: 'ak', username: 'amy', hub: hub.baseUrl, access_token: 'prak_abc123' };
    seedAccount(dir, ak);

    const r = await pop(dir, ['ls', '--remote']);

    expect(r.code).toBe(2);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NOT_LOGGED_IN');
    expect(body.message).toContain('amy');
    expect(body.message).toContain('retired access key');
    expect(body.hint).toBe('practi login');
    expect(hub.requests).toHaveLength(0);
  });

  it('PRACTI_TOKEN 裸令牌 + hub 401 → 退出码 2 且只发一次请求', async () => {
    const dir = freshDir();
    process.env.PRACTI_TOKEN = 'bare-secret';

    hub.instances401 = true;
    const r = await pop(dir, ['ls', '--remote']);

    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(hub.requests.filter((q) => q.path === '/api/v1/instances')).toHaveLength(1);
  });

  it('oauth 身份 access 过期 → 用 refresh 续签，新的一对回写该账号文件；另一账号文件一字不动', async () => {
    const dir = freshDir();
    const liz = oauthIdentity(hub.baseUrl, { access_token: 'stale', expires_at: Date.now() - 1_000, refresh_token: 'r-old' });
    const amyBytes = JSON.stringify(oauthIdentity(hub.baseUrl, { username: 'amy', client_id: 'c-2', access_token: 'amy-access' }), null, 2);
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts', 'liz.json'), `${JSON.stringify(liz, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'accounts', 'amy.json'), `${amyBytes}\n`);
    setCurrentIdentity(dir, 'liz');

    hub.instances401 = false;
    const r = await pop(dir, ['ls', '--remote']); // authedFetch 路径：过期 → 续签 → 重发

    expect(r.code).toBe(0);
    expect(r.stderr).toContain('no practices on the hub yet');
    expect(hub.tokenRequests).toBe(1);

    // 新的一对回写 liz 的身份文件
    const next = JSON.parse(fs.readFileSync(path.join(dir, 'accounts', 'liz.json'), 'utf8')) as Record<string, unknown>;
    expect(next.access_token).toBe('access-2');
    expect(next.refresh_token).toBe('refresh-2');
    expect(isAccessTokenFresh({ access_token: next.access_token as string, expires_at: next.expires_at as number })).toBe(true);
    expect(next.client_id).toBe('c-1'); // 其余字段不变
    // amy 的文件一字不动
    expect(fs.readFileSync(path.join(dir, 'accounts', 'amy.json'), 'utf8')).toBe(`${amyBytes}\n`);
  });

  it('me：hub 字段=这次连的 hub，identity 带账号与 source，account 是 hub 应答', async () => {
    const dir = freshDir();
    seedAccount(dir, oauthIdentity(hub.baseUrl));

    const r = await pop(dir, ['me']);

    expect(r.code).toBe(0);
    const body = json(r.stdout);
    expect(body.hub).toBe(hub.baseUrl);
    expect(body.identity.username).toBe('liz');
    expect(body.identity.source).toBe('only');
    expect(body.identity.kind).toBe('oauth');
    expect(body.identity.scopes).toEqual(['practice:read', 'practice:write']);
    expect(body.account.username).toBe('liz');
    expect(typeof body.version).toBe('string');
    expect(typeof body.pop_spec).toBe('string');
    expect(body.data_dir).toBe(path.resolve(dir));
  });

  it('me：access 过期 → 先续签再取账号，新的一对回写该账号文件', async () => {
    const dir = freshDir();
    seedAccount(dir, oauthIdentity(hub.baseUrl, { access_token: 'stale', expires_at: Date.now() - 1_000, refresh_token: 'r-old' }));

    const r = await pop(dir, ['me']);

    expect(r.code).toBe(0);
    expect(json(r.stdout).account.username).toBe('liz');
    expect(hub.tokenRequests).toBe(1);
    const next = JSON.parse(fs.readFileSync(path.join(dir, 'accounts', 'liz.json'), 'utf8')) as Record<string, unknown>;
    expect(next.access_token).toBe('access-2');
    expect(next.refresh_token).toBe('refresh-2');
  });

  it('me：PRACTI_TOKEN 是退役的 prak_ 令牌 → 退出 2、零请求，“PRACTI_TOKEN is set”只提示一次', async () => {
    const dir = freshDir();
    process.env.PRACTI_TOKEN = 'prak_abc';

    const r = await pop(dir, ['me']);

    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    // 此前身份解析被走了一遍半，这句提示打两遍
    expect(r.stderr.split('PRACTI_TOKEN is set').length - 1).toBe(1);
    expect(hub.requests).toHaveLength(0);
  });
});
