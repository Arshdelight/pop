import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi issue list me（2026-12-30）：我名下全部实践上的讨论——GET /api/v1/issues（owner
 * 全量视角，与实例视角的 issue list <ref> 并存）。`me`（位置参数，站内保留名）与 --mine
 * 两种写法等价；--state open|closed|all（<ref> 路径仍是 open|closed 不变）。stdout＝hub
 * 应答原样；stderr 三种提示：open/all 有行报 open 条数、没行说没有、items < total 补截断。
 * 旧 hub 没有这条路由（404）→ E_HUB_ERROR，hint 叫人升级 hub。本地 http 假 hub 的写法
 * 照 discover.test.ts：凭据直写配置家，stdout 只有一个 JSON 值。
 */

const ME = 'tester';

type Row = Record<string, unknown>;

/** hub 应答的一行（契约里的形状） */
function issueRow(ref: string, status: 'OPEN' | 'CLOSED', extra: Row = {}): Row {
  return {
    ref,
    number: 3,
    title: 'Scraping pagination broke again',
    status,
    author: { name: 'Tester', account: ME, avatarUrl: null, isAdmin: false },
    commentCount: 1,
    createdAt: '2026-12-30T12:00:00.000Z',
    closedAt: status === 'CLOSED' ? '2026-12-30T15:00:00.000Z' : null,
    lastActivityAt: '2026-12-30T13:00:00.000Z',
    ...extra,
  };
}

let server: http.Server;
let baseUrl: string;
/** GET /api/v1/issues 收到的查询串（按调用顺序） */
let mineQueries: string[];
/** false = 旧版 hub：跨实践讨论清单这条路由还不存在（404） */
let mineSupported: boolean;
/** me 视角的应答体（每个用例自己摆） */
let mineBody: Row;
/** 实例视角（issue list <ref>）收到的路径与查询串——旧路径不被 me 改动 */
let refPaths: string[];
let refQueries: string[];
let refBody: Row;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  mineQueries = [];
  mineSupported = true;
  mineBody = { state: 'open', total: 0, openCount: 0, closedCount: 0, items: [] };
  refPaths = [];
  refQueries = [];
  refBody = { state: 'open', total: 0, openCount: 0, closedCount: 0, items: [] };
  server = http.createServer((req, res) => {
    const authed = (req.headers.authorization ?? '').startsWith('Bearer mock-');
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = u.pathname;
    if (p === '/api/v1/issues' && req.method === 'GET') {
      mineQueries.push(u.search);
      if (!authed) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      if (!mineSupported) {
        // 旧 hub：路由不存在，应答体没有 code（与发现面的 404 同构）
        respond(res, 404, { error: 'Not found' });
        return;
      }
      respond(res, 200, mineBody);
      return;
    }
    const refIssues = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/issues$/.exec(p);
    if (refIssues && req.method === 'GET') {
      if (!authed) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      refPaths.push(p);
      refQueries.push(u.search);
      respond(res, 200, refBody);
      return;
    }
    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** mock hub + 已登录凭据的配置家（同 discover.test.ts 的 hubHome） */
async function hubHome(): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.writeFileSync(
    path.join(dir, 'practi.auth.json'),
    JSON.stringify({
      schema: 1,
      client_id: 'mock-client',
      resource: `${baseUrl}/cli`,
      scope: 'practice:read practice:write practice:delete',
      client_name: 'practi cli',
      access_token: 'mock-access',
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
  return dir;
}

describe('practi issue list me：我名下实践上的讨论', () => {
  it('me 与 --mine 两种写法同路：GET /api/v1/issues（缺省不带 state），stdout＝hub 应答原样，stderr 报 open 条数', async () => {
    const home = await hubHome();
    mineBody = {
      state: 'open',
      total: 2,
      openCount: 2,
      closedCount: 3,
      items: [issueRow('happy/组卷网抓题', 'OPEN'), issueRow('tester/tea', 'OPEN', { number: 7 })],
    };
    mineQueries = [];
    const me = await pop(home, ['issue', 'list', 'me']);
    expect(me.code, `stdout=${me.stdout} stderr=${me.stderr}`).toBe(0);
    expect(mineQueries).toEqual(['']); // --state 缺省不发参数（hub 缺省 open）
    expect(json(me.stdout)).toEqual(mineBody); // hub 应答原样
    expect(me.stderr).toContain(
      '2 open discussion(s) on your practices — read with practi issue show <ref> <number>, reply with issue comment, close with issue close, delete with issue delete <ref> <number> --yes',
    );

    mineQueries = [];
    const flagged = await pop(home, ['issue', 'list', '--mine']);
    expect(flagged.code, `stdout=${flagged.stdout} stderr=${flagged.stderr}`).toBe(0);
    expect(mineQueries).toEqual(['']);
    expect(json(flagged.stdout)).toEqual(mineBody);
    expect(flagged.stderr).toContain('2 open discussion(s) on your practices');
  });

  it('--state 三种取值照发：open / closed / all；open 数按返回行里的 OPEN 条数', async () => {
    const home = await hubHome();
    mineBody = {
      state: 'all',
      total: 3,
      openCount: 2,
      closedCount: 1,
      items: [issueRow('happy/组卷网抓题', 'OPEN'), issueRow('tester/tea', 'CLOSED'), issueRow('tester/soup', 'OPEN', { number: 9 })],
    };
    mineQueries = [];
    expect((await pop(home, ['issue', 'list', 'me', '--state', 'open'])).code).toBe(0);
    expect(mineQueries[0]).toBe('?state=open');
    const all = await pop(home, ['issue', 'list', 'me', '--state', 'all']);
    expect(all.code, `stdout=${all.stdout} stderr=${all.stderr}`).toBe(0);
    expect(mineQueries[1]).toBe('?state=all');
    expect(json(all.stdout)).toEqual(mineBody);
    expect(all.stderr).toContain('2 open discussion(s) on your practices');
    const closed = await pop(home, ['issue', 'list', 'me', '--state', 'closed']);
    expect(closed.code).toBe(0);
    expect(mineQueries[2]).toBe('?state=closed');
  });

  it('--state 非法 → 64 E_USAGE 带 usage，零请求', async () => {
    const home = await hubHome();
    mineQueries = [];
    const r = await pop(home, ['issue', 'list', 'me', '--state', 'bogus']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.usage).toBe('practi issue list [<ref> | me] [--state open|closed|all] [--mine]');
    expect(mineQueries).toEqual([]);
  });

  it('没有行 → 空态提示按 state 说准查的是什么（open/closed 各说各的，all 说 no discussions）', async () => {
    const home = await hubHome();
    mineBody = { state: 'open', total: 0, openCount: 0, closedCount: 0, items: [] };
    const open = await pop(home, ['issue', 'list', 'me']);
    expect(open.code, `stdout=${open.stdout} stderr=${open.stderr}`).toBe(0);
    expect(open.stderr).toContain('no open discussions on your practices');
    expect(open.stderr).not.toContain('open discussion(s) on your practices —');

    const closed = await pop(home, ['issue', 'list', 'me', '--state', 'closed']);
    expect(closed.code, `stdout=${closed.stdout} stderr=${closed.stderr}`).toBe(0);
    expect(closed.stderr).toContain('no closed discussions on your practices');
    expect(closed.stderr).not.toContain('no open discussions');

    const all = await pop(home, ['issue', 'list', 'me', '--state', 'all']);
    expect(all.code, `stdout=${all.stdout} stderr=${all.stderr}`).toBe(0);
    expect(all.stderr).toContain('no discussions on your practices');
    expect(all.stderr).not.toContain('no open discussions');
    expect(all.stderr).not.toContain('no closed discussions');
  });

  it('items 少于 total → 再补一行截断说明（显示了几条、总数多少）', async () => {
    const home = await hubHome();
    mineBody = {
      state: 'open',
      total: 12,
      openCount: 12,
      closedCount: 3,
      items: [issueRow('happy/组卷网抓题', 'OPEN'), issueRow('tester/tea', 'OPEN', { number: 7 })],
    };
    const r = await pop(home, ['issue', 'list', 'me']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('2 open discussion(s) on your practices');
    expect(r.stderr).toContain('showing the first 2 of 12');
  });

  it('旧 hub 没有这条路由（404）→ 1 E_HUB_ERROR，hint 说明要升级 hub', async () => {
    const home = await hubHome();
    mineSupported = false;
    const r = await pop(home, ['issue', 'list', 'me']);
    mineSupported = true;
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_ERROR');
    expect(body.status).toBe(404);
    expect(body.hint).toMatch(/does not have GET \/api\/v1\/issues yet/);
    expect(body.hint).toMatch(/upgrade/);
  });

  it('实例视角不受影响：issue list <ref> 仍走 …/instances/<ref>/issues（--state open|closed）', async () => {
    const home = await hubHome();
    refBody = { state: 'open', total: 1, openCount: 1, closedCount: 0, items: [issueRow('tester/deploy', 'OPEN')] };
    refPaths = [];
    refQueries = [];
    const r = await pop(home, ['issue', 'list', 'tester/deploy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(refPaths).toEqual(['/api/v1/instances/tester/deploy/issues']);
    expect(refQueries).toEqual(['']);
    expect(json(r.stdout)).toEqual(refBody);
    const flagged = await pop(home, ['issue', 'list', 'tester/deploy', '--state', 'closed']);
    expect(flagged.code).toBe(0);
    expect(refQueries[1]).toBe('?state=closed');
  });
});
