import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';
import { parseHubRef } from '../src/cmd/collection.js';
// mock 的实践集名校验与真 hub 同源：@arshdelight/pop-sdk/names（2026-12-14 命名放开，
// 1-40 码点、任何语言的文字与数字＋组合符号，中段 -_）
import { INSTANCE_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';

/**
 * collection 命令组（mock hub 集成，2026-11-29；2026-12-07 起输出契约化）：
 * - ls/new/show/set/delete/add/remove/move 八种 action 的请求体、JSON 输出与错误对象
 * - mock 照 hub 侧事实实现全部校验：Bearer 401、实践集名正则、50 个上限、同人撞名、
 *   读单个的可见性（别人的私密与不存在同一个 404 带码）、改与删仅 owner、
 *   practice:delete scope（mock-limited token → 403 无 code）、收藏四错（找不到/他人私密
 *   同 404、fork 自己 422、重复 409、200 上限 403）、调序排列校验、移除 404 E_NOT_FOUND
 * - 开关：unsupported（GET 单个回 405 空体）、bad- 前缀名 → E_NAME_REJECTED、
 *   描述 rude → E_CONTENT_REJECTED
 * 全部走 127.0.0.1，不碰真实网络。stdout 恰一个 JSON 值（成功=映射/hub 应答原样，
 * 失败=错误对象）；提示与空态走 stderr。
 */

const ME = 'tester';
const TS = '2026-11-29T00:00:00.000Z';
/** mock 的实践集名判定（与真 hub 同源）：@arshdelight/pop-sdk/names，1-40 码点 */
const nameOk = (name: string): boolean => validateNameInput(name, { maxLength: INSTANCE_NAME_MAX }).ok;
const H1 = `sha256:${'a'.repeat(64)}`;
const H2 = `sha256:${'b'.repeat(64)}`;
const H3 = `sha256:${'c'.repeat(64)}`;
const H4 = `sha256:${'d'.repeat(64)}`;

interface MockItemInstance {
  owner: string;
  name: string;
  ref: string;
  visibility: string;
  is_fork: boolean;
  mirror_on: boolean;
  head_hash: string | null;
}

interface MockItem {
  id: string;
  /** hub 的原始 position：加入时取最大值加一、调序后重排成 1..n、删除后不重排（留空档） */
  position: number;
  instance: MockItemInstance | null;
  added_at: string;
}

interface MockCollection {
  id: string;
  name: string;
  owner: string;
  description: string | null;
  visibility: string;
  items: MockItem[];
  created_at: string;
  updated_at: string;
}

interface MockPractice {
  owner: string;
  name: string;
  visibility: string;
}

function inst(
  owner: string,
  name: string,
  opts: Partial<{ ref: string; visibility: string; is_fork: boolean; mirror_on: boolean; head_hash: string | null }> = {}
): MockItemInstance {
  return {
    owner,
    name,
    ref: opts.ref ?? `${owner}/${name}`,
    visibility: opts.visibility ?? 'PUBLIC',
    is_fork: opts.is_fork ?? false,
    mirror_on: opts.mirror_on ?? false,
    head_hash: opts.head_hash === undefined ? H1 : opts.head_hash,
  };
}

function item(id: string, instance: MockItemInstance | null): MockItem {
  return { id, position: 0, instance, added_at: TS };
}

/** 照 hub：新条目排在末尾（最大 position 加一） */
function appendItem(c: MockCollection, it: MockItem): void {
  it.position = Math.max(0, ...c.items.map((x) => x.position)) + 1;
  c.items.push(it);
}

let server: http.Server;
let baseUrl: string;

/* ── mock 状态（每个测试 fresh() 重置） ── */
let practices: MockPractice[];
let collections: MockCollection[];
/** 收到的全部请求（方法、路径、body）——「零请求」断言用 */
let requests: { method: string; path: string; body?: Record<string, unknown> }[];
let unsupported: boolean;
/** 一次性失败：下一次 PUT items 回 E_COLLECTION_ITEMS_CHANGED（尽管排列本身合法） */
let failNextPutItems: boolean;
/** GET /api/v1/users/:username/collections（hub v0.2.34 起，匿名可读）的两个开关 */
let accountKnown: boolean;
/** true = 旧版 hub：没有这条路由，回 404 的 HTML 页面 */
let accountCollectionsUnsupported: boolean;
/** users/collections 端点每次调用是否带了 Authorization（公开面必须匿名） */
let accountAuthed: boolean[];
let colSeq: number;
let itemSeq: number;

function resetHub(): void {
  practices = [];
  collections = [];
  requests = [];
  unsupported = false;
  failNextPutItems = false;
  accountKnown = true;
  accountCollectionsUnsupported = false;
  accountAuthed = [];
  colSeq = 0;
  itemSeq = 0;
}

function col(
  name: string,
  opts: { owner?: string; description?: string | null; visibility?: string; items?: MockItem[] } = {}
): MockCollection {
  const made: MockCollection = {
    id: `col-${++colSeq}`,
    name,
    owner: opts.owner ?? ME,
    description: opts.description ?? null,
    visibility: opts.visibility ?? 'PRIVATE',
    items: opts.items ?? [],
    created_at: TS,
    updated_at: TS,
  };
  made.items.forEach((it, i) => {
    it.position = i + 1;
  });
  return made;
}

/** 标准舞台：alice 公开实践×3 + 私密×1、tester 自己×2；tester 实践集×4
 *  （「周末计划」5 条目含 mirror/fork/private/unavailable 各形态）+ alice 公开/私密各一 */
function seedStandard(): void {
  practices.push(
    { owner: 'alice', name: 'pan-seared-steak', visibility: 'PUBLIC' },
    { owner: 'alice', name: 'daily-backup', visibility: 'PUBLIC' },
    { owner: 'alice', name: 'sourdough', visibility: 'PUBLIC' },
    { owner: 'alice', name: 'hidden-draft', visibility: 'PRIVATE' },
    { owner: ME, name: 'my-notes', visibility: 'PUBLIC' },
    { owner: ME, name: 'weekend-log', visibility: 'PRIVATE' },
  );
  collections.push(
    col('周末计划', {
      description: '收藏别人的好实践',
      items: [
        item(`item-${++itemSeq}`, inst('liz', 'pan-seared-steak', { head_hash: H1 })),
        item(`item-${++itemSeq}`, inst('alice', 'daily-backup', { mirror_on: true, head_hash: H2 })),
        item(`item-${++itemSeq}`, null),
        item(`item-${++itemSeq}`, inst('bob', 'quiet-notes', { visibility: 'PRIVATE', mirror_on: true, head_hash: H3 })),
        item(`item-${++itemSeq}`, inst(ME, 'deploy-fork', { is_fork: true, head_hash: H4 })),
      ],
    }),
    col('empty'),
    col('reading-list', { description: 'to read later', visibility: 'PUBLIC' }),
    col('c1', { visibility: 'PUBLIC' }),
    col('reads', { owner: 'alice', description: 'to read later', visibility: 'PUBLIC' }),
    col('secret', { owner: 'alice' }),
  );
}

function fresh(): void {
  resetHub();
  seedStandard();
}

function findCollection(owner: string, name: string): MockCollection | undefined {
  return collections.find((c) => c.owner === owner && c.name === name);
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

function listRow(c: MockCollection): Record<string, unknown> {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    visibility: c.visibility,
    item_count: c.items.length,
    updated_at: c.updated_at,
  };
}

function viewBody(c: MockCollection): Record<string, unknown> {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    visibility: c.visibility,
    owner: { account: c.owner, displayName: null, avatar_url: null },
    mine: c.owner === ME,
    items: c.items.map((it) => ({ id: it.id, position: it.position, instance: it.instance, added_at: it.added_at })),
    created_at: c.created_at,
    updated_at: c.updated_at,
  };
}

beforeAll(async () => {
  fresh();
  const port = await freePort();
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    let body: Record<string, unknown> = {};
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    requests.push({ method: req.method ?? '', path: p, ...(req.method === 'GET' || req.method === 'DELETE' ? {} : { body }) });
    const accountColsMatch = /^\/api\/v1\/users\/([^/]+)\/collections$/.exec(p);
    if (accountColsMatch && req.method === 'GET') {
      // GET /api/v1/users/:username/collections（hub v0.2.34 起，匿名可读——放在 401 拦截之前）：
      // 本人=全部含私密，他人=只有公开的
      accountAuthed.push(auth.startsWith('Bearer mock-'));
      const owner = decodeURIComponent(accountColsMatch[1]!);
      if (!accountKnown) {
        respond(res, 404, { error: 'User not found' });
        return;
      }
      if (accountCollectionsUnsupported) {
        // 旧版 hub：没有这条路由——404 的 HTML 页面（应答体不是 JSON）
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<html>Not found</html>');
        return;
      }
      const rows = collections
        .filter((c) => c.owner === owner && (owner === ME || c.visibility === 'PUBLIC'))
        .map(listRow);
      respond(res, 200, { results: rows });
      return;
    }
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me' && req.method === 'GET') {
      respond(res, 200, { username: ME });
      return;
    }
    if (p === '/api/v1/collections' && req.method === 'GET') {
      respond(res, 200, { results: collections.filter((c) => c.owner === ME).map(listRow) });
      return;
    }
    if (p === '/api/v1/collections' && req.method === 'POST') {
      const name = typeof body.name === 'string' ? body.name : '';
      if (!nameOk(name)) {
        respond(res, 422, { error: 'invalid collection name', code: 'E_COLLECTION_NAME' });
        return;
      }
      if (name.startsWith('bad-')) {
        respond(res, 422, { error: 'name rejected by content review', code: 'E_NAME_REJECTED' });
        return;
      }
      if (body.description === 'rude') {
        respond(res, 422, { error: 'description rejected by content review', code: 'E_CONTENT_REJECTED' });
        return;
      }
      if (findCollection(ME, name) !== undefined) {
        respond(res, 409, { error: 'duplicate collection name', code: 'E_COLLECTION_DUPLICATE' });
        return;
      }
      if (collections.filter((c) => c.owner === ME).length >= 50) {
        respond(res, 403, { error: 'collection quota reached', code: 'E_COLLECTION_QUOTA' });
        return;
      }
      const created = col(name, {
        description: typeof body.description === 'string' ? body.description : null,
        visibility: body.visibility === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE',
      });
      collections.push(created);
      respond(res, 201, { id: created.id, name: created.name, visibility: created.visibility, owner: ME });
      return;
    }
    const colMatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)$/.exec(p);
    if (colMatch) {
      const owner = decodeURIComponent(colMatch[1]!);
      const name = decodeURIComponent(colMatch[2]!);
      const c = findCollection(owner, name);
      if (req.method === 'GET') {
        // 旧版 hub：没有这个端点——405 空应答体（CLI 连同无码 404 一起识别为 unsupported）
        if (unsupported) {
          res.writeHead(405, { 'content-length': 0 });
          res.end();
          return;
        }
        if (!c || (c.visibility === 'PRIVATE' && c.owner !== ME)) {
          respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
          return;
        }
        respond(res, 200, viewBody(c));
        return;
      }
      if (req.method === 'PATCH') {
        if (!c || c.owner !== ME) {
          respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
          return;
        }
        const newName = typeof body.name === 'string' ? body.name : null;
        if (newName !== null) {
          if (!nameOk(newName)) {
            respond(res, 422, { error: 'invalid collection name', code: 'E_COLLECTION_NAME' });
            return;
          }
          if (newName.startsWith('bad-')) {
            respond(res, 422, { error: 'name rejected by content review', code: 'E_NAME_REJECTED' });
            return;
          }
          if (newName !== c.name && findCollection(ME, newName) !== undefined) {
            respond(res, 409, { error: 'duplicate collection name', code: 'E_COLLECTION_DUPLICATE' });
            return;
          }
        }
        if (body.description === 'rude') {
          respond(res, 422, { error: 'description rejected by content review', code: 'E_CONTENT_REJECTED' });
          return;
        }
        if (newName !== null) c.name = newName;
        if (typeof body.description === 'string') c.description = body.description;
        if (body.visibility === 'PUBLIC' || body.visibility === 'PRIVATE' || body.visibility === 'ANONYMOUS') c.visibility = body.visibility;
        c.updated_at = TS;
        // 照 hub：PATCH 应答带改后的字段——改名后新地址在应答里（CLI 只透传应答），
        // 转匿名带三段 ref
        respond(res, 200, {
          ok: true,
          ...(newName !== null ? { name: c.name } : {}),
          ...(body.visibility === 'ANONYMOUS' ? { ref: `anonymous/${c.name}/9` } : {}),
        });
        return;
      }
      if (req.method === 'DELETE') {
        // 删实践集要 practice:delete——mock 约定 mock-limited token 就是没这个 scope（403 无 code）
        if (auth !== 'Bearer mock-access') {
          respond(res, 403, { error: 'Requires scope: practice:delete' });
          return;
        }
        if (!c || c.owner !== ME) {
          respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
          return;
        }
        collections = collections.filter((x) => x !== c);
        respond(res, 200, { ok: true });
        return;
      }
    }
    const itemsMatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)\/items$/.exec(p);
    if (itemsMatch) {
      const owner = decodeURIComponent(itemsMatch[1]!);
      const name = decodeURIComponent(itemsMatch[2]!);
      const c = findCollection(owner, name);
      if (req.method === 'POST') {
        if (!c || c.owner !== ME) {
          respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
          return;
        }
        // ref 优先于旧的 owner/name（匿名实践只有三段 ref 一种写法）
        const anonRef = typeof body.ref === 'string' ? /^anonymous\/([^/]+)\/(\d+)$/.exec(body.ref) : null;
        const pOwner = anonRef !== null ? 'anonymous' : typeof body.owner === 'string' && body.owner !== '' ? body.owner : ME;
        const pName = anonRef !== null ? anonRef[1]! : typeof body.name === 'string' ? body.name : '';
        const mode = body.mode === 'fork' || body.mode === 'mirror' ? body.mode : 'reference';
        const practice = practices.find((pr) => pr.owner === pOwner && pr.name === pName);
        // 不存在、或他人的私密实践 → 同一个 404（不区分）
        if (practice === undefined || (practice.visibility === 'PRIVATE' && practice.owner !== ME)) {
          respond(res, 404, { error: 'instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        if (mode !== 'reference' && practice.owner === ME) {
          respond(res, 422, { error: 'cannot fork/mirror your own practice', code: 'E_FORK_SELF' });
          return;
        }
        // reference 指向原实践；fork/mirror 指向收藏者名下那一份
        const target =
          mode === 'reference'
            ? { owner: practice.owner, name: practice.name }
            : { owner: ME, name: practice.name };
        if (c.items.some((it) => it.instance !== null && it.instance.owner === target.owner && it.instance.name === target.name)) {
          respond(res, 409, { error: 'already collected', code: 'E_COLLECTION_DUPLICATE_ITEM' });
          return;
        }
        if (c.items.length >= 200) {
          respond(res, 403, { error: 'item quota reached', code: 'E_COLLECTION_ITEM_QUOTA' });
          return;
        }
        if (mode !== 'reference' && practices.find((pr) => pr.owner === ME && pr.name === practice.name) === undefined) {
          practices.push({ owner: ME, name: practice.name, visibility: 'PUBLIC' });
        }
        const added = item(
          `item-${++itemSeq}`,
          inst(target.owner, target.name, {
            ref: anonRef !== null ? (body.ref as string) : undefined,
            visibility: mode === 'reference' ? practice.visibility : 'PUBLIC',
            is_fork: mode === 'fork',
            mirror_on: mode === 'mirror',
          })
        );
        appendItem(c, added);
        respond(res, 201, { id: added.id, instance: { owner: target.owner, name: target.name } });
        return;
      }
      if (req.method === 'PUT') {
        if (!c || c.owner !== ME) {
          respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
          return;
        }
        if (failNextPutItems) {
          failNextPutItems = false;
          respond(res, 409, { error: 'items changed', code: 'E_COLLECTION_ITEMS_CHANGED' });
          return;
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : null;
        const isPermutation =
          ids !== null && ids.length === c.items.length && [...ids].sort().join(',') === c.items.map((it) => it.id).sort().join(',');
        if (!isPermutation) {
          respond(res, 409, { error: 'items changed', code: 'E_COLLECTION_ITEMS_CHANGED' });
          return;
        }
        c.items.sort((a, b) => ids!.indexOf(a.id) - ids!.indexOf(b.id));
        // 照 hub：调序后 position 落成 1..n
        c.items.forEach((it, i) => {
          it.position = i + 1;
        });
        respond(res, 200, { ok: true });
        return;
      }
    }
    const itemMatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)\/items\/([^/]+)$/.exec(p);
    if (itemMatch && req.method === 'DELETE') {
      const owner = decodeURIComponent(itemMatch[1]!);
      const name = decodeURIComponent(itemMatch[2]!);
      const itemId = decodeURIComponent(itemMatch[3]!);
      const c = findCollection(owner, name);
      if (!c || c.owner !== ME) {
        respond(res, 404, { error: 'collection not found', code: 'E_COLLECTION_NOT_FOUND' });
        return;
      }
      const idx = c.items.findIndex((it) => it.id === itemId);
      if (idx === -1) {
        respond(res, 404, { error: 'item not found', code: 'E_NOT_FOUND' });
        return;
      }
      c.items.splice(idx, 1);
      respond(res, 200, { ok: true });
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

/** mock hub + 已登录凭据的配置家；scope 缺 practice:delete 时 token 用 mock-limited，
 *  anonymous=true 时只配 remote 不写凭据 */
async function hubHome(opts: { anonymous?: boolean; scope?: string } = {}): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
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
        access_token: scope.split(/\s+/).includes('practice:delete') ? 'mock-access' : 'mock-limited',
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      }),
    );
  }
  return dir;
}

const WEEKEND_ENC = encodeURIComponent('周末计划');

describe('practi collection ls', () => {
  it('自己的列表：映射成行数组（无 owner 键），恰为五键', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([
      { name: '周末计划', visibility: 'PRIVATE', description: '收藏别人的好实践', items: 5, updated: TS },
      { name: 'empty', visibility: 'PRIVATE', description: null, items: 0, updated: TS },
      { name: 'reading-list', visibility: 'PUBLIC', description: 'to read later', items: 0, updated: TS },
      { name: 'c1', visibility: 'PUBLIC', description: null, items: 0, updated: TS },
    ]);
  });

  it('空列表：stdout 是 []，空态提示走 stderr，退出 0', async () => {
    resetHub();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls']);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual([]);
    expect(r.stderr).toContain('no collections on the hub yet — create one with `practi collection new <name>`');
  });

  it('--json 兼容：传不传都一样（恰为五键的行数组）', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', '--json']);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual([
      { name: '周末计划', visibility: 'PRIVATE', description: '收藏别人的好实践', items: 5, updated: TS },
      { name: 'empty', visibility: 'PRIVATE', description: null, items: 0, updated: TS },
      { name: 'reading-list', visibility: 'PUBLIC', description: 'to read later', items: 0, updated: TS },
      { name: 'c1', visibility: 'PUBLIC', description: null, items: 0, updated: TS },
    ]);
  });

  it('未登录：退出 2、stdout 是 E_NOT_LOGGED_IN 的错误对象、stderr 没有 error: 文本、零请求', async () => {
    fresh();
    const anon = await hubHome({ anonymous: true });
    const r = await pop(anon, ['collection', 'ls']);
    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(r.stderr).not.toContain('error:');
    expect(requests).toEqual([]);
  });

  it('带账号：行带 owner、只有公开的 reads（私密 secret 不出现）；匿名请求', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([
      { owner: 'alice', name: 'reads', visibility: 'PUBLIC', description: 'to read later', items: 0, updated: TS },
    ]);
    expect(requests.some((q) => q.path === '/api/v1/users/alice/collections')).toBe(true);
    expect(accountAuthed).toEqual([false]);
  });

  it('带账号 --json 兼容：行带 owner、只有公开的', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', 'alice', '--json']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([
      { owner: 'alice', name: 'reads', visibility: 'PUBLIC', description: 'to read later', items: 0, updated: TS },
    ]);
  });

  it('该账号没有公开实践集：stdout 是 []，空态提示走 stderr，退出 0', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', 'bob']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([]);
    expect(r.stderr).toContain('bob has no public collections on the hub');
  });

  it('账号不存在：退出 1、E_NOT_FOUND、message 用现在那句 no account named', async () => {
    fresh();
    accountKnown = false;
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', 'ghost']);
    accountKnown = true;
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_NOT_FOUND');
    expect(body.error.message).toBe('no account named "ghost" on the hub');
  });

  it('旧版 hub（回 404 的 HTML 页面）：退出 1、E_HUB_UNSUPPORTED、提示需要 practihub v0.2.34+', async () => {
    fresh();
    accountCollectionsUnsupported = true;
    const home = await hubHome();
    const r = await pop(home, ['collection', 'ls', 'alice']);
    accountCollectionsUnsupported = false;
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.error.message).toContain(
      "this hub cannot list another account's collections yet — it needs practihub v0.2.34 or later"
    );
  });

  it('未登录（匿名配置家）：带账号照样能用（匿名请求）', async () => {
    fresh();
    const anon = await hubHome({ anonymous: true });
    const r = await pop(anon, ['collection', 'ls', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([
      { owner: 'alice', name: 'reads', visibility: 'PUBLIC', description: 'to read later', items: 0, updated: TS },
    ]);
    expect(accountAuthed).toEqual([false]);
  });
});

describe('practi collection new', () => {
  it('裸名：body 恰为 { name }；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'reading-list2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST' && q.path === '/api/v1/collections')!.body).toEqual({ name: 'reading-list2', alias: '' });
    expect(json(r.stdout)).toEqual({ id: expect.any(String), name: 'reading-list2', visibility: 'PRIVATE', owner: ME });
  });

  it('--description + --public：body 带两字段；应答里 visibility 是 PUBLIC', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'recipes', '--description', 'good ones', '--public']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'POST' && q.path === '/api/v1/collections')!.body).toEqual({
      name: 'recipes',
      description: 'good ones',
      visibility: 'PUBLIC',
      alias: '',
    });
    expect(json(r.stdout)).toEqual({ id: expect.any(String), name: 'recipes', visibility: 'PUBLIC', owner: ME });
  });

  it('名字带 /：退出 64、E_USAGE 带 usage、零请求', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'a/b']);
    expect(r.code).toBe(64);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_USAGE');
    expect(body.error.message).toContain('give just the name');
    expect(body.error.usage).toBe('practi collection new <name> [--description <text>] [--public] [--alias <n>] [--org <org>]');
    expect(requests).toEqual([]);
  });

  it('缺名字：退出 64、E_USAGE 带 usage', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new']);
    expect(r.code).toBe(64);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_USAGE');
    expect(body.error.usage).toBe('practi collection new <name> [--description <text>] [--public] [--alias <n>] [--org <org>]');
  });

  it('五种错误码各给规格里的提示（hint），退出码按 HTTP 状态', async () => {
    fresh();
    const home = await hubHome();

    const dup = await pop(home, ['collection', 'new', 'reading-list']);
    expect(dup.code).toBe(1);
    const dupBody = json(dup.stdout);
    expect(dupBody.error.code).toBe('E_COLLECTION_DUPLICATE');
    expect(dupBody.error.hint).toBe('you already have a collection named "reading-list"');

    for (let i = 0; i < 50; i++) collections.push(col(`list-${i}`));
    const quota = await pop(home, ['collection', 'new', 'one-more']);
    expect(quota.code).toBe(3);
    const quotaBody = json(quota.stdout);
    expect(quotaBody.error.code).toBe('E_COLLECTION_QUOTA');
    expect(quotaBody.error.hint).toBe('collection limit reached — an account can have at most 50');

    const badName = await pop(home, ['collection', 'new', 'has space']);
    expect(badName.code).toBe(1);
    const badNameBody = json(badName.stdout);
    expect(badNameBody.error.code).toBe('E_COLLECTION_NAME');
    expect(badNameBody.error.hint).toBe(
      '"has space" is not a valid collection name — 1-40 characters of any language\'s letters or digits, combining marks, hyphens or underscores (none of -_ at the ends)'
    );

    const rejected = await pop(home, ['collection', 'new', 'bad-thing']);
    expect(rejected.code).toBe(1);
    const rejectedBody = json(rejected.stdout);
    expect(rejectedBody.error.code).toBe('E_NAME_REJECTED');
    expect(rejectedBody.error.hint).toBe('the name did not pass content review — try another one');

    const rudeDesc = await pop(home, ['collection', 'new', 'ok-name', '--description', 'rude']);
    expect(rudeDesc.code).toBe(1);
    const rudeDescBody = json(rudeDesc.stdout);
    expect(rudeDescBody.error.code).toBe('E_CONTENT_REJECTED');
    expect(rudeDescBody.error.hint).toBe('the description did not pass content review — revise it and retry');
  });
});

describe('practi collection show', () => {
  it('只写名字：先 /api/auth/me 再按 tester/<名字> 取，中文路径已百分号编码', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', '周末计划']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const meIdx = requests.findIndex((q) => q.path === '/api/auth/me');
    const colIdx = requests.findIndex((q) => q.path === `/api/v1/collections/tester/${WEEKEND_ENC}`);
    expect(meIdx).toBeGreaterThanOrEqual(0);
    expect(colIdx).toBeGreaterThan(meIdx);
  });

  it('视图对象：条目摊平，不可用条目四处 null（mirror / private, mirror / fork / unavailable）', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', 'tester/周末计划']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      owner: ME,
      name: '周末计划',
      ref: 'tester/周末计划',
      visibility: 'PRIVATE',
      description: '收藏别人的好实践',
      mine: true,
      created: TS,
      updated: TS,
      items: [
        { position: 1, owner: 'liz', name: 'pan-seared-steak', ref: 'liz/pan-seared-steak', visibility: 'PUBLIC', fork: false, mirror: false, head: H1, added: TS },
        { position: 2, owner: 'alice', name: 'daily-backup', ref: 'alice/daily-backup', visibility: 'PUBLIC', fork: false, mirror: true, head: H2, added: TS },
        { position: 3, owner: null, name: null, ref: null, visibility: null, fork: false, mirror: false, head: null, added: TS },
        { position: 4, owner: 'bob', name: 'quiet-notes', ref: 'bob/quiet-notes', visibility: 'PRIVATE', fork: false, mirror: true, head: H3, added: TS },
        { position: 5, owner: ME, name: 'deploy-fork', ref: 'tester/deploy-fork', visibility: 'PUBLIC', fork: true, mirror: false, head: H4, added: TS },
      ],
    });
  });

  it('空实践集：items 是 []，退出 0', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', 'empty']);
    expect(r.code).toBe(0);
    const body = json(r.stdout);
    expect(body.name).toBe('empty');
    expect(body.items).toEqual([]);
  });

  it('--json 兼容：与不带开关同一个视图对象', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', '周末计划', '--json']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      owner: ME,
      name: '周末计划',
      ref: 'tester/周末计划',
      visibility: 'PRIVATE',
      description: '收藏别人的好实践',
      mine: true,
      created: TS,
      updated: TS,
      items: [
        { position: 1, owner: 'liz', name: 'pan-seared-steak', ref: 'liz/pan-seared-steak', visibility: 'PUBLIC', fork: false, mirror: false, head: H1, added: TS },
        { position: 2, owner: 'alice', name: 'daily-backup', ref: 'alice/daily-backup', visibility: 'PUBLIC', fork: false, mirror: true, head: H2, added: TS },
        { position: 3, owner: null, name: null, ref: null, visibility: null, fork: false, mirror: false, head: null, added: TS },
        { position: 4, owner: 'bob', name: 'quiet-notes', ref: 'bob/quiet-notes', visibility: 'PRIVATE', fork: false, mirror: true, head: H3, added: TS },
        { position: 5, owner: ME, name: 'deploy-fork', ref: 'tester/deploy-fork', visibility: 'PUBLIC', fork: true, mirror: false, head: H4, added: TS },
      ],
    });
  });

  it('别人的公开实践集可读；别人的私密与不存在都报 does not exist or is not visible to you（hint）', async () => {
    fresh();
    const home = await hubHome();
    const pub = await pop(home, ['collection', 'show', 'alice/reads']);
    expect(pub.code, `stdout=${pub.stdout} stderr=${pub.stderr}`).toBe(0);
    expect(json(pub.stdout)).toEqual({
      owner: 'alice',
      name: 'reads',
      ref: 'alice/reads',
      visibility: 'PUBLIC',
      description: 'to read later',
      mine: false,
      created: TS,
      updated: TS,
      items: [],
    });

    const secret = await pop(home, ['collection', 'show', 'alice/secret']);
    expect(secret.code).toBe(1);
    const secretBody = json(secret.stdout);
    expect(secretBody.error.code).toBe('E_COLLECTION_NOT_FOUND');
    expect(secretBody.error.hint).toBe('collection not found — alice/secret does not exist or is not visible to you');

    const missing = await pop(home, ['collection', 'show', 'tester/missing']);
    expect(missing.code).toBe(1);
    const missingBody = json(missing.stdout);
    expect(missingBody.error.code).toBe('E_COLLECTION_NOT_FOUND');
    expect(missingBody.error.hint).toBe('collection not found — tester/missing does not exist or is not visible to you');
  });

  it('旧版 hub（GET 回 405 空体）：退出 1、E_HUB_UNSUPPORTED、提示需要 practihub v0.2.33+', async () => {
    fresh();
    unsupported = true;
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', '周末计划']);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.error.message).toContain('this hub cannot read collections yet — it needs practihub v0.2.33 or later');
  });
});

describe('practi collection set', () => {
  it('--public / --private：PATCH body 的 visibility；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const pub = await pop(home, ['collection', 'set', 'tester/c1', '--public']);
    expect(pub.code, `stdout=${pub.stdout} stderr=${pub.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ visibility: 'PUBLIC' });
    expect(json(pub.stdout)).toEqual({ ok: true });

    const priv = await pop(home, ['collection', 'set', 'tester/c1', '--private']);
    expect(priv.code).toBe(0);
    expect(requests.filter((q) => q.method === 'PATCH')[1]!.body).toEqual({ visibility: 'PRIVATE' });
    expect(json(priv.stdout)).toEqual({ ok: true });
  });

  it('--description "" 清空、--description 文本照传', async () => {
    fresh();
    const home = await hubHome();
    const clear = await pop(home, ['collection', 'set', 'tester/reading-list', '--description', '']);
    expect(clear.code, `stdout=${clear.stdout} stderr=${clear.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ description: '' });
    expect(json(clear.stdout)).toEqual({ ok: true });

    const desc = await pop(home, ['collection', 'set', 'tester/reading-list', '--description', 'hello']);
    expect(desc.code).toBe(0);
    expect(requests.filter((q) => q.method === 'PATCH')[1]!.body).toEqual({ description: 'hello' });
    expect(json(desc.stdout)).toEqual({ ok: true });
  });

  it('--name：body 恰为 { name }；改名后的新地址在 hub 应答里', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'set', 'tester/c1', '--name', 'fresh-name']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ name: 'fresh-name' });
    expect(json(r.stdout)).toEqual({ ok: true, name: 'fresh-name' });
  });

  it('一个 flag 都没给 → 64 E_USAGE（与实例级 set 同口径）；--public --private 同时给 → 64 E_USAGE；都零请求', async () => {
    fresh();
    const home = await hubHome();
    const none = await pop(home, ['collection', 'set', 'tester/c1']);
    expect(none.code).toBe(64);
    const noneBody = json(none.stdout);
    expect(noneBody.error.code).toBe('E_USAGE');
    expect(noneBody.error.message).toBe('nothing to set — give at least one of --name/--description/--public/--private/--anonymous/--alias');

    const both = await pop(home, ['collection', 'set', 'tester/c1', '--public', '--private']);
    expect(both.code).toBe(64);
    const bothBody = json(both.stdout);
    expect(bothBody.error.code).toBe('E_USAGE');
    expect(bothBody.error.message).toContain('--public, --private and --anonymous are mutually exclusive');

    expect(requests).toEqual([]);
  });

  it('改名撞名：E_COLLECTION_DUPLICATE 的提示当 hint', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'set', 'tester/reading-list', '--name', 'c1']);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_COLLECTION_DUPLICATE');
    expect(body.error.hint).toBe('you already have a collection named "c1"');
  });
});

describe('practi collection delete', () => {
  it('没 --yes：退出 64、E_USAGE 带 usage 与确认话、零请求', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'delete', 'tester/c1']);
    expect(r.code).toBe(64);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_USAGE');
    expect(body.error.message).toContain('this permanently deletes the collection tester/c1');
    expect(body.error.message).toContain('re-run with --yes to confirm.');
    expect(body.error.usage).toBe('practi collection delete <[owner/]name> --yes');
    expect(requests).toEqual([]);
  });

  it('scope 不含 practice:delete：退出 3、E_SCOPE、hint 带完整的重登命令、零请求', async () => {
    fresh();
    const home = await hubHome({ scope: 'practice:read practice:write' });
    const r = await pop(home, ['collection', 'delete', 'tester/c1', '--yes']);
    expect(r.code).toBe(3);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_SCOPE');
    expect(body.error.hint).toBe(
      'this credential has no practice:delete — sign in again with:\n' +
        '  practi login --scopes "practice:read practice:write practice:delete"'
    );
    expect(requests).toEqual([]);
  });

  it('未登录：退出 2、E_NOT_LOGGED_IN、零请求', async () => {
    fresh();
    const anon = await hubHome({ anonymous: true });
    const r = await pop(anon, ['collection', 'delete', 'tester/c1', '--yes']);
    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(requests).toEqual([]);
  });

  it('PRACTI_TOKEN（不带范围的凭据）：本地不预检，DELETE 照发到 hub', async () => {
    fresh();
    const anon = await hubHome({ anonymous: true });
    const r = await pop(anon, ['collection', 'delete', 'tester/c1', '--yes'], { env: { PRACTI_TOKEN: 'mock-access' } });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ ok: true });
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/v1/collections/tester/c1')).toBe(true);
    expect(findCollection(ME, 'c1')).toBeUndefined();
  });

  it('--yes：stdout 是 hub 应答原样，mock 里的实践集消失', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'delete', 'tester/c1', '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ ok: true });
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/v1/collections/tester/c1')).toBe(true);
    expect(findCollection(ME, 'c1')).toBeUndefined();
  });

  it('--dry-run：不连 hub，打印 would_delete 与 practices_stay；带 --yes 也不删', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'delete', 'tester/c1', '--dry-run']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ dry_run: true, would_delete: 'tester/c1', practices_stay: true });
    expect(requests).toEqual([]);
    expect(findCollection(ME, 'c1')).toBeDefined();
    const withYes = await pop(home, ['collection', 'delete', 'tester/c1', '--yes', '--dry-run']);
    expect(withYes.code).toBe(0);
    expect(json(withYes.stdout)).toEqual({ dry_run: true, would_delete: 'tester/c1', practices_stay: true });
    expect(requests).toEqual([]);
    expect(findCollection(ME, 'c1')).toBeDefined();
  });
});

describe('practi collection add', () => {
  it('裸实践名：body 不带 owner；带 owner 时有；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const bare = await pop(home, ['collection', 'add', 'tester/c1', 'my-notes']);
    expect(bare.code, `stdout=${bare.stdout} stderr=${bare.stderr}`).toBe(0);
    expect(requests.find((q) => q.path === '/api/v1/collections/tester/c1/items')!.body).toEqual({ name: 'my-notes', alias: '' });
    expect(json(bare.stdout)).toEqual({ id: expect.any(String), instance: { owner: ME, name: 'my-notes' } });

    const owned = await pop(home, ['collection', 'add', 'c1', 'alice/pan-seared-steak']);
    expect(owned.code).toBe(0);
    expect(requests.filter((q) => q.path === '/api/v1/collections/tester/c1/items')[1]!.body).toEqual({
      owner: 'alice',
      name: 'pan-seared-steak',
      alias: '',
    });
    expect(json(owned.stdout)).toEqual({ id: expect.any(String), instance: { owner: 'alice', name: 'pan-seared-steak' } });
  });

  it('--fork / --mirror：body 带 mode；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const fork = await pop(home, ['collection', 'add', 'c1', 'alice/pan-seared-steak', '--fork']);
    expect(fork.code, `stdout=${fork.stdout} stderr=${fork.stderr}`).toBe(0);
    expect(requests.find((q) => q.path === '/api/v1/collections/tester/c1/items')!.body).toEqual({
      owner: 'alice',
      name: 'pan-seared-steak',
      mode: 'fork',
      alias: '',
    });
    expect(json(fork.stdout)).toEqual({ id: expect.any(String), instance: { owner: ME, name: 'pan-seared-steak' } });

    const mirror = await pop(home, ['collection', 'add', 'tester/c1', 'alice/sourdough', '--mirror']);
    expect(mirror.code).toBe(0);
    expect(requests.filter((q) => q.path === '/api/v1/collections/tester/c1/items')[1]!.body).toEqual({
      owner: 'alice',
      name: 'sourdough',
      mode: 'mirror',
      alias: '',
    });
    expect(json(mirror.stdout)).toEqual({ id: expect.any(String), instance: { owner: ME, name: 'sourdough' } });
  });

  it('--fork 与 --mirror 同时给：退出 64、E_USAGE；实践给 #N：退出 64；都零请求', async () => {
    fresh();
    const home = await hubHome();
    const both = await pop(home, ['collection', 'add', 'c1', 'alice/pan-seared-steak', '--fork', '--mirror']);
    expect(both.code).toBe(64);
    const bothBody = json(both.stdout);
    expect(bothBody.error.code).toBe('E_USAGE');
    expect(bothBody.error.message).toContain('--fork and --mirror are mutually exclusive');

    const byNumber = await pop(home, ['collection', 'add', 'c1', '#3']);
    expect(byNumber.code).toBe(64);
    expect(json(byNumber.stdout).error.code).toBe('E_USAGE');
    expect(json(byNumber.stdout).error.message).toContain('add takes a practice address, not an item number');

    expect(requests).toEqual([]);
  });

  it('E_COLLECTION_DUPLICATE_ITEM / E_FORK_SELF / E_COLLECTION_ITEM_QUOTA 各给规格里的提示', async () => {
    fresh();
    const home = await hubHome();

    const first = await pop(home, ['collection', 'add', 'c1', 'alice/pan-seared-steak']);
    expect(first.code).toBe(0);
    const dup = await pop(home, ['collection', 'add', 'c1', 'alice/pan-seared-steak']);
    expect(dup.code).toBe(1);
    const dupBody = json(dup.stdout);
    expect(dupBody.error.code).toBe('E_COLLECTION_DUPLICATE_ITEM');
    expect(dupBody.error.hint).toBe('alice/pan-seared-steak is already in tester/c1');

    const self = await pop(home, ['collection', 'add', 'tester/c1', 'my-notes', '--fork']);
    expect(self.code).toBe(1);
    const selfBody = json(self.stdout);
    expect(selfBody.error.code).toBe('E_FORK_SELF');
    expect(selfBody.error.hint).toBe("--fork and --mirror take someone else's practice — your own go in as they are");

    const full = col('full');
    for (let i = 0; i < 200; i++) full.items.push(item(`f-${i}`, inst('alice', 'pan-seared-steak')));
    collections.push(full);
    const quota = await pop(home, ['collection', 'add', 'tester/full', 'alice/sourdough']);
    expect(quota.code).toBe(3);
    const quotaBody = json(quota.stdout);
    expect(quotaBody.error.code).toBe('E_COLLECTION_ITEM_QUOTA');
    expect(quotaBody.error.hint).toBe('tester/full is full — a collection holds at most 200 items');
  });

  it('E_INSTANCE_NOT_FOUND 两种：带 owner（含他人私密）与只写名字', async () => {
    fresh();
    const home = await hubHome();

    const missing = await pop(home, ['collection', 'add', 'c1', 'alice/missing']);
    expect(missing.code).toBe(1);
    const missingBody = json(missing.stdout);
    expect(missingBody.error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(missingBody.error.hint).toBe(
      "alice/missing not found on the hub (another account's practice has to be public to collect)"
    );

    const theirsPrivate = await pop(home, ['collection', 'add', 'c1', 'alice/hidden-draft']);
    expect(theirsPrivate.code).toBe(1);
    const theirsPrivateBody = json(theirsPrivate.stdout);
    expect(theirsPrivateBody.error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(theirsPrivateBody.error.hint).toBe(
      "alice/hidden-draft not found on the hub (another account's practice has to be public to collect)"
    );

    const bare = await pop(home, ['collection', 'add', 'tester/c1', 'ghost']);
    expect(bare.code).toBe(1);
    const bareBody = json(bare.stdout);
    expect(bareBody.error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(bareBody.error.hint).toBe('you have no practice named "ghost" on the hub');
  });
});

describe('practi collection remove', () => {
  it('按地址移除：DELETE 路径带条目 id；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'remove', 'tester/周末计划', 'alice/daily-backup']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === `/api/v1/collections/tester/${WEEKEND_ENC}/items/item-2`)).toBe(true);
    expect(json(r.stdout)).toEqual({ ok: true });
  });

  it('按 #N 移除一个不可用的条目', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'remove', 'tester/周末计划', '#3']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === `/api/v1/collections/tester/${WEEKEND_ENC}/items/item-3`)).toBe(true);
    expect(json(r.stdout)).toEqual({ ok: true });
  });

  it('移除 fork 条目：后果提示进同一对象上的 warnings', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'remove', 'tester/周末计划', 'tester/deploy-fork']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      ok: true,
      warnings: [
        'tester/deploy-fork stays under your account — delete it with `practi delete tester/deploy-fork --yes` if you no longer want it',
      ],
    });
  });

  it('普通收藏进来的别人的 fork：只有 hub 应答，不带 warnings', async () => {
    fresh();
    collections.push(col('theirs', { items: [item('tf-1', inst('alice', 'some-fork', { is_fork: true }))] }));
    const home = await hubHome();
    const r = await pop(home, ['collection', 'remove', 'tester/theirs', 'alice/some-fork']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ ok: true });
  });

  it('hub 删条目后 position 留空档：序号照列表重排，#N 与 --to 认的都是重排后的序号', async () => {
    fresh();
    const home = await hubHome();
    // 删掉第 2 条：hub 侧 position 变成 1、3、4、5（不重排）
    expect((await pop(home, ['collection', 'remove', '周末计划', '#2'])).code).toBe(0);
    expect(findCollection(ME, '周末计划')!.items.map((it) => it.position)).toEqual([1, 3, 4, 5]);

    // show 的条目 position 从 1 连续编号
    const shown = await pop(home, ['collection', 'show', '周末计划']);
    expect(shown.code).toBe(0);
    expect(json(shown.stdout).items.map((it: { position: number }) => it.position)).toEqual([1, 2, 3, 4]);
    const shownJson = await pop(home, ['collection', 'show', '周末计划', '--json']);
    expect(json(shownJson.stdout).items.map((it: { position: number }) => it.position)).toEqual([1, 2, 3, 4]);

    // #2 是列表里的第 2 个（hub position 为 3 的那条），不是 hub 的 position 3
    const byNumber = await pop(home, ['collection', 'remove', '周末计划', '#2']);
    expect(byNumber.code).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === `/api/v1/collections/tester/${WEEKEND_ENC}/items/item-3`)).toBe(true);
    expect(json(byNumber.stdout)).toEqual({ ok: true });

    // --to 1：新顺序 = deploy-fork、pan-seared-steak、quiet-notes
    const moved = await pop(home, ['collection', 'move', '周末计划', 'tester/deploy-fork', '--to', '1']);
    expect(moved.code, `stdout=${moved.stdout} stderr=${moved.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PUT')!.body).toEqual({ ids: ['item-5', 'item-1', 'item-4'] });
    expect(json(moved.stdout)).toEqual({ ok: true });
  });

  it('找不到条目：退出 1、E_LOCAL；有不可用条目时补 #N 提醒，没有时不补', async () => {
    fresh();
    const home = await hubHome();
    const withUnavailable = await pop(home, ['collection', 'remove', '周末计划', 'ghost']);
    expect(withUnavailable.code).toBe(1);
    const withUnavailableBody = json(withUnavailable.stdout);
    expect(withUnavailableBody.error.code).toBe('E_LOCAL');
    expect(withUnavailableBody.error.message).toBe(
      'no item ghost in tester/周末计划 — see `practi collection show 周末计划`; unavailable items can only be picked by number (#N)'
    );

    const without = await pop(home, ['collection', 'remove', 'tester/c1', 'ghost']);
    expect(without.code).toBe(1);
    const withoutBody = json(without.stdout);
    expect(withoutBody.error.code).toBe('E_LOCAL');
    expect(withoutBody.error.message).toBe('no item ghost in tester/c1 — see `practi collection show tester/c1`');
    expect(withoutBody.error.message).not.toContain('#N');
  });
});

describe('practi collection move', () => {
  it('按地址 move --to 3：PUT body 是新顺序的全部 id；stdout 是 hub 应答原样', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'move', 'tester/周末计划', 'liz/pan-seared-steak', '--to', '3']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PUT')!.body).toEqual({ ids: ['item-2', 'item-3', 'item-1', 'item-4', 'item-5'] });
    expect(json(r.stdout)).toEqual({ ok: true });
  });

  it('按 #N move --to 1', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'move', 'tester/周末计划', '#5', '--to', '1']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PUT')!.body).toEqual({ ids: ['item-5', 'item-1', 'item-2', 'item-3', 'item-4'] });
    expect(json(r.stdout)).toEqual({ ok: true });
  });

  it('已在目标位置：{ position, moved: false }、零 PUT', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'move', 'tester/周末计划', 'alice/daily-backup', '--to', '2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ position: 2, moved: false });
    expect(requests.filter((q) => q.method === 'PUT')).toHaveLength(0);
  });

  it('--to 越界：退出 1、E_LOCAL；不给 --to：退出 64、E_USAGE 带 usage', async () => {
    fresh();
    const home = await hubHome();
    const beyond = await pop(home, ['collection', 'move', 'tester/周末计划', 'alice/daily-backup', '--to', '6']);
    expect(beyond.code).toBe(1);
    const beyondBody = json(beyond.stdout);
    expect(beyondBody.error.code).toBe('E_LOCAL');
    expect(beyondBody.error.message).toBe('tester/周末计划 has only 5 item(s) — --to must be 1..5');

    const missing = await pop(home, ['collection', 'move', 'tester/周末计划', 'alice/daily-backup']);
    expect(missing.code).toBe(64);
    const missingBody = json(missing.stdout);
    expect(missingBody.error.code).toBe('E_USAGE');
    expect(missingBody.error.usage).toBe('practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>');
    expect(requests.filter((q) => q.method !== 'GET')).toHaveLength(0);
  });

  it('hub 回 E_COLLECTION_ITEMS_CHANGED：重跑提示当 hint', async () => {
    fresh();
    failNextPutItems = true;
    const home = await hubHome();
    const r = await pop(home, ['collection', 'move', 'tester/周末计划', 'liz/pan-seared-steak', '--to', '3']);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_COLLECTION_ITEMS_CHANGED');
    expect(body.error.hint).toBe('tester/周末计划 changed while it was being read — run the command again');
  });
});

describe('匿名 ref（2026-12-01）：三段地址与 --anonymous', () => {
  it('parseHubRef：anonymous/<中文名>/<序号>；非法序号 → null', () => {
    expect(parseHubRef('anonymous/周末计划/2')).toEqual({ owner: 'anonymous', name: '周末计划', seq: 2 });
    expect(parseHubRef('anonymous/make-tea/12')).toEqual({ owner: 'anonymous', name: 'make-tea', seq: 12 });
    expect(parseHubRef('anonymous/周末计划/x')).toBeNull();
    expect(parseHubRef('anonymous/周末计划/2x')).toBeNull();
    expect(parseHubRef('liz/周末计划/2')).toBeNull();
  });

  it('set --anonymous：PATCH body 的 ANONYMOUS；匿名地址在 hub 应答的 ref 里', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', 'set', 'tester/reading-list', '--anonymous']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.method === 'PATCH')!.body).toEqual({ visibility: 'ANONYMOUS' });
    expect(json(r.stdout)).toEqual({ ok: true, ref: 'anonymous/reading-list/9' });

    const both = await pop(home, ['collection', 'set', 'tester/c1', '--public', '--anonymous']);
    expect(both.code).toBe(64);
    const bothBody = json(both.stdout);
    expect(bothBody.error.code).toBe('E_USAGE');
    expect(bothBody.error.message).toContain('--public, --private and --anonymous are mutually exclusive');
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(1);
  });

  it('show：匿名条目按三段 ref 给出', async () => {
    fresh();
    collections.push(col('anon-items', { items: [item('ai-1', inst('anonymous', 'quiet-notes', { ref: 'anonymous/quiet-notes/4' }))] }));
    const home = await hubHome();
    const r = await pop(home, ['collection', 'show', 'tester/anon-items']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const items = json(r.stdout).items as { position: number; ref: string }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.position).toBe(1);
    expect(items[0]!.ref).toBe('anonymous/quiet-notes/4');
  });

  it('add 匿名实践：body 带 ref（不带 owner/name）；stdout 是 hub 应答原样', async () => {
    fresh();
    practices.push({ owner: 'anonymous', name: 'quiet-notes', visibility: 'PUBLIC' });
    const home = await hubHome();
    const r = await pop(home, ['collection', 'add', 'tester/c1', 'anonymous/quiet-notes/4']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.find((q) => q.path === '/api/v1/collections/tester/c1/items')!.body).toEqual({ ref: 'anonymous/quiet-notes/4', alias: '' });
    expect(json(r.stdout)).toEqual({ id: expect.any(String), instance: { owner: 'anonymous', name: 'quiet-notes' } });
  });

  it('remove 按三段地址定位条目（按 instance.ref 比较）', async () => {
    fresh();
    collections.push(col('anon-items', { items: [item('ai-1', inst('anonymous', 'quiet-notes', { ref: 'anonymous/quiet-notes/4' }))] }));
    const home = await hubHome();
    const r = await pop(home, ['collection', 'remove', 'tester/anon-items', 'anonymous/quiet-notes/4']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'DELETE' && q.path === '/api/v1/collections/tester/anon-items/items/ai-1')).toBe(true);
    expect(json(r.stdout)).toEqual({ ok: true });
  });
});

describe('practi collection：usage 面', () => {
  it('子命令不认识 / 什么都没给：退出 64，stdout 是 E_USAGE JSON', async () => {
    fresh();
    const home = await hubHome();
    const unknown = await pop(home, ['collection', 'bogus']);
    expect(unknown.code).toBe(64);
    const unknownBody = json(unknown.stdout);
    expect(unknownBody.error.code).toBe('E_USAGE');
    expect(unknownBody.error.message).toContain('unknown subcommand: collection bogus');

    const bare = await pop(home, ['collection']);
    expect(bare.code).toBe(64);
    const bareBody = json(bare.stdout);
    expect(bareBody.error.code).toBe('E_USAGE');
    expect(bareBody.error.message).toContain('collection needs a subcommand');
  });

  it('--help：列出每个子命令、退出 0', async () => {
    fresh();
    const home = await hubHome();
    const r = await pop(home, ['collection', '--help']);
    expect(r.code).toBe(0);
    for (const sub of ['ls', 'new', 'show', 'set', 'delete', 'add', 'remove', 'move']) {
      expect(r.stdout).toContain(`collection ${sub}`);
    }
  });
});
