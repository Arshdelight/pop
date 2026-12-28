import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';
import {
  currentIdentityKey,
  currentIdentityRec,
  deleteIdentity,
  identityFilePath,
  identityKeyOf,
  listIdentityNames,
  loadIdentity,
  loadIdentityByName,
  migrateIdentityToUserId,
  migrateSignatureKey,
  renameIdentity,
  saveIdentity,
  setCurrentIdentity,
  updateIdentityUsername,
  type Identity,
} from '../src/credentials.js';
import { hasIdentity, resolveIdentity, selectIdentity, NotLoggedInError } from '../src/cli/identity.js';
import { isAccessTokenFresh } from '../src/credentials.js';

/**
 * 身份解析（2026-12-06 身份分账；2026-12-28 起档案按 hub 的 userId 归档）：PRACTI_TOKEN >
 * --as > 当前身份 > 唯一身份 > 旧的单文件。解析函数是纯本地操作，直接调（不起子进程）；
 * 请求层（AK/裸令牌 401 不重试、oauth 过期续签回写）起子进程打本地假 hub。测试全程不联网。
 */

const DEFAULT_HUB = 'https://practihub.com';
/** 假 userId（uuid 形）——v2 档案的文件名与署名键 */
const USER_ID = '0aa2b38e-1f55-4c32-9bb6-cc40120fd0ac';

type OAuthRec = Extract<Identity, { kind: 'oauth' }>;

function oauthIdentity(hub: string, overrides: Partial<OAuthRec> = {}): OAuthRec {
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

function oauthIdentityV2(hub: string, overrides: Partial<Extract<Identity, { schema: 2 }>> = {}): Extract<Identity, { schema: 2 }> {
  return {
    schema: 2,
    kind: 'oauth',
    user_id: USER_ID,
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

function signatureFile(dir: string): { schema: number; signatures: Record<string, string> } {
  return JSON.parse(fs.readFileSync(path.join(dir, 'accounts', 'signature.json'), 'utf8'));
}

function currentPointer(dir: string): { user_id?: string; username?: string } {
  return JSON.parse(fs.readFileSync(path.join(dir, 'accounts', 'current.json'), 'utf8'));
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

  it('v2 档案（accounts/<userId>.json + 指针 {user_id}）：无指针 → only；有指针 → current', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    expect(fs.existsSync(path.join(dir, 'accounts', `${USER_ID}.json`))).toBe(true);
    setCurrentIdentity(dir, null); // saveIdentity 顺手设了当前，清掉才是“无指针”态
    expect(resolveIdentity(dir).source).toBe('only');
    setCurrentIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    expect(currentPointer(dir)).toEqual({ user_id: USER_ID }); // v2 指针写 {user_id}
    const id = resolveIdentity(dir);
    expect(id.source).toBe('current');
    expect(id.username).toBe('liz');
    expect(id.kind).toBe('oauth');
  });

  it('v1 旧档（<名>.json + 指针 {username}）：--as / 当前 / 唯一三条解析路径照常可用（兼容层）', () => {
    const dir = freshDir();
    // 手写旧布局：v1 档不经 saveIdentity，原样落盘
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'liz.json'),
      `${JSON.stringify(oauthIdentity(DEFAULT_HUB), null, 2)}\n`,
    );
    // 唯一身份（无指针）
    expect(resolveIdentity(dir).source).toBe('only');
    // 当前身份（指针 {username}）
    fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: 'liz' }, null, 2)}\n`);
    const current = resolveIdentity(dir);
    expect(current.source).toBe('current');
    expect(current.username).toBe('liz');
    // --as（按记录的 username 匹配，不按文件名）
    selectIdentity({ as: 'LIZ' });
    expect(resolveIdentity(dir).source).toBe('named');
  });

  it('--as 指到存在的 → named；指到不存在的 → 抛错且列出已有的，带改名刷新提示句', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' }));
    setCurrentIdentity(dir, oauthIdentityV2(DEFAULT_HUB));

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
      // 2026-12-28 起：名字可能是 hub 侧改过的——报错里指路 `practi me` 刷新
      expect((e as NotLoggedInError).message).toContain('renamed on the hub recently? run `practi me` once to refresh stored names');
    }
    expect(hasIdentity(dir)).toBe(false); // --as 点了不存在的名字算没有
  });

  it('PRACTI_TOKEN=prak_… → 退役错误（E_NOT_LOGGED_IN、退出 2、hint 含 practi login）；非 prak_ → static 照旧；static 压过 --as', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    setCurrentIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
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
    saveIdentity(dir, oauthIdentityV2('https://else.example.com'));
    process.env.PRACTI_HUB_URL = 'http://127.0.0.1:1';
    try {
      resolveIdentity(dir);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as { code?: string }).code).toBe('E_IDENTITY_HUB_MISMATCH');
    }
  });

  it('v1 账号名 con：文件名是 _con.json，读写得回（名字键的 Windows 保留名处理照旧）', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'con' }));
    expect(path.basename(identityFilePath(dir, 'con'))).toBe('_con.json');
    expect(fs.existsSync(path.join(dir, 'accounts', '_con.json'))).toBe(true);
    expect(loadIdentity(dir, 'con')?.username).toBe('con');
    expect(listIdentityNames(dir)).toEqual(['con']);
  });

  it('盘上有好几个身份却没有当前身份 → E_NOT_LOGGED_IN（退出码 2），列出已有的并提示用 --as', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' }));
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
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    expect(currentIdentityKey(dir)).toBe(USER_ID); // 指针为空 → 顺手设为当前
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' }));
    expect(currentIdentityKey(dir)).toBe(USER_ID); // 已有指针 → 不抢
  });

  it('deleteIdentity：删掉当前身份后剩一个就指那一个，一个不剩就清空指针', () => {
    const dir = freshDir();
    const liz = oauthIdentityV2(DEFAULT_HUB);
    const amy = oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' });
    const bea = oauthIdentityV2(DEFAULT_HUB, { user_id: 'ccc2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'bea', client_id: 'c-3' });
    saveIdentity(dir, liz);
    saveIdentity(dir, amy);
    saveIdentity(dir, bea);
    setCurrentIdentity(dir, liz);

    deleteIdentity(dir, liz); // 删的是当前身份，还剩两个 → 不指（指针清空）
    expect(currentIdentityRec(dir)).toBeNull();

    setCurrentIdentity(dir, amy);
    deleteIdentity(dir, amy); // 剩 bea 一个 → 指过去
    expect(currentIdentityKey(dir)).toBe('ccc2b38e-1f55-4c32-9bb6-cc40120fd0ac');

    deleteIdentity(dir, bea); // 一个不剩 → 清空
    expect(currentIdentityRec(dir)).toBeNull();
    expect(listIdentityNames(dir)).toEqual([]);
  });

  it('v1 指针与 v2 指针并存：deleteIdentity 按记录自己的键比对，不误动指向别的布局的指针', () => {
    const dir = freshDir();
    const lizV1 = oauthIdentity(DEFAULT_HUB);
    const amyV2 = oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' });
    saveIdentity(dir, lizV1);
    saveIdentity(dir, amyV2);
    setCurrentIdentity(dir, amyV2);
    expect(currentPointer(dir)).toEqual({ user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac' });

    deleteIdentity(dir, lizV1); // 删的不是当前身份 → 指针不动
    expect(currentIdentityKey(dir)).toBe('bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac');
    expect(listIdentityNames(dir)).toEqual(['amy']);
  });
});

describe('updateIdentityUsername（v2 改名：本地零事件）', () => {
  it('username 原地更新：文件名（userId）、指针、署名表全不动', () => {
    const dir = freshDir();
    const rec = oauthIdentityV2(DEFAULT_HUB);
    saveIdentity(dir, rec);
    setCurrentIdentity(dir, rec);
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { [USER_ID]: 'bot' } }, null, 2)}\n`,
    );
    const updated = updateIdentityUsername(dir, rec, 'Liz-2');
    expect(updated.username).toBe('liz-2'); // 归一（小写）
    expect(fs.existsSync(path.join(dir, 'accounts', `${USER_ID}.json`))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'accounts', 'liz-2.json'))).toBe(false); // 文件没挪
    expect(loadIdentity(dir, USER_ID)?.username).toBe('liz-2');
    expect(currentIdentityKey(dir)).toBe(USER_ID); // 指针没动
    expect(signatureFile(dir).signatures[USER_ID]).toBe('bot'); // 署名表没动
    expect(identityKeyOf(updated)).toBe(USER_ID);
  });

  it('v1 档案（无 user_id）不支持 → 抛错', () => {
    const dir = freshDir();
    expect(() => updateIdentityUsername(dir, oauthIdentity(DEFAULT_HUB), 'liz2')).toThrow(/v2/);
  });
});

describe('renameIdentity（v1 档案改名迁移，直接调函数）', () => {
  it('文件改名、记录里的 username 更新、旧文件不留、署名键跟着迁', () => {
    const dir = freshDir();
    const rec = oauthIdentity(DEFAULT_HUB);
    saveIdentity(dir, rec);
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { liz: 'bot' } }, null, 2)}\n`,
    );
    expect(renameIdentity(dir, 'liz', 'liz2')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'accounts', 'liz.json'))).toBe(false);
    expect(loadIdentity(dir, 'liz')).toBeNull();
    const moved = loadIdentity(dir, 'liz2');
    expect(moved).toMatchObject({ kind: 'oauth', username: 'liz2', refresh_token: 'refresh-1' });
    expect(listIdentityNames(dir)).toEqual(['liz2']);
    // 2026-12-28 补的潜伏 bug：署名键不迁的话，CLI 改名后当前署名静默回落主名
    expect(signatureFile(dir).signatures).toEqual({ liz2: 'bot' });
  });

  it('指针指向旧名 → 跟到新名；指向别的身份 → 不动', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB));
    saveIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));

    setCurrentIdentity(dir, oauthIdentity(DEFAULT_HUB, { username: 'amy', client_id: 'c-2' }));
    renameIdentity(dir, 'liz', 'liz2');
    expect(currentIdentityKey(dir)).toBe('amy'); // 指针不指旧名 → 不动

    setCurrentIdentity(dir, loadIdentity(dir, 'liz2'));
    renameIdentity(dir, 'liz2', 'liz3');
    expect(currentIdentityKey(dir)).toBe('liz3'); // 指针指旧名 → 跟过去
  });

  it('盘上没有旧名的身份文件 → 返回 false，什么都不动；v2 档案也不按名字迁', () => {
    const dir = freshDir();
    saveIdentity(dir, oauthIdentityV2(DEFAULT_HUB));
    expect(renameIdentity(dir, 'ghost', 'ghost2')).toBe(false);
    expect(renameIdentity(dir, 'liz', 'liz2')).toBe(false); // v2 档案无名字文件可迁
    expect(listIdentityNames(dir)).toEqual(['liz']);
    expect(currentIdentityKey(dir)).toBe(USER_ID);
  });
});

describe('migrateIdentityToUserId / migrateSignatureKey（v1→v2 惰性迁移）', () => {
  it('v1 档迁 v2：写到 <userId>.json、旧名档删除、指针换 {user_id}、署名键迁到 userId', () => {
    const dir = freshDir();
    const rec = oauthIdentity(DEFAULT_HUB);
    saveIdentity(dir, rec);
    setCurrentIdentity(dir, rec); // 指针 {username: 'liz'}
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { liz: 'bot' } }, null, 2)}\n`,
    );

    const migrated = migrateIdentityToUserId(dir, rec, USER_ID, 'liz2');

    expect(migrated).toMatchObject({ schema: 2, kind: 'oauth', user_id: USER_ID, username: 'liz2' });
    expect(fs.existsSync(path.join(dir, 'accounts', 'liz.json'))).toBe(false); // 旧档删了
    expect(loadIdentity(dir, USER_ID)).toMatchObject({ schema: 2, username: 'liz2', refresh_token: 'refresh-1' });
    expect(currentPointer(dir)).toEqual({ user_id: USER_ID }); // 指针跟到新键
    expect(signatureFile(dir).signatures).toEqual({ [USER_ID]: 'bot' }); // 署名键跟着迁
  });

  it('指针不指旧档时不抢；署名键的目标已有记录时目标优先、丢弃源', () => {
    const dir = freshDir();
    const liz = oauthIdentity(DEFAULT_HUB);
    saveIdentity(dir, liz);
    const amy = oauthIdentityV2(DEFAULT_HUB, { user_id: 'bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac', username: 'amy', client_id: 'c-2' });
    saveIdentity(dir, amy);
    setCurrentIdentity(dir, amy); // 指针指 amy，不指 liz

    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { liz: 'old-alias', [USER_ID]: 'new-alias' } }, null, 2)}\n`,
    );

    migrateIdentityToUserId(dir, liz, USER_ID, 'liz2');
    expect(currentIdentityKey(dir)).toBe('bbb2b38e-1f55-4c32-9bb6-cc40120fd0ac'); // 指针没被抢
    // 目标键已有记录 → 目标优先（迁移不覆盖后来另设的署名）
    expect(signatureFile(dir).signatures).toEqual({ [USER_ID]: 'new-alias' });

    // migrateSignatureKey 直调：同名同义（from === to）是空操作
    migrateSignatureKey(dir, USER_ID, USER_ID);
    expect(signatureFile(dir).signatures).toEqual({ [USER_ID]: 'new-alias' });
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

    const r = await pop(dir, ['ls', 'me']);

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
    const r = await pop(dir, ['ls', 'me']);

    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(hub.requests.filter((q) => q.path === '/api/v1/instances')).toHaveLength(1);
  });

  it('oauth v2 身份 access 过期 → 用 refresh 续签，user_id 与文件路径不变地回写；旁边的 v1 档一字不动', async () => {
    const dir = freshDir();
    const liz = oauthIdentityV2(hub.baseUrl, { access_token: 'stale', expires_at: Date.now() - 1_000, refresh_token: 'r-old' });
    const amyBytes = `${JSON.stringify(oauthIdentity(hub.baseUrl, { username: 'amy', client_id: 'c-2', access_token: 'amy-access' }), null, 2)}\n`;
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts', `${USER_ID}.json`), `${JSON.stringify(liz, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'accounts', 'amy.json'), amyBytes);
    setCurrentIdentity(dir, liz); // 指针 {user_id}

    hub.instances401 = false;
    const r = await pop(dir, ['ls', 'me']); // authedFetch 路径：过期 → 续签 → 重发

    expect(r.code).toBe(0);
    expect(r.stderr).toContain('no practices on the hub yet');
    expect(hub.tokenRequests).toBe(1);

    // 新的一对回写同一份 v2 档案（user_id 与路径都不变）
    const next = JSON.parse(fs.readFileSync(path.join(dir, 'accounts', `${USER_ID}.json`), 'utf8')) as Record<string, unknown>;
    expect(next.user_id).toBe(USER_ID);
    expect(next.schema).toBe(2);
    expect(next.access_token).toBe('access-2');
    expect(next.refresh_token).toBe('refresh-2');
    expect(isAccessTokenFresh({ access_token: next.access_token as string, expires_at: next.expires_at as number })).toBe(true);
    expect(next.client_id).toBe('c-1'); // 其余字段不变
    // amy 的 v1 档一字不动
    expect(fs.readFileSync(path.join(dir, 'accounts', 'amy.json'), 'utf8')).toBe(amyBytes);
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
