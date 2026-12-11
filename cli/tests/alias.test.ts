import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import {
  chainOf,
  freePort,
  init,
  json,
  pop,
  runIn,
  tempDataDir,
  useHubUrl,
  restoreHubUrl,
  writeDoc,
} from './helpers.js';

/**
 * practi alias（2026-12-11 别名署名，替代退役的 sub-account）：
 * - list/create/rename/delete：本地假 hub 打桩 /api/v1/aliases 四方法，记下每个请求的
 *   方法、路径、体与 Bearer；create/rename 的新名本地预检（超长/坏字符 64 不发请求），
 *   发送前小写归一；delete 在应答对象上追加 warnings（文案含主名与 no longer resolve）。
 * - use：纯本地，signature.json 落盘形状直接断言；env 身份无法归键报 E_LOCAL。
 * - 署名三级选法（--alias > PRACTI_ALIAS > 本机记录）经创建型命令的 body.alias 与
 *   `me` 的 identity.signature 断言；push 首推撞名回退按署名段。
 * - `sub-account` 退役存根：任何子命令 → E_RETIRED、退出 64、hint 指向 practi alias。
 * 全部走 127.0.0.1，不碰真实网络。
 */

const ME = 'liz';
const DOC = { name: 'Alias doc', content: 'Content for the alias tests.' };

let server: http.Server;
let baseUrl: string;

interface MockAlias {
  name: string;
  createdAt: string;
  instanceCount: number;
  collectionCount: number;
}

/** 收到的全部请求（方法、路径、体、Bearer）——断言请求形状与「零请求」用 */
let requests: { method: string; path: string; body: Record<string, unknown>; bearer: string }[];
let aliases: MockAlias[];
/** 一次性失败：下一个请求回这个状态与体（409 撞名类用例） */
let nextError: { status: number; body: Record<string, unknown> } | null;
/** 创建实例时模拟「已有同名实例」（push 首推撞名回退用） */
let duplicateOnCreate: boolean;
/** set 的 PATCH 一次性回 409 E_DUPLICATE */
let duplicateOnPatch: boolean;
/** 实例创建请求体（new --file、push 首推、fork 断言用） */
let createdInstances: Record<string, unknown>[];
/** PATCH 实例的请求体（set --alias 断言用） */
let patchBodies: Record<string, unknown>[];
/** PATCH 实践集的请求体（collection set --alias 断言用） */
let collectionPatchBodies: Record<string, unknown>[];
/** POST forks 的请求体（fork --alias 断言用） */
let forkBodies: Record<string, unknown>[];
/** POST /api/v1/collections 的请求体（collection new --alias 断言用） */
let collectionCreates: Record<string, unknown>[];
/** POST items 的请求体（collection add --alias 断言用） */
let itemCreates: Record<string, unknown>[];

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function resetHub(): void {
  requests = [];
  aliases = [{ name: 'bot', createdAt: '2026-12-11T00:00:00.000Z', instanceCount: 2, collectionCount: 1 }];
  nextError = null;
  duplicateOnCreate = false;
  duplicateOnPatch = false;
  createdInstances = [];
  patchBodies = [];
  collectionPatchBodies = [];
  forkBodies = [];
  collectionCreates = [];
  itemCreates = [];
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const bodyText = req.method === 'GET' || req.method === 'DELETE' ? '' : await readBody(req);
      const p = (req.url ?? '').split('?')[0];
      let body: Record<string, unknown> = {};
      if (bodyText) {
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      requests.push({ method: req.method ?? '', path: p, body, bearer });

      if (nextError !== null) {
        const fail = nextError;
        nextError = null;
        respond(res, fail.status, fail.body);
        return;
      }
      // ── aliases 四方法 ──
      if (p === '/api/v1/aliases' && req.method === 'GET') {
        respond(res, 200, { aliases });
        return;
      }
      if (p === '/api/v1/aliases' && req.method === 'POST') {
        const name = typeof body.name === 'string' ? body.name.toLowerCase() : '';
        if (aliases.some((a) => a.name === name)) {
          respond(res, 409, { code: 'E_ALIAS_NAME_TAKEN', message: `alias "${name}" is already taken` });
          return;
        }
        const row: MockAlias = { name, createdAt: '2026-12-11T01:00:00.000Z', instanceCount: 0, collectionCount: 0 };
        aliases.push(row);
        respond(res, 201, { name: row.name, createdAt: row.createdAt });
        return;
      }
      const ren = /^\/api\/v1\/aliases\/([^/]+)$/.exec(p);
      if (ren !== null && req.method === 'PATCH') {
        const old = decodeURIComponent(ren[1]!);
        const row = aliases.find((a) => a.name === old);
        if (row === undefined) {
          respond(res, 404, { code: 'E_ALIAS_NOT_FOUND', message: `no alias named "${old}"` });
          return;
        }
        const newName = typeof body.name === 'string' ? body.name.toLowerCase() : '';
        if (newName === old) {
          respond(res, 400, { code: 'E_ALIAS_NAME_SAME', message: 'the new name equals the old one' });
          return;
        }
        row.name = newName;
        respond(res, 200, { name: newName, previousName: old });
        return;
      }
      if (ren !== null && req.method === 'DELETE') {
        const name = decodeURIComponent(ren[1]!);
        const row = aliases.find((a) => a.name === name);
        if (row === undefined) {
          respond(res, 404, { code: 'E_ALIAS_NOT_FOUND', message: `no alias named "${name}"` });
          return;
        }
        aliases = aliases.filter((a) => a.name !== name);
        respond(res, 200, { name, deleted: true, reverted: { instances: row.instanceCount, collections: row.collectionCount } });
        return;
      }
      // ── me ──
      if (p === '/api/auth/me' && req.method === 'GET') {
        respond(res, 200, { username: ME });
        return;
      }
      // ── 创建型端点 ──
      if (p === '/api/v1/instances' && req.method === 'POST') {
        createdInstances.push(body);
        if (duplicateOnCreate) {
          respond(res, 409, { code: 'E_DUPLICATE', message: `an instance named "${String(body.name)}" already exists` });
          return;
        }
        respond(res, 201, { id: 'inst-1', name: String(body.name), visibility: 'PRIVATE', owner: ME });
        return;
      }
      const forkMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/forks$/.exec(p);
      if (forkMatch !== null && req.method === 'POST') {
        forkBodies.push(body);
        respond(res, 201, {
          id: 'fork-1',
          name: String(body.name ?? 'deploy'),
          visibility: 'PUBLIC',
          owner: ME,
          forked_from: { owner: forkMatch[1], name: forkMatch[2], ref: `${forkMatch[1]}/${forkMatch[2]}` },
          mirror: false,
        });
        return;
      }
      // 实例视图（push 对账）
      const viewMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
      if (viewMatch !== null && req.method === 'GET') {
        const owner = decodeURIComponent(viewMatch[1]!);
        const name = decodeURIComponent(viewMatch[2]!);
        respond(res, 200, {
          name,
          ref: `${owner}/${name}`,
          owner: { account: owner },
          visibility: 'PRIVATE',
          branch: 'main',
          branch_head_hash: null,
          branches: [{ name: 'main', head_hash: null, is_default: true }],
          revisions: [],
          fork: null,
          issues_enabled: true,
        });
        return;
      }
      const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/branches\/([^/]+)\/revisions$/.exec(p);
      if (revMatch !== null && req.method === 'POST') {
        respond(res, 201, { root_hash: parseDocument(body.document).rootHash, status: 'PRIVATE', seq: 1 });
        return;
      }
      // set：PATCH 实例元数据
      const patchMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
      if (patchMatch !== null && req.method === 'PATCH') {
        patchBodies.push(body);
        if (duplicateOnPatch) {
          respond(res, 409, { code: 'E_DUPLICATE', message: 'a practice with that name exists in the target namespace' });
          return;
        }
        respond(res, 200, { ok: true, changes: { alias: { from: 'bot', to: body.alias } } });
        return;
      }
      // ── 实践集 ──
      if (p === '/api/v1/collections' && req.method === 'POST') {
        collectionCreates.push(body);
        respond(res, 201, { id: 'col-1', name: String(body.name), visibility: 'PRIVATE', owner: ME });
        return;
      }
      const colPatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)$/.exec(p);
      if (colPatch !== null && req.method === 'PATCH') {
        collectionPatchBodies.push(body);
        if (duplicateOnPatch) {
          respond(res, 409, { code: 'E_DUPLICATE', message: 'a collection with that name exists in the target namespace' });
          return;
        }
        respond(res, 200, { ok: true, changes: { alias: { from: 'bot', to: body.alias } } });
        return;
      }
      const itemsMatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)\/items$/.exec(p);
      if (itemsMatch !== null && req.method === 'POST') {
        itemCreates.push(body);
        respond(res, 201, { id: 'item-1', instance: { owner: ME, name: String(body.name ?? 'up') } });
        return;
      }
      respond(res, 404, { error: `no route: ${req.method} ${p}` });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** 已登录凭据（身份文件 accounts/liz.json，scope 含 profile:write）的配置家。
 *  alias 命令组的署名/主名都以「身份文件」为前提（规格 §2：身份文件必有），不用 legacy 单文件 */
async function hubHome(): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'accounts', 'liz.json'),
    `${JSON.stringify(
      {
        schema: 1,
        kind: 'oauth',
        username: 'liz',
        hub: baseUrl,
        client_id: 'mock-client',
        resource: `${baseUrl}/cli`,
        scope: 'practice:read practice:write profile:write',
        client_name: 'practi cli',
        access_token: 'mock-access',
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: 'liz' }, null, 2)}\n`);
  return dir;
}

/** 带一篇首版修订的实例文件夹（push 用） */
async function practiceWithCommit(home: string): Promise<string> {
  const parent = tempDataDir();
  const file = writeDoc(parent, 'seed-doc.json', DOC);
  const created = await runIn(parent, home, ['new', 'p', '--base', file]);
  if (created.code !== 0) throw new Error(`new failed: ${created.stdout}\n${created.stderr}`);
  return path.join(parent, 'p');
}

function signatureFile(home: string): { schema: number; signatures: Record<string, string> } {
  return JSON.parse(fs.readFileSync(path.join(home, 'accounts', 'signature.json'), 'utf8'));
}

let savedAlias: string | undefined;

beforeEach(() => {
  savedAlias = process.env.PRACTI_ALIAS;
  delete process.env.PRACTI_ALIAS;
});

afterEach(() => {
  if (savedAlias === undefined) delete process.env.PRACTI_ALIAS;
  else process.env.PRACTI_ALIAS = savedAlias;
});

describe('practi alias list / create / rename / delete', () => {
  it('list：hub 应答原样透传（含 instanceCount/collectionCount 键）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'list']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      aliases: [{ name: 'bot', createdAt: '2026-12-11T00:00:00.000Z', instanceCount: 2, collectionCount: 1 }],
    });
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/aliases', bearer: 'mock-access' });
  });

  it('create：本地预检（超长/坏字符 → 64 不发请求）；合法 → POST body 小写、201 应答原样', async () => {
    const home = await hubHome();
    const before = requests.length;
    for (const bad of ['a'.repeat(21), 'has_underscore', '-lead', 'trail-', '9start']) {
      const r = await pop(home, ['alias', 'create', bad]);
      expect(r.code, bad).toBe(64);
      expect(json(r.stdout).error.code).toBe('E_USAGE');
    }
    expect(requests.length).toBe(before);

    const ok = await pop(home, ['alias', 'create', 'My-Agent2']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/api/v1/aliases' });
    expect(requests.at(-1)!.body).toEqual({ name: 'my-agent2' });
    expect(json(ok.stdout)).toEqual({ name: 'my-agent2', createdAt: '2026-12-11T01:00:00.000Z' });
  });

  it('create：409 E_ALIAS_NAME_TAKEN 透传、退出 1', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'create', 'bot']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NAME_TAKEN');
    expect(body.status).toBe(409);
    expect(body.message).toContain('hub returned HTTP 409 (E_ALIAS_NAME_TAKEN)');
  });

  it('rename：PATCH 路径与 body（新名小写）；E_ALIAS_NAME_SAME 透传退出 1', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'rename', 'bot', 'Runner-2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/v1/aliases/bot' });
    expect(requests.at(-1)!.body).toEqual({ name: 'runner-2' });
    expect(json(r.stdout)).toEqual({ name: 'runner-2', previousName: 'bot' });

    const same = await pop(home, ['alias', 'rename', 'runner-2', 'RUNNER-2']);
    expect(same.code).toBe(1);
    expect(json(same.stdout).error.code).toBe('E_ALIAS_NAME_SAME');
  });

  it('delete：200 应答原样＋warnings 一条（文案含主名与 no longer resolve）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      name: 'bot',
      deleted: true,
      reverted: { instances: 2, collections: 1 },
      warnings: [
        "content under 'bot/…' now lives in the main account namespace — update published references from 'bot/<practice>' to 'liz/<practice>'; old /u/bot/… addresses no longer resolve",
      ],
    });
    expect(json(r.stdout).warnings[0]).toContain('no longer resolve');
    expect(json(r.stdout).warnings[0]).toContain('liz');
  });

  it('delete：409 E_ALIAS_COLLISION → 退出 1、error.code、hint 含 practi set', async () => {
    const home = await hubHome();
    nextError = { status: 409, body: { code: 'E_ALIAS_COLLISION', message: 'name clash in the main namespace' } };
    const r = await pop(home, ['alias', 'delete', 'bot']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_COLLISION');
    expect(body.status).toBe(409);
    expect(body.hint).toContain('practi set');
  });

  it('delete：无名身份（PRACTI_TOKEN）照做，warnings 不带主名', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot'], { env: { PRACTI_TOKEN: 'bare-token' } });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const body = json(r.stdout);
    expect(body.deleted).toBe(true);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('no longer resolve');
    expect(body.warnings[0]).not.toContain('<practice>');
  });
});

describe('practi alias use（纯本地署名记录）', () => {
  it('设置：stdout { account, signature }、stderr confirm；signature.json 落盘形状', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'use', 'Bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ account: 'liz', signature: 'bot' });
    expect(r.stderr).toContain('run `practi me` to confirm');
    expect(signatureFile(home)).toEqual({ schema: 1, signatures: { liz: 'bot' } });
    expect(requests).toEqual([]); // 纯本地，零请求
  });

  it('清空：传主名（不分大小写）→ signature null、记录删键', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'bot']);
    const r = await pop(home, ['alias', 'use', 'LIZ']);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({ account: 'liz', signature: null });
    expect(signatureFile(home)).toEqual({ schema: 1, signatures: {} });
  });

  it('PRACTI_TOKEN 环境身份无法归键 → E_LOCAL（1）；完全无身份 → E_NOT_LOGGED_IN（2）', async () => {
    const home = await hubHome();
    const env = await pop(home, ['alias', 'use', 'bot'], { env: { PRACTI_TOKEN: 'bare-token' } });
    expect(env.code).toBe(1);
    const body = json(env.stdout).error;
    expect(body.code).toBe('E_LOCAL');
    expect(body.message).toContain('cannot key a signature to an unnamed env identity');

    const bare = tempDataDir();
    await init(bare);
    const none = await pop(bare, ['alias', 'use', 'bot']);
    expect(none.code).toBe(2);
    expect(json(none.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });
});

describe('practi me 的 identity.signature', () => {
  it('有署名 → identity.signature 带别名；主名 → 不带该键', async () => {
    const home = await hubHome();
    const plain = await pop(home, ['me']);
    expect(plain.code).toBe(0);
    expect(json(plain.stdout).identity.signature).toBeUndefined();

    await pop(home, ['alias', 'use', 'bot']);
    const signed = await pop(home, ['me']);
    expect(signed.code).toBe(0);
    expect(json(signed.stdout).identity.signature).toBe('bot');
    expect(json(signed.stdout).identity.username).toBe('liz');
  });

  it('PRACTI_ALIAS 环境下 env 身份也带 signature', async () => {
    const home = await hubHome();
    const r = await pop(home, ['me'], { env: { PRACTI_TOKEN: 'bare-token', PRACTI_ALIAS: 'Bot' } });
    expect(r.code).toBe(0);
    const identity = json(r.stdout).identity;
    expect(identity.username).toBeNull();
    expect(identity.signature).toBe('bot');
  });
});

describe('署名三级选法：flag > env > stored；--alias "" 压过 env', () => {
  it('flag > env；env > stored；只有 stored 用 stored；--alias "" 压过 env', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'gamma']);

    // flag > env
    process.env.PRACTI_ALIAS = 'beta';
    let r = await pop(home, ['collection', 'new', 'c1', '--alias', 'alpha']);
    expect(r.code).toBe(0);
    expect(collectionCreates.at(-1)!.alias).toBe('alpha');

    // env > stored
    r = await pop(home, ['collection', 'new', 'c2']);
    expect(collectionCreates.at(-1)!.alias).toBe('beta');

    // 只有 stored
    delete process.env.PRACTI_ALIAS;
    r = await pop(home, ['collection', 'new', 'c3']);
    expect(collectionCreates.at(-1)!.alias).toBe('gamma');

    // --alias "" 压过 env（显式主名）
    process.env.PRACTI_ALIAS = 'beta';
    r = await pop(home, ['collection', 'new', 'c4', '--alias', '']);
    expect(r.code).toBe(0);
    expect(collectionCreates.at(-1)!.alias).toBe('');
  });
});

describe('创建型命令的 body.alias', () => {
  it('new --file：POST /instances 的 body.alias＝署名；不带 --file 给 --alias → 64', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'bot']);
    const parent = tempDataDir();
    const file = writeDoc(parent, 'first.json', DOC);
    const r = await runIn(parent, home, ['new', 'np', '--file', file, '--alias', 'alpha']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(createdInstances[0]).toEqual({ name: 'np', visibility: 'PRIVATE', alias: 'alpha' });

    const local = await runIn(parent, home, ['new', 'nope', '--alias', 'alpha']);
    expect(local.code).toBe(64);
    expect(json(local.stdout).error.message).toContain('--alias only applies with --file');
  });

  it('push 首推：创建请求带 alias；E_DUPLICATE 回退按署名段（chain.owner=别名）', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'bot']);
    const repo = await practiceWithCommit(home);
    const ok = await runIn(repo, home, ['push']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(createdInstances.at(-1)).toEqual({ name: 'p', visibility: 'PRIVATE', alias: 'bot' });
    expect(chainOf(repo).owner).toBe('liz');

    // 撞名回退：下一个文件夹首推时 hub 回 409，owner 落到署名段
    duplicateOnCreate = true;
    const repo2 = await practiceWithCommit(home);
    const dup = await runIn(repo2, home, ['push']);
    expect(dup.code, `stdout=${dup.stdout} stderr=${dup.stderr}`).toBe(0);
    expect(chainOf(repo2).owner).toBe('bot');
    expect(json(dup.stdout).practice).toBe('bot/p');
    // 视图按署名段地址取
    expect(requests.some((q) => q.path === '/api/v1/instances/bot/p')).toBe(true);
    duplicateOnCreate = false;
  });

  it('fork / collection new / collection add --fork：body.alias 都带署名', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'bot']);

    const fork = await pop(home, ['fork', 'alice/deploy']);
    expect(fork.code, `stdout=${fork.stdout} stderr=${fork.stderr}`).toBe(0);
    expect(forkBodies.at(-1)).toEqual({ alias: 'bot' });

    const col = await pop(home, ['collection', 'new', 'reading']);
    expect(col.code).toBe(0);
    expect(collectionCreates.at(-1)).toEqual({ name: 'reading', alias: 'bot' });

    const add = await pop(home, ['collection', 'add', 'reading', 'alice/deploy', '--fork']);
    expect(add.code, `stdout=${add.stdout} stderr=${add.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: 'bot' });
  });
});

describe('practi set --alias / collection set --alias（改署名）', () => {
  it('set：名字迁移 body.alias 小写；"" 回主名原样发送；未传不带键；坏名 64 零请求', async () => {
    const home = await hubHome();
    let r = await pop(home, ['set', 'liz/p', '--alias', 'Bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(patchBodies.at(-1)).toEqual({ alias: 'bot' });

    r = await pop(home, ['set', 'liz/p', '--alias', '']);
    expect(r.code).toBe(0);
    expect(patchBodies.at(-1)).toEqual({ alias: '' });

    r = await pop(home, ['set', 'liz/p', '--description', 'x']);
    expect(r.code).toBe(0);
    expect(patchBodies.at(-1)).toEqual({ description: 'x' });
    expect(patchBodies.at(-1)!.alias).toBeUndefined();

    const before = requests.length;
    r = await pop(home, ['set', 'liz/p', '--alias', 'bad_name']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
    expect(requests.length).toBe(before);
  });

  it('set：409 E_DUPLICATE（目标空间撞名）→ 退出 1', async () => {
    const home = await hubHome();
    duplicateOnPatch = true;
    const r = await pop(home, ['set', 'liz/p', '--alias', 'bot']);
    expect(r.code).toBe(1);
    expect(json(r.stdout).error.code).toBe('E_DUPLICATE');
    duplicateOnPatch = false;
  });

  it('collection set：同一字段同一预检；未传不带键', async () => {
    const home = await hubHome();
    let r = await pop(home, ['collection', 'set', 'c1', '--alias', 'Bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(collectionPatchBodies.at(-1)).toEqual({ alias: 'bot' });

    r = await pop(home, ['collection', 'set', 'c1', '--alias', '']);
    expect(r.code).toBe(0);
    expect(collectionPatchBodies.at(-1)).toEqual({ alias: '' });

    r = await pop(home, ['collection', 'set', 'c1', '--name', 'fresh']);
    expect(r.code).toBe(0);
    expect(collectionPatchBodies.at(-1)).toEqual({ name: 'fresh' });

    const bad = await pop(home, ['collection', 'set', 'c1', '--alias', 'no!']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
  });
});

describe('sub-account 退役存根', () => {
  it('sub-account list → E_RETIRED、退出 64、hint 含 practi alias；零请求', async () => {
    const home = await hubHome();
    const r = await pop(home, ['sub-account', 'list']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_RETIRED');
    expect(body.message).toContain('sub-accounts are retired');
    expect(body.hint).toContain('practi alias list');
    expect(body.hint).toContain('practi login');
    expect(requests).toEqual([]);
  });
});
