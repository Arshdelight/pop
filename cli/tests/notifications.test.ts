import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi notifications（2026-11-18）：hub 信箱查询（最近 N / since-until 时间窗 / --json）。
 * 本地 mock hub 打桩 /api/v1/notifications（捕获查询串），凭据直写配置家——与其他 hub 桥
 * 集成测试同构。只读命令：不断言已读状态变化（标记已读在 hub web 端）。
 * 4b-3 起 stdout 只有一个 JSON 值（{unread, items}），文本表格退役。
 */

interface NotificationRow {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

let server: http.Server;
let baseUrl: string;
let lastQuery = '';
let notificationsBody: { unread: number; items: NotificationRow[] };

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  notificationsBody = { unread: 0, items: [] };
  server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (u.pathname === '/api/v1/notifications') {
      lastQuery = u.search;
      respond(res, 200, notificationsBody);
      return;
    }
    respond(res, 404, { error: `no route: ${req.method} ${u.pathname}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** mock hub + 已登录凭据的配置家（同 hub.test.ts 的 hubHome） */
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

function row(partial: Partial<NotificationRow>): NotificationRow {
  return {
    id: partial.id ?? 'n1',
    kind: partial.kind ?? 'pop_approved',
    payload: partial.payload ?? { name: 'My practice' },
    readAt: partial.readAt ?? null,
    createdAt: partial.createdAt ?? '2026-11-18T06:30:00.000Z',
  };
}

describe('practi notifications：hub 信箱查询', () => {
  it('输出 {unread, items}（hub 行原样：id/kind/payload/readAt/createdAt）；无参数不带头查询串', async () => {
    const home = await hubHome();
    const a = row({ id: 'a', kind: 'pop_rejected', payload: { name: 'My practice', reason: '命中违规描述' } });
    const b = row({ id: 'b', kind: 'pop_approved', readAt: '2026-11-18T07:00:00.000Z' });
    notificationsBody = { unread: 1, items: [a, b] };
    const r = await pop(home, ['notifications']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ unread: 1, items: [a, b] }); // 行原样（kind 是 hub 原始值）
    expect(lastQuery).toBe('');
  });

  it('limit + 日期窗归一：YYYY-MM-DD → UTC 全日窗（until 补到次日零点，hub 端 lt）', async () => {
    const home = await hubHome();
    notificationsBody = { unread: 0, items: [] };
    const r = await pop(home, ['notifications', '-n', '5', '--since', '2026-11-01', '--until', '2026-11-03']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const q = new URLSearchParams(lastQuery);
    expect(q.get('limit')).toBe('5');
    expect(q.get('since')).toBe('2026-11-01T00:00:00.000Z');
    expect(q.get('until')).toBe('2026-11-04T00:00:00.000Z');
    expect(json(r.stdout)).toEqual({ unread: 0, items: [] }); // 空窗 = 空数组
  });

  it('--json 传不传都一样（唯一形状）', async () => {
    const home = await hubHome();
    notificationsBody = { unread: 2, items: [row({ id: 'j1', kind: 'issue_created', payload: { name: 'X' } })] };
    const plain = await pop(home, ['notifications']);
    const flagged = await pop(home, ['notifications', '--json']);
    expect(plain.code).toBe(0);
    expect(flagged.code).toBe(0);
    expect(json(flagged.stdout)).toEqual(json(plain.stdout));
    expect((json(plain.stdout) as { unread: number; items: { kind: string }[] }).unread).toBe(2);
    expect(json(plain.stdout).items[0].kind).toBe('issue_created');
  });

  it('非法日期 → 用法错 64（E_USAGE 带 usage）；未配置 remote 也先被未登录拦下（默认 practihub.com，不联网）', async () => {
    const home = await hubHome();
    const bad = await pop(home, ['notifications', '--since', 'not-a-date']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
    expect(json(bad.stdout).error.message).toMatch(/invalid --since/);
    expect(json(bad.stdout).error.usage).toMatch(/practi notifications/);

    // 2026-12-06 起未登录是 NotLoggedInError（JSON 错误、退出码 2）：身份解析在联网之前，
    // 裸配置家 + 无凭据在这里就被拦下，绝不真的去连 practihub.com
    const bare = tempDataDir();
    await init(bare);
    const noRemote = await pop(bare, ['notifications']);
    expect(noRemote.code).toBe(2);
    expect(json(noRemote.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });
});
