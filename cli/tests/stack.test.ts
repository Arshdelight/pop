import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freePort, init, pop, sha256, tempDataDir } from './helpers.js';
import { STACK_USAGE } from '../src/cmd/stack.js';

/**
 * stack 命令组（mock hub 集成）：mock 照 hub 侧事实（learning-stacks.ts + 路由，2026-12-01 核）实现：
 * - Bearer 401（无效 token → authedFetch 刷新 → token 端点 404 → reauth 提示）、
 *   practice:write 缺失（无码 403，本地预检拦下零请求 / 谎报 scope 时 hub 真回 403）
 * - 栈名规则（trim 后 1–50、无控制字符与斜杠 → 422 E_STACK_NAME）、open 同名 409
 *   E_STACK_DUPLICATE、closed 同名按 reopen（201 reopened: true）、找不到一律 404
 *   E_STACK_NOT_FOUND、closed 栈写条目 422 E_STACK_CLOSED、正文与图片都空 / 正文超
 *   32KB / images 超过 9 张或非 sha256 全形 → 422 E_ENTRY_BODY、429 三种额度
 *   （E_STORAGE_QUOTA 带 used/limit 字节、E_ENTRY_QUOTA、E_STACK_CREATE_QUOTA）、
 *   #N 不存在 CLI 本地拦（零请求）
 * - 老 hub：/api/v1/stacks* 全部 404 空体 → StackUnsupportedError 的版本提示
 * - record --image 先 PUT /api/v1/blobs/<hash>（sha256 全形、段编码），图片随条目走
 *   images 数组（hub v0.2.42 起图片与正文分开存，只有图没有字也成立）；stdin 读正文；
 *   ls 三种输出；show 文本（images 行）与 --json；edit 的 --image/--clear-images/判空；
 *   rm 无 --yes 拒绝（本地，零请求）
 * 全部走 127.0.0.1，不碰真实网络。
 */

const ME = 'tester';
const TS = '2026-12-01T00:00:00.000Z';
const DAY = TS.slice(0, 10);
const UNSUPPORTED = "error: this hub doesn't support learning stacks (needs practihub v0.2.40 or later)";

interface MockEntry {
  id: string;
  seq: number;
  body: string;
  /** 图片附件 hash（hub v0.2.42 起与正文分开存） */
  images: string[];
  createdAt: string;
  updatedAt: string;
}

interface MockStack {
  id: string;
  name: string;
  status: 'open' | 'closed';
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  entries: MockEntry[];
}

let server: http.Server;
let baseUrl: string;

/* ── mock 状态（每个测试 fresh()/resetHub() 重置） ── */
let stacks: MockStack[];
/** 收到的全部请求（方法、路径、JSON body；blob PUT 的二进制 body 不记） */
let requests: { method: string; path: string; body?: Record<string, unknown> }[];
/** true = 旧版 hub：/api/v1/stacks* 都不存在，回 404 空应答体 */
let stacksUnsupported: boolean;
/** true = 旧版 hub：条目视图不给 images 键（读侧兼容的镜子） */
let omitEntryImages: boolean;
/** 建栈计数（含 reopen；>=100 → 429 E_STACK_CREATE_QUOTA） */
let createCount: number;
/** 记录计数（>=300 → 429 E_ENTRY_QUOTA） */
let recordCount: number;
let stackSeq: number;
let entrySeq: number;

function resetHub(): void {
  stacks = [];
  requests = [];
  stacksUnsupported = false;
  omitEntryImages = false;
  createCount = 0;
  recordCount = 0;
  stackSeq = 0;
  entrySeq = 0;
}

function mkEntry(seq: number, body: string, createdAt = TS, images: string[] = []): MockEntry {
  return { id: `entry-${++entrySeq}`, seq, body, images, createdAt, updatedAt: TS };
}

function mkStack(
  name: string,
  opts: { status?: 'open' | 'closed'; closedAt?: string | null; entries?: MockEntry[]; createdAt?: string } = {}
): MockStack {
  return {
    id: `stack-${++stackSeq}`,
    name,
    status: opts.status ?? 'open',
    closedAt: opts.closedAt ?? null,
    createdAt: opts.createdAt ?? TS,
    updatedAt: TS,
    entries: opts.entries ?? [],
  };
}

/** 标准舞台（ls 用）：open 三个（lastEntryAt 有先后与空）、closed 两个（关闭时间有先后） */
function seedLs(): void {
  stacks.push(
    mkStack('tea-log', { entries: [mkEntry(1, 'third attempt worked', '2026-12-01T12:00:00.000Z')] }),
    mkStack('rust-notes', {
      createdAt: '2026-11-28T00:00:00.000Z',
      entries: [mkEntry(1, 'started the book'), mkEntry(2, 'borrowing works', '2026-12-01T10:00:00.000Z')],
    }),
    mkStack('empty-stack', { createdAt: '2026-12-01T06:00:00.000Z' }),
    mkStack('archived', {
      status: 'closed',
      closedAt: '2026-11-25T00:00:00.000Z',
      entries: [
        mkEntry(1, 'a', '2026-11-24T09:00:00.000Z'),
        mkEntry(2, 'b', '2026-11-23T09:00:00.000Z'),
        mkEntry(3, 'c', '2026-11-22T09:00:00.000Z'),
      ],
    }),
    mkStack('old-thing', {
      status: 'closed',
      closedAt: '2026-11-20T00:00:00.000Z',
      entries: [mkEntry(4, 'old', '2026-11-19T09:00:00.000Z')],
    }),
  );
}

function fresh(): void {
  resetHub();
}

function findStack(name: string): MockStack | undefined {
  return stacks.find((s) => s.name === name);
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

function entryView(e: MockEntry): Record<string, unknown> {
  // hub v0.2.42 起条目带 images；omitEntryImages 模拟旧版 hub 不给这个键
  return {
    id: e.id,
    seq: e.seq,
    body: e.body,
    ...(omitEntryImages ? {} : { images: e.images }),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

function stackView(s: MockStack): Record<string, unknown> {
  // lastEntryAt = 最新一条条目的 createdAt（照 hub 的 stackViewOf）
  const last = s.entries.length > 0 ? s.entries.map((e) => e.createdAt).sort().at(-1)! : null;
  return {
    id: s.id,
    name: s.name,
    status: s.status,
    closedAt: s.closedAt,
    entryCount: s.entries.length,
    lastEntryAt: last,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

const validStackName = (name: string): boolean =>
  name.length >= 1 && name.length <= 50 && !/[\u0000-\u001f\u007f/\\]/.test(name);

/** hub v0.2.42 的条目校验：body 是 ≤32KB 的字符串；images 给了才查（≤9 张、全是 sha256 全形）；
 *  连同生效的图片（PATCH 省略 images = 沿用旧图）一起，正文与图片不能都空 */
function entryWriteOk(body: Record<string, unknown>, effectiveImages: string[]): boolean {
  const content = body.body;
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 32 * 1024) return false;
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > 9) return false;
    if (!(body.images as unknown[]).every((h) => typeof h === 'string' && /^sha256:[0-9a-f]{64}$/.test(h))) return false;
  }
  return !(content.trim().length === 0 && effectiveImages.length === 0);
}

const VALID_TOKENS = new Set(['mock-access', 'mock-limited', 'mock-scopeless']);
const WRITE_TOKENS = new Set(['mock-access', 'mock-limited']);

beforeAll(async () => {
  fresh();
  const port = await freePort();
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    let body: Record<string, unknown> = {};
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
      const raw = await readBody(req);
      if (req.method !== 'PUT') {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
    }
    requests.push({
      method: req.method ?? '',
      path: p,
      ...(req.method === 'POST' || req.method === 'PATCH' ? { body } : {}),
    });

    if (!VALID_TOKENS.has(token)) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const canWrite = WRITE_TOKENS.has(token);

    // 旧版 hub：学习栈的路由全部不存在——404 空应答体（CLI 识别为 unsupported）
    if (stacksUnsupported && p.startsWith('/api/v1/stacks')) {
      res.writeHead(404, { 'content-length': 0 });
      res.end();
      return;
    }

    if (p === '/api/v1/stacks' && req.method === 'GET') {
      // 排序照 hub listStacks：open 按 lastEntryAt 新的在前（空排后，并列按建栈时间），
      // closed 按 closedAt 新的在前
      const views = stacks.map(stackView);
      const open = views
        .filter((v) => v.status === 'open')
        .sort((a, b) => {
          const at = a.lastEntryAt === null ? -1 : Date.parse(a.lastEntryAt as string);
          const bt = b.lastEntryAt === null ? -1 : Date.parse(b.lastEntryAt as string);
          if (at !== bt) return bt - at;
          return Date.parse(b.createdAt as string) - Date.parse(a.createdAt as string);
        });
      const closed = views
        .filter((v) => v.status === 'closed')
        .sort((a, b) => {
          const at = a.closedAt === null ? -1 : Date.parse(a.closedAt as string);
          const bt = b.closedAt === null ? -1 : Date.parse(b.closedAt as string);
          return bt - at;
        });
      respond(res, 200, { open, closed, recent: [] });
      return;
    }

    if (p === '/api/v1/stacks' && req.method === 'POST') {
      // 写接口都要 practice:write——mock-scopeless 只有读（403 无 code，照 hub requireScope）
      if (!canWrite) {
        respond(res, 403, { error: 'Requires scope: practice:write' });
        return;
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!validStackName(name)) {
        respond(res, 422, {
          error: 'Stack name must be 1–50 characters and must not contain control characters or slashes',
          code: 'E_STACK_NAME',
        });
        return;
      }
      const existing = findStack(name);
      if (existing !== undefined && existing.status === 'open') {
        respond(res, 409, { error: `You already have an open stack named "${name}"`, code: 'E_STACK_DUPLICATE' });
        return;
      }
      // 建与 reopen 都算一次创建（照 hub：重名的请求上面已拒，这里才扣日限）
      if (createCount >= 100) {
        respond(res, 429, {
          error: 'Daily stack creation limit reached (100); retry tomorrow',
          code: 'E_STACK_CREATE_QUOTA',
        });
        return;
      }
      createCount++;
      if (existing !== undefined) {
        existing.status = 'open';
        respond(res, 201, { ...stackView(existing), reopened: true });
        return;
      }
      const created = mkStack(name);
      stacks.push(created);
      respond(res, 201, { ...stackView(created), reopened: false });
      return;
    }

    const stackMatch = /^\/api\/v1\/stacks\/([^/]+)$/.exec(p);
    if (stackMatch) {
      const name = decodeURIComponent(stackMatch[1]!).trim();
      const s = findStack(name);
      if (req.method === 'GET') {
        if (s === undefined) {
          respond(res, 404, { error: 'Stack not found', code: 'E_STACK_NOT_FOUND' });
          return;
        }
        respond(res, 200, { stack: stackView(s), entries: s.entries.map(entryView) });
        return;
      }
      if (!canWrite) {
        respond(res, 403, { error: 'Requires scope: practice:write' });
        return;
      }
      if (s === undefined) {
        respond(res, 404, { error: 'Stack not found', code: 'E_STACK_NOT_FOUND' });
        return;
      }
      if (req.method === 'PATCH') {
        if (body.status !== 'open' && body.status !== 'closed') {
          respond(res, 422, { error: 'status must be open or closed' });
          return;
        }
        s.status = body.status;
        if (body.status === 'closed') s.closedAt = TS;
        respond(res, 200, stackView(s));
        return;
      }
      if (req.method === 'DELETE') {
        stacks = stacks.filter((x) => x !== s);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const entriesMatch = /^\/api\/v1\/stacks\/([^/]+)\/entries$/.exec(p);
    if (entriesMatch && req.method === 'POST') {
      if (!canWrite) {
        respond(res, 403, { error: 'Requires scope: practice:write' });
        return;
      }
      const name = decodeURIComponent(entriesMatch[1]!).trim();
      const s = findStack(name);
      if (s === undefined) {
        respond(res, 404, { error: 'Stack not found', code: 'E_STACK_NOT_FOUND' });
        return;
      }
      if (s.status !== 'open') {
        respond(res, 422, { error: 'This stack is closed; reopen it to add entries', code: 'E_STACK_CLOSED' });
        return;
      }
      const entryImages = Array.isArray(body.images) ? (body.images as string[]) : [];
      if (!entryWriteOk(body, entryImages)) {
        respond(res, 422, { error: 'Entry body must be non-empty and at most 32KB', code: 'E_ENTRY_BODY' });
        return;
      }
      const content = body.body as string;
      // 存储额度：正文带约定的记号时回 429（used/limit 是字节，1GB 打满）
      if (content.includes('STORAGE-QUOTA-PLEASE')) {
        respond(res, 429, {
          error: 'storage quota exceeded',
          code: 'E_STORAGE_QUOTA',
          used: 1073741824,
          limit: 1073741824,
        });
        return;
      }
      if (recordCount >= 300) {
        respond(res, 429, { error: 'Daily entry limit reached (300); retry tomorrow', code: 'E_ENTRY_QUOTA' });
        return;
      }
      recordCount++;
      const seq = Math.max(0, ...s.entries.map((e) => e.seq)) + 1;
      const created = mkEntry(seq, content, TS, entryImages);
      s.entries.push(created);
      respond(res, 201, entryView(created));
      return;
    }

    const entryMatch = /^\/api\/v1\/stacks\/([^/]+)\/entries\/([^/]+)$/.exec(p);
    if (entryMatch) {
      if (!canWrite) {
        respond(res, 403, { error: 'Requires scope: practice:write' });
        return;
      }
      const name = decodeURIComponent(entryMatch[1]!).trim();
      const entryId = decodeURIComponent(entryMatch[2]!);
      const s = findStack(name);
      if (s === undefined) {
        respond(res, 404, { error: 'Stack not found', code: 'E_STACK_NOT_FOUND' });
        return;
      }
      const idx = s.entries.findIndex((e) => e.id === entryId);
      if (req.method === 'PATCH') {
        // closed 的栈不可编辑（照 hub updateEntry）
        if (s.status !== 'open') {
          respond(res, 422, { error: 'This stack is closed; reopen it to add entries', code: 'E_STACK_CLOSED' });
          return;
        }
        if (idx === -1) {
          respond(res, 404, { error: 'Entry not found', code: 'E_ENTRY_NOT_FOUND' });
          return;
        }
        // 省略 images = 图片不动；给了就整体替换（照 hub v0.2.42）
        const nextImages =
          body.images === undefined
            ? s.entries[idx]!.images
            : Array.isArray(body.images)
              ? (body.images as string[])
              : [];
        if (!entryWriteOk(body, nextImages)) {
          respond(res, 422, { error: 'Entry body must be non-empty and at most 32KB', code: 'E_ENTRY_BODY' });
          return;
        }
        const content = body.body as string;
        s.entries[idx] = { ...s.entries[idx]!, body: content, images: nextImages };
        respond(res, 200, entryView(s.entries[idx]!));
        return;
      }
      if (req.method === 'DELETE') {
        // 删条目 closed 的栈也允许（照 hub deleteEntry）
        if (idx === -1) {
          respond(res, 404, { error: 'Entry not found', code: 'E_ENTRY_NOT_FOUND' });
          return;
        }
        s.entries.splice(idx, 1);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // PUT /api/v1/blobs/{hash}：sha256 全形、字节落 mock（不校验内容，幂等 200）
    const blobMatch = /^\/api\/v1\/blobs\/([^/]+)$/.exec(p);
    if (blobMatch && req.method === 'PUT') {
      if (!canWrite) {
        respond(res, 403, { error: 'Requires scope: practice:write' });
        return;
      }
      const hash = decodeURIComponent(blobMatch[1]!);
      if (!/^sha256:[0-9a-f]{64}$/.test(hash)) {
        respond(res, 400, { error: 'hash must be a sha256: prefixed 64-char hex', code: 'E_HASH_FORMAT' });
        return;
      }
      respond(res, 200, { stored: true, hash });
      return;
    }

    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.close();
});

// mock 状态每个测试前重置（requests 也一起清——「零请求」断言才可靠）
beforeEach(() => {
  resetHub();
});

/** mock hub + 已登录凭据的配置家；token 可覆盖（mock-scopeless=只有读、mock-expired=401），
 *  anonymous=true 时只配 remote 不写凭据 */
async function hubHome(opts: { anonymous?: boolean; scope?: string; token?: string } = {}): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  const rs = await pop(dir, ['remote', 'set', baseUrl]);
  if (rs.code !== 0) throw new Error(`remote set failed: ${rs.stderr}`);
  const scope = opts.scope ?? 'practice:read practice:write practice:delete';
  if (opts.anonymous !== true) {
    fs.writeFileSync(
      path.join(dir, 'practi.auth.json'),
      JSON.stringify({
        schema: 1,
        client_id: 'mock-client',
        resource: `${baseUrl}/cli`,
        scope,
        client_name: 'practi cli',
        access_token: opts.token ?? (scope.split(/\s+/).includes('practice:delete') ? 'mock-access' : 'mock-limited'),
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      }),
    );
  }
  return dir;
}

/** 临时正文/图片文件 */
function tempFile(dir: string, name: string, content: string | Buffer): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('practi stack ls', () => {
  it('默认两段：open: 在前、closed: 在后，每行 name/entries/last，无条目省略 last', async () => {
    seedLs();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'ls']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe(
      [
        'open:',
        'tea-log  1 entries  last 2026-12-01',
        'rust-notes  2 entries  last 2026-12-01',
        'empty-stack  0 entries',
        'closed:',
        'archived  3 entries  last 2026-11-24',
        'old-thing  1 entries  last 2026-11-19',
      ].join('\n') + '\n'
    );
  });

  it('--open 只出 open 段；--closed 只出 closed 段', async () => {
    seedLs();
    const home = await hubHome();
    const openOnly = await pop(home, ['stack', 'ls', '--open']);
    expect(openOnly.code).toBe(0);
    expect(openOnly.stdout).toBe(
      ['open:', 'tea-log  1 entries  last 2026-12-01', 'rust-notes  2 entries  last 2026-12-01', 'empty-stack  0 entries'].join('\n') + '\n'
    );
    const closedOnly = await pop(home, ['stack', 'ls', '--closed']);
    expect(closedOnly.code).toBe(0);
    expect(closedOnly.stdout).toBe(
      ['closed:', 'archived  3 entries  last 2026-11-24', 'old-thing  1 entries  last 2026-11-19'].join('\n') + '\n'
    );
  });

  it('--json：{ open, closed } 两键，每栈恰 id/name/status/entryCount/lastEntryAt', async () => {
    seedLs();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'ls', '--json']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      open: { id: string; name: string; status: string; entryCount: number; lastEntryAt: string | null }[];
      closed: unknown[];
    };
    expect(parsed.open).toEqual([
      { id: 'stack-1', name: 'tea-log', status: 'open', entryCount: 1, lastEntryAt: '2026-12-01T12:00:00.000Z' },
      { id: 'stack-2', name: 'rust-notes', status: 'open', entryCount: 2, lastEntryAt: '2026-12-01T10:00:00.000Z' },
      { id: 'stack-3', name: 'empty-stack', status: 'open', entryCount: 0, lastEntryAt: null },
    ]);
    expect(parsed.closed).toEqual([
      { id: 'stack-4', name: 'archived', status: 'closed', entryCount: 3, lastEntryAt: '2026-11-24T09:00:00.000Z' },
      { id: 'stack-5', name: 'old-thing', status: 'closed', entryCount: 1, lastEntryAt: '2026-11-19T09:00:00.000Z' },
    ]);
    expect(Object.keys(parsed.open[0]!).sort()).toEqual(['entryCount', 'id', 'lastEntryAt', 'name', 'status']);
  });

  it('--json --closed：只出 closed 键', async () => {
    seedLs();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'ls', '--json', '--closed']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      closed: [
        { id: 'stack-4', name: 'archived', status: 'closed', entryCount: 3, lastEntryAt: '2026-11-24T09:00:00.000Z' },
        { id: 'stack-5', name: 'old-thing', status: 'closed', entryCount: 1, lastEntryAt: '2026-11-19T09:00:00.000Z' },
      ],
    });
  });

  it('空：一行空态指向 stack new；--open 空但还有 closed 栈：no open stacks', async () => {
    fresh();
    const home = await hubHome();
    const empty = await pop(home, ['stack', 'ls']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe('no learning stacks yet — create one with `practi stack new <name>`\n');

    stacks.push(mkStack('done', { status: 'closed', closedAt: TS }));
    const noOpen = await pop(home, ['stack', 'ls', '--open']);
    expect(noOpen.code).toBe(0);
    expect(noOpen.stdout).toBe('no open stacks\n');
  });

  it('未登录：not logged in、零请求', async () => {
    fresh();
    const anon = await hubHome({ anonymous: true });
    const r = await pop(anon, ['stack', 'ls']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/not logged in/);
    expect(requests).toEqual([]);
  });

  it('老 hub（GET 列表 404 空体）：提示需要 practihub v0.2.40+，退出 1；new 同样', async () => {
    fresh();
    stacksUnsupported = true;
    const home = await hubHome();
    const ls = await pop(home, ['stack', 'ls']);
    expect(ls.code).toBe(1);
    expect(ls.stderr).toContain(UNSUPPORTED);
    const nw = await pop(home, ['stack', 'new', 'x']);
    expect(nw.code).toBe(1);
    expect(nw.stderr).toBe(`${UNSUPPORTED}\n`);
    stacksUnsupported = false;
  });

  it('token 无效（401 → 刷新被拒）：提示 reauth，退出 1', async () => {
    fresh();
    const home = await hubHome({ token: 'mock-expired' });
    const r = await pop(home, ['stack', 'ls']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/session expired or revoked/);
    expect(r.stderr).toMatch(/practi login --reauth/);
  });
});

describe('practi stack new', () => {
  it('新建：POST body 恰为 { name }，created stack <name>', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'new', 'tea-log']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST' && q.path === '/api/v1/stacks')!.body).toEqual({ name: 'tea-log' });
    expect(r.stdout).toBe('created stack tea-log\n');
    expect(findStack('tea-log')).toBeDefined();
  });

  it('closed 同名：hub reopen（201 reopened: true），打 reopened stack <name>，栈变回 open', async () => {
    fresh();
    stacks.push(mkStack('tea-log', { status: 'closed', closedAt: TS, entries: [mkEntry(1, 'old')] }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'new', 'tea-log']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe('reopened stack tea-log\n');
    expect(findStack('tea-log')!.status).toBe('open');
    expect(requests.some((q) => q.method === 'POST')).toBe(true);
  });

  it('open 同名：409 E_STACK_DUPLICATE → 指向 record 的提示', async () => {
    fresh();
    stacks.push(mkStack('tea-log'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'new', 'tea-log']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      'error: you already have an open stack named "tea-log" — record into it with `practi stack record tea-log`\n'
    );
  });

  it('名字带斜杠：本地拒、零请求；非法名（>50 字）：hub 422 E_STACK_NAME 的提示', async () => {
    fresh();
    const home = await hubHome();
    const slash = await pop(home, ['stack', 'new', 'a/b']);
    expect(slash.code).toBe(1);
    expect(slash.stderr).toBe('error: a stack name cannot contain slashes\n');
    expect(requests).toEqual([]);

    const long = await pop(home, ['stack', 'new', 'x'.repeat(51)]);
    expect(long.code).toBe(1);
    expect(long.stderr).toBe(
      `error: "${'x'.repeat(51)}" is not a valid stack name — 1-50 characters, no control characters or slashes\n`
    );
  });

  it('缺名字：usage 打到 stderr、退出 1', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'new']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`${STACK_USAGE}\n`);
  });

  it('建栈日限：429 E_STACK_CREATE_QUOTA 的提示', async () => {
    fresh();
    createCount = 100;
    const home = await hubHome();
    const r = await pop(home, ['stack', 'new', 'one-more']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: daily stack creation limit reached (100 a day) — retry tomorrow\n');
    expect(stacks).toEqual([]);
  });
});

describe('practi stack record', () => {
  it('正文来自位置参数文件：POST body 原样透传，recorded #1', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const bodyFile = tempFile(path.dirname(home), 'record-body.txt', 'shot on the second try\n');
    const r = await pop(home, ['stack', 'record', 'rust-notes', bodyFile]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST' && q.path === '/api/v1/stacks/rust-notes/entries')!.body).toEqual({
      body: 'shot on the second try\n',
    });
    expect(r.stdout).toBe('recorded #1 in rust-notes\n');
    expect(findStack('rust-notes')!.entries[0]!.seq).toBe(1);
  });

  it('--file <path> 同样可用；缺栈 404 的提示', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const bodyFile = tempFile(path.dirname(home), 'record-body2.txt', 'via flag');
    const ok = await pop(home, ['stack', 'record', 'rust-notes', '--file', bodyFile]);
    expect(ok.code).toBe(0);
    expect(requests.find((q) => q.method === 'POST')!.body).toEqual({ body: 'via flag' });

    const missing = await pop(home, ['stack', 'record', 'ghost', '--file', bodyFile]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe('error: stack not found — "ghost" does not exist; `practi stack ls` lists yours\n');
  });

  it('stdin 读正文（没给文件）：piped 文本成正文', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'record', 'rust-notes'], { input: 'piped note\n' });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST')!.body).toEqual({ body: 'piped note\n' });
    expect(r.stdout).toBe('recorded #1 in rust-notes\n');
  });

  it('空正文（stdin EOF / 纯空白）：本地报错退出 1、零请求', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const eof = await pop(home, ['stack', 'record', 'rust-notes']);
    expect(eof.code).toBe(1);
    expect(eof.stderr).toBe(
      'error: empty entry body — give a file, pipe text on stdin, or attach an image with --image\n'
    );
    expect(requests).toEqual([]);

    const blank = await pop(home, ['stack', 'record', 'rust-notes'], { input: '  \n\t\n' });
    expect(blank.code).toBe(1);
    expect(blank.stderr).toContain('error: empty entry body');
    expect(requests).toEqual([]);
  });

  it('超 32KB 正文：hub 422 E_ENTRY_BODY → 提示 32KB，条目未建', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const big = tempFile(path.dirname(home), 'big.txt', 'a'.repeat(33 * 1024));
    const r = await pop(home, ['stack', 'record', 'rust-notes', big]);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      'error: the entry needs text or images; the body is at most 32KB (UTF-8) and an entry has at most 9 images — shorten it or split it into another entry\n'
    );
    expect(findStack('rust-notes')!.entries).toHaveLength(0);
  });

  it('closed 栈：hub 422 E_STACK_CLOSED → 指向 reopen 的提示', async () => {
    fresh();
    stacks.push(mkStack('tea-log', { status: 'closed', closedAt: TS }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'record', 'tea-log'], { input: 'late note' });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: stack is closed — `practi stack reopen tea-log` first\n');
    expect(findStack('tea-log')!.entries).toHaveLength(0);
  });

  it('--image 可重复：每张先 PUT /api/v1/blobs/<hash>（sha256 全形、段编码），POST body 恰为 { body, images }，正文里没有 ![', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const img1 = tempFile(path.dirname(home), 'shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    const img2 = tempFile(path.dirname(home), 'second shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]));
    const h1 = sha256(fs.readFileSync(img1));
    const h2 = sha256(fs.readFileSync(img2));
    const r = await pop(home, ['stack', 'record', 'rust-notes', '--file', '-', '--image', img1, '--image', img2], {
      input: 'two screenshots\n',
    });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'PUT' && q.path === `/api/v1/blobs/${encodeURIComponent(h1)}`)).toBe(true);
    expect(requests.some((q) => q.method === 'PUT' && q.path === `/api/v1/blobs/${encodeURIComponent(h2)}`)).toBe(true);
    expect(requests.find((q) => q.method === 'POST')!.body).toEqual({ body: 'two screenshots\n', images: [h1, h2] });
    expect(r.stdout).toBe('recorded #1 in rust-notes\n');
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([h1, h2]);
  });

  it('--image 且无正文：只有图也成立，POST body 恰为 { body: \'\', images: [hash] }', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const img = tempFile(path.dirname(home), 'only.png', Buffer.from([0x01, 0x02]));
    const h = sha256(fs.readFileSync(img));
    const r = await pop(home, ['stack', 'record', 'rust-notes', '--image', img]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST')!.body).toEqual({ body: '', images: [h] });
    expect(r.stdout).toBe('recorded #1 in rust-notes\n');
    expect(findStack('rust-notes')!.entries[0]!.body).toBe('');
  });

  it('图片读不了：cannot read 提示、零请求', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'record', 'rust-notes', '--image', 'no-such-file.png'], { input: 'text' });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^error: cannot read image no-such-file\.png \(/);
    expect(requests).toEqual([]);
  });

  it('存储额度：429 E_STORAGE_QUOTA 把 used/limit 换算成 MB 放进提示', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'record', 'rust-notes'], { input: 'STORAGE-QUOTA-PLEASE' });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      'error: storage quota reached — 1024.0 MB of 1024.0 MB used — delete entries or stacks (their attachments free up with them) and retry\n'
    );
    expect(findStack('rust-notes')!.entries).toHaveLength(0);
  });

  it('记录日限：429 E_ENTRY_QUOTA 的提示', async () => {
    fresh();
    stacks.push(mkStack('rust-notes'));
    recordCount = 300;
    const home = await hubHome();
    const r = await pop(home, ['stack', 'record', 'rust-notes'], { input: 'one too many' });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: daily entry limit reached (300 records a day) — retry tomorrow\n');
  });
});

describe('practi stack show', () => {
  it('文本：# 头一行 + ## #N — 时间 + 正文原样，条目间空行', async () => {
    fresh();
    stacks.push(
      mkStack('rust-notes', {
        entries: [
          mkEntry(1, 'started the book', '2026-11-30T04:30:00.000Z'),
          mkEntry(2, 'borrowing works\nno more lifetimes', '2026-12-01T08:15:00.000Z'),
        ],
      })
    );
    const home = await hubHome();
    const r = await pop(home, ['stack', 'show', 'rust-notes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe(
      [
        '# rust-notes  (open, 2 entries)',
        '',
        '## #1 — 2026-11-30 04:30',
        'started the book',
        '',
        '## #2 — 2026-12-01 08:15',
        'borrowing works',
        'no more lifetimes',
      ].join('\n') + '\n'
    );
  });

  it('空栈：头一行 + 指向 record 的空态', async () => {
    fresh();
    stacks.push(mkStack('fresh-one'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'show', 'fresh-one']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      '# fresh-one  (open, 0 entries)\n\n(no entries yet — `practi stack record fresh-one` adds the first one)\n'
    );
  });

  it('--json：{ stack, entries } 原样（seq 正序、字段齐全）', async () => {
    fresh();
    stacks.push(
      mkStack('rust-notes', {
        status: 'closed',
        closedAt: TS,
        entries: [mkEntry(1, 'one', '2026-11-30T04:30:00.000Z'), mkEntry(2, 'two', TS)],
      })
    );
    const home = await hubHome();
    const r = await pop(home, ['stack', 'show', 'rust-notes', '--json']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      stack: {
        id: 'stack-1',
        name: 'rust-notes',
        status: 'closed',
        closedAt: TS,
        entryCount: 2,
        lastEntryAt: TS,
        createdAt: TS,
        updatedAt: TS,
      },
      entries: [
        { id: 'entry-1', seq: 1, body: 'one', images: [], createdAt: '2026-11-30T04:30:00.000Z', updatedAt: TS },
        { id: 'entry-2', seq: 2, body: 'two', images: [], createdAt: TS, updatedAt: TS },
      ],
    });
  });

  it('条目带 images：正文之后出 images (N) 行（正文为空则不出正文行）；--json 的 entries 带 images', async () => {
    fresh();
    const h1 = `sha256:${'a'.repeat(64)}`;
    const h2 = `sha256:${'b'.repeat(64)}`;
    const h3 = `sha256:${'c'.repeat(64)}`;
    const short = (h: string): string => `${h.slice(0, 'sha256:'.length + 12)}…`;
    stacks.push(
      mkStack('rust-notes', {
        entries: [mkEntry(1, 'with picture', '2026-11-30T04:30:00.000Z', [h1]), mkEntry(2, '', TS, [h2, h3])],
      })
    );
    const home = await hubHome();
    const r = await pop(home, ['stack', 'show', 'rust-notes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe(
      [
        '# rust-notes  (open, 2 entries)',
        '',
        '## #1 — 2026-11-30 04:30',
        'with picture',
        `images (1): ${short(h1)}`,
        '',
        '## #2 — 2026-12-01 00:00',
        `images (2): ${short(h2)} ${short(h3)}`,
      ].join('\n') + '\n'
    );

    const json = await pop(home, ['stack', 'show', 'rust-notes', '--json']);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as { entries: { body: string; images: string[] }[] };
    expect(parsed.entries.map((e) => e.images)).toEqual([[h1], [h2, h3]]);
    expect(parsed.entries.map((e) => e.body)).toEqual(['with picture', '']);
  });

  it('旧版 hub 的条目没有 images 键：不出 images 行、不报错', async () => {
    fresh();
    omitEntryImages = true;
    stacks.push(mkStack('rust-notes', { entries: [mkEntry(1, 'plain text')] }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'show', 'rust-notes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe(
      ['# rust-notes  (open, 1 entries)', '', '## #1 — 2026-12-01 00:00', 'plain text'].join('\n') + '\n'
    );
    expect(r.stdout).not.toContain('images (');
  });

  it('不存在的栈与中文栈名：路径段百分号编码', async () => {
    fresh();
    stacks.push(mkStack('周末笔记', { entries: [mkEntry(1, '第一条', TS)] }));
    const home = await hubHome();
    const missing = await pop(home, ['stack', 'show', 'ghost']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe('error: stack not found — "ghost" does not exist; `practi stack ls` lists yours\n');

    const cn = await pop(home, ['stack', 'show', '周末笔记']);
    expect(cn.code).toBe(0);
    expect(requests.some((q) => q.method === 'GET' && q.path === `/api/v1/stacks/${encodeURIComponent('周末笔记')}`)).toBe(true);
    expect(cn.stdout).toContain('# 周末笔记  (open, 1 entries)');
  });
});

describe('practi stack edit', () => {
  function seedTwo(): void {
    stacks.push(
      mkStack('rust-notes', {
        entries: [mkEntry(1, 'first draft'), mkEntry(2, 'second draft', '2026-12-01T08:15:00.000Z')],
      })
    );
  }

  it('#N 定位（先 GET 全视图）→ PATCH 正文；updated #N', async () => {
    fresh();
    seedTwo();
    const home = await hubHome();
    const newBody = tempFile(path.dirname(home), 'edit-body.txt', 'rewritten second entry');
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#2', newBody]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const entryId = findStack('rust-notes')!.entries[1]!.id;
    expect(requests.some((q) => q.method === 'PATCH' && q.path === `/api/v1/stacks/rust-notes/entries/${entryId}`)).toBe(true);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ body: 'rewritten second entry' });
    expect(r.stdout).toBe('updated #2 in rust-notes\n');
    expect(findStack('rust-notes')!.entries[1]!.body).toBe('rewritten second entry');
  });

  it('没给文件：stdin 读正文', async () => {
    fresh();
    seedTwo();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#1'], { input: 'piped rewrite\n' });
    expect(r.code).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ body: 'piped rewrite\n' });
    expect(r.stdout).toBe('updated #1 in rust-notes\n');
  });

  it('#N 超出：no entry #N 的提示（带 show 指引）、零 PATCH；不是 #N 的参数也拦', async () => {
    fresh();
    seedTwo();
    const home = await hubHome();
    const bodyFile = tempFile(path.dirname(home), 'edit-body.txt', 'whatever');
    const missing = await pop(home, ['stack', 'edit', 'rust-notes', '#9', bodyFile]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe('error: no entry #9 in rust-notes — see `practi stack show rust-notes`\n');
    const badArg = await pop(home, ['stack', 'edit', 'rust-notes', '2', bodyFile]);
    expect(badArg.code).toBe(1);
    expect(badArg.stderr).toBe('error: edit takes an entry number like #3 — see `practi stack show rust-notes`\n');
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(0);
  });

  it('空正文（stdin EOF）：本地报错、零 PATCH', async () => {
    fresh();
    seedTwo();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#1']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: empty entry body — give a file or pipe the new body on stdin\n');
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(0);
  });

  it('--image 追加：GET 全视图 → PUT 新图 → PATCH 恰为 { body, images: [原有, 新] }（原有图不重传）；与原有重复的 hash 去重', async () => {
    fresh();
    const hExisting = `sha256:${'1'.repeat(64)}`;
    stacks.push(
      mkStack('rust-notes', {
        entries: [mkEntry(1, 'draft with picture', TS, [hExisting]), mkEntry(2, 'second draft')],
      })
    );
    const home = await hubHome();
    const newBody = tempFile(path.dirname(home), 'edit-body.txt', 'rewritten with a second picture');
    const img = tempFile(path.dirname(home), 'extra.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09]));
    const hNew = sha256(fs.readFileSync(img));
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#1', newBody, '--image', img]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const entryId = findStack('rust-notes')!.entries[0]!.id;
    expect(requests.some((q) => q.method === 'PATCH' && q.path === `/api/v1/stacks/rust-notes/entries/${entryId}`)).toBe(true);
    // 只 PUT 新图这一次（原有图没有再给文件，不重传）
    expect(requests.filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual([
      `/api/v1/blobs/${encodeURIComponent(hNew)}`,
    ]);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({
      body: 'rewritten with a second picture',
      images: [hExisting, hNew],
    });
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([hExisting, hNew]);

    // 同一张图再给一次（hash 与已有重复）：字节仍会 PUT（hub 幂等），PATCH images 里只一份
    const newBody2 = tempFile(path.dirname(home), 'edit-body2.txt', 'again');
    const r2 = await pop(home, ['stack', 'edit', 'rust-notes', '#1', newBody2, '--image', img]);
    expect(r2.code).toBe(0);
    expect(requests.filter((q) => q.method === 'PUT').map((q) => q.path)).toEqual([
      `/api/v1/blobs/${encodeURIComponent(hNew)}`,
      `/api/v1/blobs/${encodeURIComponent(hNew)}`,
    ]);
    const patches = requests.filter((q) => q.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1]!.body).toEqual({ body: 'again', images: [hExisting, hNew] });
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([hExisting, hNew]);
  });

  it('--clear-images：PATCH 恰为 { body, images: [] }，零 PUT', async () => {
    fresh();
    const h1 = `sha256:${'2'.repeat(64)}`;
    stacks.push(mkStack('rust-notes', { entries: [mkEntry(1, 'with picture', TS, [h1])] }));
    const home = await hubHome();
    const newBody = tempFile(path.dirname(home), 'edit-body.txt', 'picture removed');
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#1', newBody, '--clear-images']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.filter((q) => q.method === 'PUT')).toHaveLength(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ body: 'picture removed', images: [] });
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([]);
  });

  it('--clear-images --image：先清后加，PATCH images 恰为 [新图]', async () => {
    fresh();
    const h1 = `sha256:${'3'.repeat(64)}`;
    stacks.push(mkStack('rust-notes', { entries: [mkEntry(1, 'with picture', TS, [h1])] }));
    const home = await hubHome();
    const newBody = tempFile(path.dirname(home), 'edit-body.txt', 'swap the picture');
    const img = tempFile(path.dirname(home), 'replacement.png', Buffer.from([0x21, 0x22]));
    const hNew = sha256(fs.readFileSync(img));
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#1', newBody, '--clear-images', '--image', img]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ body: 'swap the picture', images: [hNew] });
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([hNew]);
  });

  it('正文清空但条目有图：允许，PATCH 恰为 { body: \'\' }（不带 images 键）；正文清空且无图：本地报错、零 PATCH', async () => {
    fresh();
    const h1 = `sha256:${'4'.repeat(64)}`;
    stacks.push(
      mkStack('rust-notes', {
        entries: [mkEntry(1, 'with picture', TS, [h1]), mkEntry(2, 'text only')],
      })
    );
    const home = await hubHome();
    const withPic = await pop(home, ['stack', 'edit', 'rust-notes', '#1']);
    expect(withPic.code, `stdout=${withPic.stdout} stderr=${withPic.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ body: '' });
    expect(findStack('rust-notes')!.entries[0]!.images).toEqual([h1]);

    const noPic = await pop(home, ['stack', 'edit', 'rust-notes', '#2']);
    expect(noPic.code).toBe(1);
    expect(noPic.stderr).toBe('error: empty entry body — give a file or pipe the new body on stdin\n');
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(1);
  });

  it('#N 不存在且带 --image：不 PUT、零 PATCH（GET 有发是允许的）', async () => {
    fresh();
    stacks.push(mkStack('rust-notes', { entries: [mkEntry(1, 'a')] }));
    const home = await hubHome();
    const img = tempFile(path.dirname(home), 'ghost.png', Buffer.from([0x31, 0x32]));
    const newBody = tempFile(path.dirname(home), 'edit-body.txt', 'whatever');
    const r = await pop(home, ['stack', 'edit', 'rust-notes', '#9', newBody, '--image', img]);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: no entry #9 in rust-notes — see `practi stack show rust-notes`\n');
    expect(requests.filter((q) => q.method === 'PUT')).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(0);
    expect(requests.some((q) => q.method === 'GET')).toBe(true);
  });
});

describe('practi stack rm-entry', () => {
  it('按 #N 删：DELETE 路径带条目 id，deleted #N；seq 不回收——再 record 接着 max+1', async () => {
    fresh();
    stacks.push(
      mkStack('rust-notes', {
        entries: [mkEntry(1, 'a'), mkEntry(2, 'b'), mkEntry(3, 'c')],
      })
    );
    const home = await hubHome();
    const removedId = findStack('rust-notes')!.entries[1]!.id;
    const r = await pop(home, ['stack', 'rm-entry', 'rust-notes', '#2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === `/api/v1/stacks/rust-notes/entries/${removedId}`)).toBe(
      true
    );
    expect(r.stdout).toBe('deleted #2 from rust-notes\n');
    expect(findStack('rust-notes')!.entries.map((e) => e.seq)).toEqual([1, 3]);

    const again = await pop(home, ['stack', 'record', 'rust-notes'], { input: 'fourth' });
    expect(again.code).toBe(0);
    expect(findStack('rust-notes')!.entries.map((e) => e.seq)).toEqual([1, 3, 4]);

    const shown = await pop(home, ['stack', 'show', 'rust-notes']);
    expect(shown.stdout).toContain('## #4 — 2026-12-01 00:00');
    expect(shown.stdout).not.toContain('## #2');
  });

  it('#N 不存在：no entry #N 的提示、零请求', async () => {
    fresh();
    stacks.push(mkStack('rust-notes', { entries: [mkEntry(1, 'a')] }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'rm-entry', 'rust-notes', '#5']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: no entry #5 in rust-notes — see `practi stack show rust-notes`\n');
    expect(requests.filter((q) => q.method === 'DELETE')).toHaveLength(0);
  });
});

describe('practi stack close / reopen', () => {
  it('close：PATCH body { status: closed }，closed <name>，mock 里变 closed', async () => {
    fresh();
    stacks.push(mkStack('tea-log'));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'close', 'tea-log']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ status: 'closed' });
    expect(r.stdout).toBe('closed tea-log\n');
    expect(findStack('tea-log')!.status).toBe('closed');
  });

  it('reopen：PATCH body { status: open }，reopened <name>', async () => {
    fresh();
    stacks.push(mkStack('tea-log', { status: 'closed', closedAt: TS }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'reopen', 'tea-log']);
    expect(r.code).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ status: 'open' });
    expect(r.stdout).toBe('reopened tea-log\n');
    expect(findStack('tea-log')!.status).toBe('open');
  });

  it('close 不存在的栈：PATCH 先发（close 不预读），hub 404 换成 stack not found 的提示', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'close', 'ghost']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: stack not found — "ghost" does not exist; `practi stack ls` lists yours\n');
    const patches = requests.filter((q) => q.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body).toEqual({ status: 'closed' });
  });
});

describe('practi stack rm', () => {
  it('没 --yes：refusing to delete without --yes、退出 1、零请求', async () => {
    fresh();
    stacks.push(mkStack('tea-log', { entries: [mkEntry(1, 'a')] }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'rm', 'tea-log']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('refusing to delete without --yes\n');
    expect(requests).toEqual([]);
  });

  it('--yes：GET 全视图拿条目数 → DELETE，deleted stack <name> (with N entries)', async () => {
    fresh();
    stacks.push(mkStack('tea-log', { entries: [mkEntry(1, 'a'), mkEntry(2, 'b')] }));
    const home = await hubHome();
    const r = await pop(home, ['stack', 'rm', 'tea-log', '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/v1/stacks/tea-log')).toBe(true);
    expect(r.stdout).toBe('deleted stack tea-log (with 2 entries)\n');
    expect(findStack('tea-log')).toBeUndefined();
  });

  it('删不存在的栈：stack not found 的提示', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['stack', 'rm', 'ghost', '--yes']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: stack not found — "ghost" does not exist; `practi stack ls` lists yours\n');
  });
});

describe('学习栈的 scope（practice:write）', () => {
  it('scope 不含 practice:write：本地预检的提示、零请求', async () => {
    fresh();
    const home = await hubHome({ scope: 'practice:read' });
    const r = await pop(home, ['stack', 'new', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      'error: this login has no `practice:write` scope — run `practi login --reauth` and tick the write scope\n'
    );
    expect(requests).toEqual([]);
  });

  it('hub 真回 403 无 code（token 只有读、scope 字段谎报 write）：scope 提示', async () => {
    fresh();
    const home = await hubHome({ token: 'mock-scopeless' });
    const r = await pop(home, ['stack', 'new', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      'error: this login lacks the `practice:write` scope learning stacks need — run `practi login --reauth` and tick the write scope\n'
    );
    expect(requests.some((q) => q.method === 'POST')).toBe(true);
    expect(requests.some((q) => q.method === 'POST' && q.path === '/api/v1/stacks')).toBe(true);
  });
});

describe('practi stack：usage 面', () => {
  it('子命令不认识 / 什么都没给：stderr 是 usage、退出 1', async () => {
    fresh();
    const home = await hubHome();
    const unknown = await pop(home, ['stack', 'bogus']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toBe(`${STACK_USAGE}\n`);

    const bare = await pop(home, ['stack']);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toBe(`${STACK_USAGE}\n`);
  });

  it('--help：stdout 是 usage、退出 0', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['stack', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${STACK_USAGE}\n`);
  });
});
