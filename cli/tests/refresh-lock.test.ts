import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';
import { saveIdentity, setCurrentIdentity, type Identity } from '../src/credentials.js';
import { refreshLockPath, withRefreshLock } from '../src/cli/refresh-lock.js';
import { validAccessToken } from '../src/client.js';

/**
 * 续签的跨进程文件锁（cli/src/cli/refresh-lock.ts）：多进程共用一个配置家时各拿同一个旧
 * refresh_token 去换，hub 的轮换把后到的判成“重用”、整族令牌吊销。这里用真实 CLI 子进程
 * 打本地假 hub 验证：并发只发一次刷新请求、死者遗锁可抢、活着的持有者不被抢、hub 判重用
 * 时直说重新登录。测试全程不联网。
 */

const USER_ID = '0aa2b38e-1f55-4c32-9bb6-cc40120fd0ac';

type OAuthRecV2 = Extract<Identity, { schema: 2 }>;

function expiredIdentityV2(hubUrl: string, overrides: Partial<OAuthRecV2> = {}): OAuthRecV2 {
  return {
    schema: 2,
    kind: 'oauth',
    user_id: USER_ID,
    username: 'liz',
    hub: hubUrl,
    client_id: 'c-1',
    resource: `${hubUrl}/cli`,
    scope: 'practice:read practice:write',
    client_name: 'practi cli',
    access_token: 'stale',
    refresh_token: 'refresh-1',
    expires_at: Date.now() - 1_000,
    ...overrides,
  };
}

/** token 端点这一阵怎么答：状态、应答体、延迟毫秒（并发用例靠延迟制造真重叠）；
 *  onToken＝应答前的钩子（宽限窗用例在 hub 回 400 前模拟赢家把新对写回盘） */
interface TokenPlan {
  status: number;
  body: Record<string, unknown>;
  delayMs: number;
  onToken?: () => void;
}

/** 假 hub 收到的每一笔（断言 instances 那次带的 authorization 用） */
interface MockRequest {
  method: string;
  path: string;
  authorization: string | null;
}

const TOKEN_OK: TokenPlan = {
  status: 200,
  body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600, scope: 'practice:read' },
  delayMs: 0,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('续签的跨进程文件锁', () => {
  let hub!: {
    server: http.Server;
    baseUrl: string;
    tokenRequests: number;
    tokenPlan: TokenPlan;
    requests: MockRequest[];
  };
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    hub = await new Promise((resolve) => {
      const state: typeof hub = {
        server: undefined as unknown as http.Server,
        baseUrl: '',
        tokenRequests: 0,
        tokenPlan: { ...TOKEN_OK },
        requests: [],
      };
      const server = http.createServer((req, res) => {
        void (async () => {
          const u = new URL(req.url ?? '/', 'http://mock.local');
          state.requests.push({ method: req.method ?? '', path: u.pathname, authorization: req.headers.authorization ?? null });
          if (u.pathname === '/api/v1/instances') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ results: [] }));
            return;
          }
          if (u.pathname === '/api/auth/oauth/token' && req.method === 'POST') {
            state.tokenRequests += 1;
            const plan = state.tokenPlan;
            if (plan.delayMs > 0) await sleep(plan.delayMs);
            plan.onToken?.();
            res.writeHead(plan.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(plan.body));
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
    hub.tokenRequests = 0;
    hub.tokenPlan = { ...TOKEN_OK };
    hub.requests = [];
    useHubUrl(hub.baseUrl);
  });

  afterEach(() => {
    restoreHubUrl();
    if (savedEnv.TOKEN === undefined) delete process.env.PRACTI_TOKEN;
    else process.env.PRACTI_TOKEN = savedEnv.TOKEN;
  });

  function freshDir(): string {
    const dir = tempDataDir();
    void init(dir);
    return dir;
  }

  function seedExpired(dir: string): void {
    saveIdentity(dir, expiredIdentityV2(hub.baseUrl));
    setCurrentIdentity(dir, null); // 不设指针 → 唯一身份解析
  }

  function savedIdentityRec(dir: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(dir, 'accounts', `${USER_ID}.json`), 'utf8')) as Record<string, unknown>;
  }

  it('并发续签只发一次刷新请求：一个换新，另一个锁内双检直接用赢家的凭据', async () => {
    const dir = freshDir();
    seedExpired(dir);
    hub.tokenPlan = { ...TOKEN_OK, delayMs: 1500 }; // 两个子进程光启动就有出入，长延迟才保证真撞上锁

    const [a, b] = await Promise.all([pop(dir, ['ls', 'me']), pop(dir, ['ls', 'me'])]);

    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(hub.tokenRequests).toBe(1); // 后到的没发第二个刷新请求
    const rec = savedIdentityRec(dir);
    expect(rec.access_token).toBe('access-2');
    expect(rec.refresh_token).toBe('refresh-2');
    expect(fs.existsSync(refreshLockPath(dir))).toBe(false); // 用完即释放
  });

  it('持锁进程被杀（SIGKILL）后另一个按 pid 判死、抢占锁，不等超龄兜底', async () => {
    const dir = freshDir();
    seedExpired(dir);
    const lockPath = refreshLockPath(dir);
    // 持有者：创建锁文件（写自己的 pid）后赖着不走
    const holder = spawn(
      process.execPath,
      [
        '-e',
        "const fs = require('fs'); fs.writeFileSync(process.env.LOCK_PATH, process.pid + '\\n'); setInterval(() => {}, 1000);",
      ],
      { stdio: 'ignore', env: { ...process.env, LOCK_PATH: lockPath } },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(lockPath)) {
        if (Date.now() > deadline) throw new Error('holder never created the lock file');
        await sleep(10);
      }
      const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      holder.kill('SIGKILL');
      await exited;
      expect(fs.existsSync(lockPath)).toBe(true); // 死者遗锁还在（没人收尸）
      expect(fs.readFileSync(lockPath, 'utf8').trim()).toBe(String(holder.pid));

      const started = Date.now();
      const r = await pop(dir, ['ls', 'me']);
      const elapsed = Date.now() - started;

      expect(r.code).toBe(0);
      expect(hub.tokenRequests).toBe(1);
      expect(elapsed).toBeLessThan(10_000); // 靠 pid 判死抢占，不是熬到 60 秒兜底
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      holder.kill('SIGKILL'); // 兜底：别把赖着不走的进程留在机器上
    }
  });

  it('超龄的锁文件照样抢占（内容不是 pid，靠 mtime 判）', async () => {
    const dir = freshDir();
    seedExpired(dir);
    const lockPath = refreshLockPath(dir);
    fs.writeFileSync(lockPath, 'held-by-ghost\n');
    const past = new Date(Date.now() - 31_000); // 超过 REFRESH_LOCK_STALE_MS
    fs.utimesSync(lockPath, past, past);

    const r = await pop(dir, ['ls', 'me']);

    expect(r.code).toBe(0);
    expect(hub.tokenRequests).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('hub 判重用（reuse detected）→ 退出 2、只发一次刷新请求、直说重新登录、锁已释放', async () => {
    const dir = freshDir();
    seedExpired(dir);
    hub.tokenPlan = {
      status: 400,
      body: { error: 'invalid_grant', error_description: 'refresh_token reuse detected; token family revoked' },
      delayMs: 0,
    };

    const r = await pop(dir, ['ls', 'me']);

    expect(r.code).toBe(2);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NOT_LOGGED_IN');
    expect(body.message).toContain('revoked');
    expect(body.message).toContain('practi login');
    expect(body.hint).toBe('practi login');
    expect(hub.tokenRequests).toBe(1); // 被拒不重试、不静默收口
    expect(fs.existsSync(refreshLockPath(dir))).toBe(false);
  });

  it('hub 回宽限拒绝（rotated concurrently）且赢家已写回 → 直接用赢家的凭据', async () => {
    const dir = freshDir();
    seedExpired(dir);
    hub.tokenPlan = {
      status: 400,
      body: { error: 'invalid_grant', error_description: 'refresh_token rotated concurrently; retry with the stored credentials' },
      delayMs: 0,
      // hub 回 400 前，赢家已把新鲜的一对写回盘（宽限窗的真形：令牌没被吊销）
      onToken: () => {
        saveIdentity(
          dir,
          expiredIdentityV2(hub.baseUrl, { access_token: 'winner-access', refresh_token: 'winner-refresh', expires_at: Date.now() + 3_600_000 }),
        );
      },
    };

    const r = await pop(dir, ['ls', 'me']);

    expect(r.code).toBe(0);
    expect(hub.tokenRequests).toBe(1);
    const instances = hub.requests.filter((q) => q.path === '/api/v1/instances');
    expect(instances).toHaveLength(1);
    expect(instances[0]!.authorization).toBe('Bearer winner-access'); // 重读直接用了赢家的凭据
    expect(fs.existsSync(refreshLockPath(dir))).toBe(false);
  });

  it('hub 回宽限拒绝（rotated concurrently）没人写回 → 退出 2、直说重试', async () => {
    const dir = freshDir();
    seedExpired(dir);
    hub.tokenPlan = {
      status: 400,
      body: { error: 'invalid_grant', error_description: 'refresh_token rotated concurrently; retry with the stored credentials' },
      delayMs: 0,
    };

    const r = await pop(dir, ['ls', 'me']);

    expect(r.code).toBe(2);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NOT_LOGGED_IN');
    expect(body.message).toContain('run the command again');
    expect(body.message).not.toContain('practi login'); // 凭据没死，不叫人重新登录
    expect(body.hint).toBe('run the command again');
    expect(hub.tokenRequests).toBe(1);
    expect(fs.existsSync(refreshLockPath(dir))).toBe(false);
  });

  it('活着的持有者不被抢占：等它释放后才续签', async () => {
    const dir = freshDir();
    seedExpired(dir);
    const lockPath = refreshLockPath(dir);
    fs.writeFileSync(lockPath, `${process.pid}\n`); // 测试进程自己＝活着

    const running = pop(dir, ['ls', 'me']);
    await sleep(300);
    try {
      // 还在等：锁没被抢（内容仍是我们的 pid），刷新请求一次都没发
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n`);
      expect(hub.tokenRequests).toBe(0);
    } finally {
      try {
        fs.unlinkSync(lockPath); // 持有者“释放”了；失败（被抢）也要放行，别让子进程干等
      } catch {
        // 锁已不在（那正是要抓的失败）——子进程自己会走下去
      }
    }

    const r = await running;
    expect(r.code).toBe(0);
    expect(hub.tokenRequests).toBe(1);
  });

  it('被抢占的持有者释放时不删别人的锁', async () => {
    const dir = freshDir();
    let unblock!: () => void;
    const gate = new Promise<void>((r) => { unblock = r; });
    const holding = withRefreshLock(dir, async () => { await gate; });
    await sleep(50); // 等它拿到锁
    expect(fs.readFileSync(refreshLockPath(dir), 'utf8')).toBe(`${process.pid}\n`);
    fs.writeFileSync(refreshLockPath(dir), '424242\n'); // 模拟被抢占：文件已是别人的
    unblock();
    await holding;
    expect(fs.readFileSync(refreshLockPath(dir), 'utf8')).toBe('424242\n'); // 没被误删
    fs.unlinkSync(refreshLockPath(dir));
  });

  it('锁内双检：赢家已把新对写回，后来者直接用赢家的凭据，一次刷新请求都不发', async () => {
    const dir = freshDir();
    seedExpired(dir);
    const lockPath = refreshLockPath(dir);
    fs.writeFileSync(lockPath, `${process.pid}\n`); // 活着的持有者：它得等，不能抢

    const waiting = validAccessToken(dir);
    waiting.catch(() => {}); // 失败路径兜底：别让没人等的拒绝变成 unhandled rejection
    await sleep(150);
    try {
      expect(hub.tokenRequests).toBe(0); // 还在等锁
      // “赢家”续签完把新的一对写回同一份身份文件
      saveIdentity(
        dir,
        expiredIdentityV2(hub.baseUrl, { access_token: 'winner-access', refresh_token: 'winner-refresh', expires_at: Date.now() + 3_600_000 }),
      );
    } finally {
      try {
        fs.unlinkSync(lockPath); // 持有者释放；失败（不在了）也要放行
      } catch {
        // 锁已不在——那正是要抓的失败
      }
    }

    const id = await waiting;
    expect(id.accessToken).toBe('winner-access'); // 锁内重读直接拿到赢家的凭据
    expect(hub.tokenRequests).toBe(0); // 双检生效：一次刷新请求都没发
  });
});
