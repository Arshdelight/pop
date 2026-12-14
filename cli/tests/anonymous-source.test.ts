import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { chainOf, freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';
import { parseCloneRef } from '../src/cmd/clone.js';

/**
 * 匿名三段地址与出处（2026-12-01）：
 * - parseCloneRef 的三段形 `anonymous/<名>/<序号>[@branch]`（序号纯数字；带连字符的名字 OK；
 *   非法序号/缺段 → null）；2026-12-14 命名放开后只做结构性解析（字符集与长度由 hub
 *   把关）：中文名、NFD 字节、中文 @branch 照常解析，段含 @/空白 → null
 * - 匿名地址的请求路径走三段（GET /api/v1/instances/anonymous/<名>/<seq> 与 …/revisions/<hash>），
 *   show 带 `?source=1`、clone/pull 不带；source.ref ≠ 实例自己的 ref 时正文前打 `source:` 行、
 *   等于时不打；--json 并进输出对象（没有就 null）
 * - `practi source <hash>`：GET /api/v1/pop/source/<hash> 的三种结果（有登记 / 无登记 / 404）
 * 本地 mock hub 打桩，凭据直写配置家——与 direct-read.test.ts 同构。全部走 127.0.0.1，
 * 不碰真实网络。
 */

const DOC = { type: 'action', name: 'Anon doc', content: 'The anonymous practice body.' };
const ROOT = parseDocument(DOC).rootHash;

const ANON_NAME = 'anon-doc';
const ANON_SEQ = 3;
const ANON_REF = `anonymous/${ANON_NAME}/${ANON_SEQ}`;

let server: http.Server;
let baseUrl: string;
/** 收到的 GET 请求（pathname + query）——路径与 ?source=1 断言用 */
let gets: { path: string; search: string }[];
/** 修订端点带 ?source=1 时的应答：'omit' = 不带这个键（旧版 hub），null = 无公开登记，对象 = 有 */
let sourceReply: 'omit' | null | { ref: string; owner: string; name: string; published_at: string | null };
/** /api/v1/pop/source/<hash> 的应答状态与体 */
let popSourceStatus: number;
let popSourceBody: Record<string, unknown>;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  gets = [];
  sourceReply = 'omit';
  popSourceStatus = 200;
  popSourceBody = {};
  server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET') gets.push({ path: url.pathname, search: url.search });

    const viewMatch = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (viewMatch && req.method === 'GET') {
      const [, name, seq] = viewMatch;
      if (name !== ANON_NAME || Number(seq) !== ANON_SEQ) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name: ANON_NAME,
        ref: ANON_REF,
        visibility: 'ANONYMOUS',
        branch: 'main',
        branch_head_hash: ROOT,
        revisions: [{ seq: 1, root_hash: ROOT, parent_hash: null, message: 'first', created_at: '2026-12-01T00:00:00.000Z', status: 'ANONYMOUS' }],
      });
      return;
    }
    const revMatch = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)\/revisions\/([^/]+)$/.exec(url.pathname);
    if (revMatch && req.method === 'GET') {
      const [, name, seq, hash] = revMatch;
      if (name !== ANON_NAME || Number(seq) !== ANON_SEQ || decodeURIComponent(hash) !== ROOT) {
        respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
        return;
      }
      const wantsSource = url.searchParams.get('source') === '1';
      const body: Record<string, unknown> = { root_hash: ROOT, document: DOC, status: 'ANONYMOUS' };
      if (wantsSource && sourceReply !== 'omit') body.source = sourceReply;
      respond(res, 200, body);
      return;
    }
    if (url.pathname === `/api/v1/pop/source/${encodeURIComponent(ROOT)}` && req.method === 'GET') {
      respond(res, popSourceStatus, popSourceBody);
      return;
    }
    respond(res, 404, { error: `no route: ${req.method} ${url.pathname}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** mock hub + 已登录凭据的配置家（同 direct-read.test.ts 的 hubHome） */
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

describe('parseCloneRef：匿名三段地址', () => {
  it('anonymous/<带连字符的名字>/<序号>：owner=anonymous、seq 数字', () => {
    expect(parseCloneRef('anonymous/make-tea-3/5')).toEqual({ owner: 'anonymous', name: 'make-tea-3', seq: 5, branch: undefined });
    expect(parseCloneRef(`anonymous/${ANON_NAME}/${ANON_SEQ}`)).toEqual({ owner: 'anonymous', name: ANON_NAME, seq: 3, branch: undefined });
  });

  it('可带 @branch', () => {
    expect(parseCloneRef('anonymous/make-tea/5@dev')).toEqual({ owner: 'anonymous', name: 'make-tea', seq: 5, branch: 'dev' });
  });

  it('非法序号 / 缺段 → null', () => {
    expect(parseCloneRef('anonymous/make-tea/x')).toBeNull();
    expect(parseCloneRef('anonymous/make-tea/5x')).toBeNull();
    expect(parseCloneRef('anonymous//5')).toBeNull();
    expect(parseCloneRef('anonymous/make-tea')).not.toBeNull(); // 两段形仍按 owner=anonymous 解析（hub 404 把关）
  });
});

describe('parseCloneRef：结构性解析（2026-12-14 命名放开）', () => {
  it('中文名照常解析（字符集与长度由 hub 把关，查询保原字面）', () => {
    expect(parseCloneRef('liz/绿茶')).toEqual({ owner: 'liz', name: '绿茶', branch: undefined });
    expect(parseCloneRef('anonymous/绿茶/3')).toEqual({ owner: 'anonymous', name: '绿茶', seq: 3, branch: undefined });
  });

  it('NFD 字节原样透传（归一在 hub 查行前做，这里不动字面）', () => {
    expect(parseCloneRef('liz/cafe\u0301')).toEqual({ owner: 'liz', name: 'cafe\u0301', branch: undefined });
  });

  it('中文 @branch 段', () => {
    expect(parseCloneRef('liz/绿茶@主支')).toEqual({ owner: 'liz', name: '绿茶', branch: '主支' });
  });

  it('branch 段含 @（第二个 @）→ null（@ 是支段分隔，名字字符集不含 @，拆分无歧义）', () => {
    expect(parseCloneRef('liz/tea@dev@x')).toBeNull();
  });

  it('段含空白 → null（名字或支段里都不收空白）', () => {
    expect(parseCloneRef('liz/te a')).toBeNull();
    expect(parseCloneRef('liz /tea')).toBeNull();
    expect(parseCloneRef('liz/tea ')).toBeNull();
    expect(parseCloneRef('liz/tea@dev x')).toBeNull();
    expect(parseCloneRef('liz/tea@')).toBeNull(); // 支段非空
  });
});

describe('show 直读匿名地址：三段请求路径与出处', () => {
  it('请求路径是三段、修订请求带 ?source=1；默认输出视图', async () => {
    const home = await hubHome();
    sourceReply = 'omit';
    gets = [];
    const out = await pop(home, ['show', ANON_REF]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect((JSON.parse(out.stdout) as { name: string }).name).toBe('Anon doc');
    expect(gets.some((g) => g.path === `/api/v1/instances/anonymous/${ANON_NAME}/${ANON_SEQ}`)).toBe(true);
    const rev = gets.find((g) => g.path === `/api/v1/instances/anonymous/${ANON_NAME}/${ANON_SEQ}/revisions/${encodeURIComponent(ROOT)}`);
    expect(rev).toBeDefined();
    expect(rev!.search).toBe('?source=1');
  });

  it('source.ref ≠ 自己的 ref：出处原样进输出对象的 source 键', async () => {
    const home = await hubHome();
    sourceReply = { ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: '2026-11-01T00:00:00.000Z' };
    try {
      const out = await pop(home, ['show', ANON_REF]);
      expect(out.code).toBe(0);
      expect((JSON.parse(out.stdout) as { source: unknown }).source)
        .toEqual({ ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: '2026-11-01T00:00:00.000Z' });
    } finally {
      sourceReply = 'omit';
    }
  });

  it('source.ref 等于自己的 ref（就是这个实践自己）：source 键原样带上，消费方自行比对', async () => {
    const home = await hubHome();
    sourceReply = { ref: ANON_REF, owner: 'anonymous', name: ANON_NAME, published_at: '2026-11-01T00:00:00.000Z' };
    try {
      const out = await pop(home, ['show', ANON_REF]);
      expect(out.code).toBe(0);
      expect((JSON.parse(out.stdout) as { source: { ref: string } }).source.ref).toBe(ANON_REF);
    } finally {
      sourceReply = 'omit';
    }
  });

  it('--json 与默认输出一致（唯一形状）；hub 不给 source 键时为 null', async () => {
    const home = await hubHome();
    sourceReply = 'omit';
    const plain = await pop(home, ['show', ANON_REF]);
    const flagged = await pop(home, ['show', ANON_REF, '--json']);
    expect(flagged.code).toBe(0);
    expect(flagged.stdout).toBe(plain.stdout);
    expect((JSON.parse(flagged.stdout) as { source: unknown }).source).toBeNull();

    sourceReply = { ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: null };
    try {
      const withSource = JSON.parse((await pop(home, ['show', ANON_REF, '--json'])).stdout) as {
        source: { ref: string; owner: string } | null;
      };
      expect(withSource.source).toEqual({ ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: null });
    } finally {
      sourceReply = 'omit';
    }
  });

  it('clone 匿名地址：practice 是三段 ref，修订请求不带 ?source=1；链文件记 seq，之后 pull 仍走三段地址', async () => {
    const home = await hubHome();
    sourceReply = 'omit';
    gets = [];
    const parent = tempDataDir();
    const dir = path.join(parent, ANON_NAME);
    const c = await pop(home, ['clone', ANON_REF, '--dir', dir]);
    expect(c.code, `stdout=${c.stdout} stderr=${c.stderr}`).toBe(0);
    expect(json(c.stdout)).toMatchObject({ practice: ANON_REF, path: dir, visibility: 'ANONYMOUS', branch: 'main', revisions: 1, head: ROOT });
    expect(chainOf(dir)).toMatchObject({ name: ANON_NAME, owner: 'anonymous', seq: ANON_SEQ, current: 'main' });
    for (const g of gets.filter((x) => x.path.includes('/revisions/'))) {
      expect(g.search).toBe('');
    }
    // pull：链里的 seq 让请求仍是三段（不记 seq 会拼成两段 anonymous/<名>，hub 回 404）
    gets = [];
    const p = await pop(home, ['pull', '--dir', dir]);
    expect(p.code, `stdout=${p.stdout} stderr=${p.stderr}`).toBe(0);
    expect(gets.some((g) => g.path === `/api/v1/instances/anonymous/${ANON_NAME}/${ANON_SEQ}` && g.search === '?branch=main')).toBe(true);
    expect(gets.some((g) => g.path === `/api/v1/instances/anonymous/${ANON_NAME}`)).toBe(false);
  });
});

describe('practi source <hash>', () => {
  it('有登记：hub 应答原样（published_at 在 source 对象里）', async () => {
    const home = await hubHome();
    popSourceStatus = 200;
    popSourceBody = {
      hash: ROOT,
      source: { ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: '2026-11-01T00:00:00.000Z' },
    };
    const out = await pop(home, ['source', ROOT]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({
      hash: ROOT,
      source: { ref: 'alice/origin', owner: 'alice', name: 'origin', published_at: '2026-11-01T00:00:00.000Z' },
    });
  });

  it('无公开登记（source: null）与 --json 同形（唯一输出）', async () => {
    const home = await hubHome();
    popSourceStatus = 200;
    popSourceBody = { hash: ROOT, source: null };
    const out = await pop(home, ['source', ROOT]);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ hash: ROOT, source: null });

    const js = await pop(home, ['source', ROOT.slice('sha256:'.length), '--json']);
    expect(js.code).toBe(0);
    expect(JSON.parse(js.stdout)).toEqual({ hash: ROOT, source: null });
  });

  it('404 → 统一 hub 错误出口（stdout JSON，退出 1）；前缀哈希不是全哈希 → 用法错 64', async () => {
    const home = await hubHome();
    popSourceStatus = 404;
    popSourceBody = { error: 'Not found' };
    const missing = await pop(home, ['source', ROOT]);
    expect(missing.code).toBe(1);
    const body = json(missing.stdout).error;
    expect(body.code).toBe('E_HUB_ERROR');
    expect(body.status).toBe(404);
    expect(body.message).toContain('HTTP 404');

    const prefix = await pop(home, ['source', ROOT.slice('sha256:'.length, 'sha256:'.length + 12)]);
    expect(prefix.code).toBe(64);
    expect(json(prefix.stdout).error.code).toBe('E_USAGE');
    expect(json(prefix.stdout).error.usage).toMatch(/practi source/);
  });
});
