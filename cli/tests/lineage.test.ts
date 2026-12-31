import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi lineage（2026-12-31 老板定案的多跳追溯，GET /api/v1/pop/<hash>/lineage 的 CLI 面）：
 * 对着假 hub 打桩。覆盖：三种参数的 URL 透传（back n→dir=parents&depth=n、forward n→
 * dir=children&depth=n、latest→dir=children&depth=latest）、方向与步数的缺省（back 1）、
 * 裸 64-hex 自动补 sha256: 前缀、n 越界/非整数/配 latest、未知方向词、短前缀、缺 hash
 * → E_USAGE（退出 64，不发请求）、n 为正整数不设上限（大 n 照透传，截断归 hub 预算）、
 * hub 404 → 错误出口（code/status 透传，退出 1）、
 * nodes 原样透传（行内字段 depth/original/reachable/tip 不解释）、stderr hint 文案与
 * 预算截断提示。
 */

const HASH = `sha256:${'ab'.repeat(32)}`;
const BARE = 'ab'.repeat(32); // 同一个哈希的裸 64-hex 形

/** lineage 端点的一次调用记录：哈希（已补全形）＋透传的查询参数 */
interface LineageCall {
  path: string;
  dir: string | null;
  depth: string | null;
}

const mock: { calls: LineageCall[]; status: number; body: Record<string, unknown> | null } = {
  calls: [],
  status: 200,
  body: null,
};

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer mock-')) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const m = /^\/api\/v1\/pop\/(sha256:[0-9a-f]{64})\/lineage$/.exec(decodeURIComponent(url.pathname));
      if (req.method === 'GET' && m !== null) {
        mock.calls.push({
          path: decodeURIComponent(m[1]!),
          dir: url.searchParams.get('dir'),
          depth: url.searchParams.get('depth'),
        });
        if (mock.status !== 200 || mock.body === null) {
          respond(res, mock.status, mock.body ?? { error: 'not found', code: 'E_NOT_FOUND' });
          return;
        }
        respond(res, mock.status, mock.body);
        return;
      }
      respond(res, 404, { error: 'not found' });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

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
      scope: 'practice:read',
      client_name: 'practi cli',
      access_token: 'mock-access',
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
  return dir;
}

describe('practi lineage：URL 透传与输出', () => {
  it('back 2 → dir=parents&depth=2；裸 64-hex 补 sha256: 前缀；nodes 原样透传（行内字段不解释）', async () => {
    const home = await hubHome();
    const rows = [
      {
        hash: `sha256:${'cc'.repeat(32)}`,
        name: 'Grand origin',
        created_at: '2026-12-01T00:00:00.000Z',
        depth: 2,
        original: true,
        reachable: true,
        source: null,
      },
      {
        hash: `sha256:${'dd'.repeat(32)}`,
        name: 'Near parent',
        created_at: '2026-12-02T00:00:00.000Z',
        depth: 1,
        original: false,
        reachable: false,
        source: { ref: 'someone/tea', owner: 'someone', owner_kind: 'profile', name: 'tea' },
      },
    ];
    mock.status = 200;
    mock.body = { hash: HASH, ancestors: rows, depth: 2, truncated: false };
    mock.calls = [];

    const r = await pop(home, ['lineage', BARE, 'back', '2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'parents', depth: '2' }]);
    const out = json(r.stdout) as {
      hash: string;
      query: { dir: string; depth: unknown };
      nodes: unknown[];
      truncated: boolean;
    };
    expect(out.hash).toBe(HASH);
    expect(out.query).toEqual({ dir: 'parents', depth: 2 });
    expect(out.nodes).toEqual(rows); // 原样：hub 给什么字段就透什么字段
    expect(out.truncated).toBe(false);
    expect(r.stderr).toContain('back 2: 2 ancestor(s)');
  });

  it('缺省：方向词与 n 都不给 ＝ back 1', async () => {
    const home = await hubHome();
    mock.status = 200;
    mock.body = { hash: HASH, ancestors: [], depth: 1, truncated: false };
    mock.calls = [];

    const r = await pop(home, ['lineage', HASH]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'parents', depth: '1' }]);
    const out = json(r.stdout) as { query: { dir: string; depth: unknown }; nodes: unknown[] };
    expect(out.query).toEqual({ dir: 'parents', depth: 1 });
    expect(out.nodes).toEqual([]);
    expect(r.stderr).toContain('back 1: 0 ancestor(s)');
  });

  it('forward n → dir=children&depth=n，nodes=descendants', async () => {
    const home = await hubHome();
    const rows = [
      { hash: `sha256:${'ee'.repeat(32)}`, name: 'Rewrite v2', created_at: '2026-12-03T00:00:00.000Z', depth: 1, tip: true, source: null },
      { hash: `sha256:${'ff'.repeat(32)}`, name: 'Rewrite v3', created_at: '2026-12-04T00:00:00.000Z', depth: 1, tip: false, source: null },
    ];
    mock.status = 200;
    mock.body = { hash: HASH, descendants: rows, depth: 1, truncated: false };
    mock.calls = [];

    const r = await pop(home, ['lineage', HASH, 'forward', '3']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'children', depth: '3' }]);
    const out = json(r.stdout) as { query: { dir: string; depth: unknown }; nodes: unknown[] };
    expect(out.query).toEqual({ dir: 'children', depth: 3 });
    expect(out.nodes).toEqual(rows);
    expect(r.stderr).toContain('forward 3: 2 descendant(s)');
  });

  it('n 不设上限（2026-12-31 规格修订）：back 12 照发 depth=12', async () => {
    const home = await hubHome();
    mock.status = 200;
    mock.body = { hash: HASH, ancestors: [], depth: 12, truncated: true };
    mock.calls = [];

    const r = await pop(home, ['lineage', HASH, 'back', '12']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'parents', depth: '12' }]);
    const out = json(r.stdout) as { query: { dir: string; depth: unknown }; truncated: boolean };
    expect(out.query).toEqual({ dir: 'parents', depth: 12 });
    expect(out.truncated).toBe(true);
    expect(r.stderr).toContain('budget truncated');
  });

  it('latest → dir=children&depth=latest，nodes=tips；truncated 时 stderr 提示预算截断', async () => {
    const home = await hubHome();
    const tips = Array.from({ length: 5 }, (_, i) => ({
      hash: `sha256:${(i + 1).toString().repeat(2).padEnd(64, '0')}`,
      name: `tip ${i + 1}`,
      created_at: '2026-12-05T00:00:00.000Z',
      depth: 1,
      tip: true,
      source: null,
    }));
    mock.status = 200;
    mock.body = { hash: HASH, tips, truncated: true };
    mock.calls = [];

    const r = await pop(home, ['lineage', HASH, 'latest']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'children', depth: 'latest' }]);
    const out = json(r.stdout) as { query: { dir: string; depth: unknown }; nodes: unknown[]; truncated: boolean };
    expect(out.query).toEqual({ dir: 'children', depth: 'latest' });
    expect(out.nodes).toEqual(tips);
    expect(out.truncated).toBe(true);
    expect(r.stderr).toContain('latest: 5 tip(s)');
    expect(r.stderr).toContain('budget truncated');
  });
});

describe('practi lineage：用法错与 hub 错误', () => {
  it('n 非正整数、n 配 latest、未知方向词、短前缀、缺 hash → E_USAGE（退出 64），不发请求', async () => {
    const home = await hubHome();
    mock.calls = [];
    for (const args of [
      ['lineage', HASH, 'back', '0'],
      ['lineage', HASH, 'back', '-3'],
      ['lineage', HASH, 'forward', '1.5'],
      ['lineage', HASH, 'back', 'abc'],
      ['lineage', HASH, 'latest', '2'],
      ['lineage', HASH, 'sideways'],
      ['lineage', HASH.slice(0, 19)], // 短前缀一律不猜
      ['lineage'],
    ]) {
      const r = await pop(home, args);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      expect((json(r.stdout).error as { code: string }).code).toBe('E_USAGE');
    }
    expect(mock.calls).toEqual([]);
  });

  it('hub 404 → 错误出口：code/status 透传（E_NOT_FOUND），退出 1', async () => {
    const home = await hubHome();
    mock.status = 404;
    mock.body = { error: 'not found', code: 'E_NOT_FOUND' };
    mock.calls = [];

    const r = await pop(home, ['lineage', HASH, 'back', '1']);
    expect(r.code).toBe(1);
    const err = json(r.stdout).error as { code: string; status: number; message: string };
    expect(err.code).toBe('E_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(mock.calls).toEqual([{ path: HASH, dir: 'parents', depth: '1' }]);
    mock.status = 200;
    mock.body = null;
  });
});
