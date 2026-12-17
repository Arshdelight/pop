import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';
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
 * - list/create/rename/set/delete：本地假 hub 打桩 /api/v1/aliases 各方法，记下每个请求的
 *   方法、路径、体与 Bearer；create/rename 的新名本地预检（超长/坏字符 64 不发请求），
 *   发送前经 @arshdelight/pop-sdk/names 的 normalizeName 归一（2026-12-14 命名放开：
 *   任何语言的文字与数字＋组合符号，中段 -_）；delete 两步（2026-12-17 敏感操作验短信码，
 *   照 account rename：不带 --code 只 POST …/delete-code 不删，带码才 DELETE 且体里有 code；
 *   --delete-content 让名下内容一并删、应答键换 purged），在应答对象上追加 warnings；
 *   set 改发布权限与简介（2026-12-16 body { permissions } 整组替换；2026-12-17 起可加
 *   --bio，两键至少给一个、同一个 PATCH 只带给出的键）；avatar 传/删别名自己的头像
 *   （2026-12-17：multipart POST / DELETE，本地拦扩展名/空文件/超 5MB，stdout＝hub 应答原样）。
 * - use：纯本地，signature.json 落盘形状直接断言；env 身份无法归键报 E_LOCAL。
 * - 署名三级选法（--alias > PRACTI_ALIAS > 本机记录）经创建型命令的 body.alias 与
 *   `me` 的 identity.signature 断言；push 首推撞名回退按署名段。
 * - 显式 --alias 查无就建（2026-12-12，client.ts 的 authedFetchSigned）：六个入口的
 *   「署名请求 400 → 建别名 → 重发成功」流；env/stored 查无不建；建不出来一种原因
 *   一个码（ALIAS_FAILURES 表的理由与 hint 逐项断言）。假 hub 与真 hub 同口径校验
 *   body.alias（保留名/别人的别名/查无）、建别名失败体用 error 键，另有 aliasCreateError
 *   与 dropNextAliasCreate 两个一次性开关。collection add --fork|--mirror 不在列：
 *   落点跟随实践集所在的署名空间（假 hub 按创建时的署名记实践集，GET 单个回同空间的
 *   owner.account），显式 --alias 与它不一致是 E_ALIAS_MISMATCH 本地拦截。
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

/** 收到的全部请求（方法、路径、体、Bearer；raw 与 contentType 供 multipart 断言用）——
 *  断言请求形状与「零请求」用 */
let requests: {
  method: string;
  path: string;
  body: Record<string, unknown>;
  bearer: string;
  raw: Buffer;
  contentType: string | null;
}[];
let aliases: MockAlias[];
/** 别人的别名（真 hub：建别名 409 E_ALIAS_NAME_TAKEN 拒建；带署名的写请求 403 E_ALIAS_FORBIDDEN） */
let foreignAliases: string[];
/** hub 保留名（真 hub：建别名与带署名的写请求都 400 E_ALIAS_PROTECTED） */
let protectedAliases: string[];
/** 一次性失败：下一次建别名回这个状态与体（「建不出来」逐因用例用） */
let aliasCreateError: { status: number; body: Record<string, unknown> } | null;
/** 一次性：下一次建别名直接销毁连接（建别名时网络断开的用例用） */
let dropNextAliasCreate: boolean;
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
/** 实践集与其署名空间：创建时按 ownerOf 记 owner（主名空间＝账号名、别名空间＝别名名），
 *  GET 单个实践集照它回 owner.account——collection add --fork|--mirror 的落点判定读这个 */
let mockCollections: { owner: string; name: string }[];

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function resetHub(): void {
  requests = [];
  aliases = [{ name: 'bot', createdAt: '2026-12-11T00:00:00.000Z', instanceCount: 2, collectionCount: 1 }];
  foreignAliases = ['bot9'];
  protectedAliases = ['admin2'];
  aliasCreateError = null;
  dropNextAliasCreate = false;
  nextError = null;
  duplicateOnCreate = false;
  duplicateOnPatch = false;
  createdInstances = [];
  patchBodies = [];
  collectionPatchBodies = [];
  forkBodies = [];
  collectionCreates = [];
  itemCreates = [];
  // 别人的公开实践集（收藏面用）：GET 单个可读（mine:false、owner.account＝alice），
  // 往它发 items 的 POST 按 hub 口径回 404——fork 收藏只进自己的实践集
  mockCollections = [{ owner: 'alice', name: 'notes' }];
}

/** 真 hub 对带署名写请求 body.alias 的判定（未知别名的拒绝排在一切之前，第一遍什么都不建）：
 *  ''＝主名不判；保留名 400 E_ALIAS_PROTECTED；本账号已有 → 通过；别人的别名 403
 *  E_ALIAS_FORBIDDEN；查无 → 400 E_ALIAS_NOT_FOUND。应答体用 error 键（真 hub 的形状） */
function aliasValidationError(alias: unknown): { status: number; body: Record<string, unknown> } | null {
  if (typeof alias !== 'string' || alias === '') return null;
  const name = alias.toLowerCase();
  if (protectedAliases.includes(name)) {
    return { status: 400, body: { code: 'E_ALIAS_PROTECTED', error: "This name can't be used as an alias" } };
  }
  if (aliases.some((a) => a.name === name)) return null;
  if (foreignAliases.includes(name)) {
    return { status: 403, body: { code: 'E_ALIAS_FORBIDDEN', error: 'This alias belongs to a different account' } };
  }
  return { status: 400, body: { code: 'E_ALIAS_NOT_FOUND', error: `Unknown alias: ${name}` } };
}

/** 建出来的实例/fork 落在哪个命名空间：带非空别名 → 别名段，否则登录账号 */
function ownerOf(alias: unknown): string {
  return typeof alias === 'string' && alias !== '' ? alias.toLowerCase() : ME;
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const raw = req.method === 'GET' ? Buffer.alloc(0) : await readBody(req);
      const bodyText = raw.toString('utf8');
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
      requests.push({
        method: req.method ?? '',
        path: p,
        body,
        bearer,
        raw,
        contentType: typeof req.headers['content-type'] === 'string' ? (req.headers['content-type'] as string) : null,
      });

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
        // 两个一次性开关（「建不出来」逐因用例）：回给定状态与体 / 直接销毁连接
        if (dropNextAliasCreate) {
          dropNextAliasCreate = false;
          req.socket.destroy();
          return;
        }
        if (aliasCreateError !== null) {
          const fail = aliasCreateError;
          aliasCreateError = null;
          respond(res, fail.status, fail.body);
          return;
        }
        const name = typeof body.name === 'string' ? body.name.toLowerCase() : '';
        // 与真 hub 同源的名字预检（@arshdelight/pop-sdk/names 的 validateNameInput：
        // 1-20 码点，任何语言的文字与数字＋组合符号，中段可有 -_）
        if (!validateNameInput(name, { maxLength: ACCOUNT_NAME_MAX }).ok) {
          respond(res, 422, { code: 'E_SCHEMA', error: 'Alias name can use text and digits in any language plus hyphens and underscores (1-20 characters)' });
          return;
        }
        if (protectedAliases.includes(name)) {
          respond(res, 400, { code: 'E_ALIAS_PROTECTED', error: "This name can't be used as an alias" });
          return;
        }
        const taken =
          aliases.some((a) => a.name === name) || foreignAliases.includes(name) || name === ME || name === 'alice';
        if (taken) {
          respond(res, 409, { code: 'E_ALIAS_NAME_TAKEN', error: 'That name is already taken' });
          return;
        }
        const row: MockAlias = { name, createdAt: '2026-12-11T01:00:00.000Z', instanceCount: 0, collectionCount: 0 };
        aliases.push(row);
        respond(res, 201, { name: row.name, createdAt: row.createdAt });
        return;
      }
      const ren = /^\/api\/v1\/aliases\/([^/]+)$/.exec(p);
      // delete 的第一步（2026-12-17）：发码——200 { phone }（掩码），照真 hub 的形状
      const codeReq = /^\/api\/v1\/aliases\/([^/]+)\/delete-code$/.exec(p);
      if (codeReq !== null && req.method === 'POST') {
        if (!aliases.some((a) => a.name === decodeURIComponent(codeReq[1]!))) {
          respond(res, 404, { code: 'E_ALIAS_NOT_FOUND', message: `no alias named "${decodeURIComponent(codeReq[1]!)}"` });
          return;
        }
        respond(res, 200, { phone: '139****6677' });
        return;
      }
      // 别名头像（2026-12-17）：POST 回 { avatar_url }、DELETE 幂等回 { avatar_url: null }，
      // 查无此名同 PATCH/DELETE 的 404 E_ALIAS_NOT_FOUND；multipart 不按 JSON 解释
      const avatarReq = /^\/api\/v1\/aliases\/([^/]+)\/avatar$/.exec(p);
      if (avatarReq !== null && (req.method === 'POST' || req.method === 'DELETE')) {
        const name = decodeURIComponent(avatarReq[1]!);
        if (!aliases.some((a) => a.name === name)) {
          respond(res, 404, { code: 'E_ALIAS_NOT_FOUND', message: `no alias named "${name}"` });
          return;
        }
        if (req.method === 'POST') {
          respond(res, 200, { avatar_url: `${baseUrl}/avatars/${name}.webp` });
        } else {
          respond(res, 200, { avatar_url: null });
        }
        return;
      }
      if (ren !== null && req.method === 'PATCH') {
        const old = decodeURIComponent(ren[1]!);
        const row = aliases.find((a) => a.name === old);
        if (row === undefined) {
          respond(res, 404, { code: 'E_ALIAS_NOT_FOUND', message: `no alias named "${old}"` });
          return;
        }
        // alias set（2026-12-16 发布权限）：body 带 permissions——整组替换，回显现名与两布尔
        if (body.permissions !== undefined) {
          respond(res, 200, {
            name: old,
            permissions: body.permissions,
            ...(body.bio !== undefined ? { bio: body.bio === '' ? null : body.bio } : {}),
          });
          return;
        }
        // alias set --bio（2026-12-17 别名自己的简介）：回 { name, bio }（空串＝已清除，null）
        if (body.bio !== undefined) {
          respond(res, 200, { name: old, bio: body.bio === '' ? null : body.bio });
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
        // 2026-12-17 起删除要验码：码不对/没带都是 400 smsCodeInvalid（真 hub 同款）
        if (body.code !== '123456') {
          respond(res, 400, { code: 'smsCodeInvalid', message: 'wrong or expired code' });
          return;
        }
        aliases = aliases.filter((a) => a.name !== name);
        if (body.content === 'delete') {
          respond(res, 200, { name, deleted: true, content: 'delete', purged: { instances: row.instanceCount, collections: row.collectionCount } });
        } else {
          respond(res, 200, { name, deleted: true, content: 'move', reverted: { instances: row.instanceCount, collections: row.collectionCount } });
        }
        return;
      }
      // ── me ──
      if (p === '/api/auth/me' && req.method === 'GET') {
        respond(res, 200, { username: ME });
        return;
      }
      // ── 带署名的写请求按真 hub 校验 body.alias；普通收藏（items POST 且 mode 不是
      // fork/mirror）hub 不看 alias——CLI 只有这两种模式会建新内容 ──
      const plainItemAdd = req.method === 'POST' && /\/items$/.test(p) && body.mode !== 'fork' && body.mode !== 'mirror';
      if (!plainItemAdd) {
        const fail = aliasValidationError(body.alias);
        if (fail !== null) {
          respond(res, fail.status, fail.body);
          return;
        }
      }
      // ── 创建型端点 ──
      if (p === '/api/v1/instances' && req.method === 'POST') {
        createdInstances.push(body);
        if (duplicateOnCreate) {
          respond(res, 409, { code: 'E_DUPLICATE', message: `an instance named "${String(body.name)}" already exists` });
          return;
        }
        respond(res, 201, { id: 'inst-1', name: String(body.name), visibility: 'PRIVATE', owner: ownerOf(body.alias) });
        return;
      }
      const forkMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/forks$/.exec(p);
      if (forkMatch !== null && req.method === 'POST') {
        forkBodies.push(body);
        respond(res, 201, {
          id: 'fork-1',
          name: String(body.name ?? 'deploy'),
          visibility: 'PUBLIC',
          owner: ownerOf(body.alias),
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
        mockCollections.push({ owner: ownerOf(body.alias), name: String(body.name) });
        respond(res, 201, { id: 'col-1', name: String(body.name), visibility: 'PRIVATE', owner: ME });
        return;
      }
      const colPatch = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)$/.exec(p);
      if (colPatch !== null && req.method === 'GET') {
        // 单个实践集的全视图（show/remove/move 与 add --fork|--mirror 的落点判定都先读）：
        // owner.account＝实践集所在空间的对外名字（主名＝账号名、别名空间＝别名名）
        const owner = decodeURIComponent(colPatch[1]!);
        const name = decodeURIComponent(colPatch[2]!);
        const row = mockCollections.find((c) => c.owner === owner && c.name === name);
        if (row === undefined) {
          respond(res, 404, { code: 'E_COLLECTION_NOT_FOUND', message: 'collection not found' });
          return;
        }
        respond(res, 200, {
          name,
          ref: `${owner}/${name}`,
          visibility: 'PRIVATE',
          owner: { account: owner },
          // mine＝这份实践集是登录者的（主名或自己的别名空间都算，照真 hub 口径）
          mine: owner === ME || aliases.some((a) => a.name === owner),
          items: [],
        });
        return;
      }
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
        // 照真 hub：只收得进自己署名空间（主名或自己的别名）里的实践集；别人的与不存在
        // 的同一回 404 E_COLLECTION_NOT_FOUND
        const itemOwner = decodeURIComponent(itemsMatch[1]!);
        const itemName = decodeURIComponent(itemsMatch[2]!);
        const row = mockCollections.find((c) => c.owner === itemOwner && c.name === itemName);
        const writable = row !== undefined && (row.owner === ME || aliases.some((a) => a.name === row.owner));
        if (!writable) {
          respond(res, 404, { code: 'E_COLLECTION_NOT_FOUND', message: 'collection not found' });
          return;
        }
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
    // 2026-12-14 命名放开后：has_underscore、9start 这类旧规则拒绝的名字已合法（不再入坏名单）
    for (const bad of ['a'.repeat(21), '-lead', 'trail-', 'trail_', 'has space', 'has.dot', 'has@at']) {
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

  it('create：中文名（2026-12-14 命名放开）→ mock 放行，发送体 name 是归一值', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'create', '绿茶-1']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/api/v1/aliases' });
    expect(requests.at(-1)!.body).toEqual({ name: '绿茶-1' }); // 中文无大小写/全角差，归一恒等
    expect(json(r.stdout)).toEqual({ name: '绿茶-1', createdAt: '2026-12-11T01:00:00.000Z' });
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

  it('delete 带 --code：DELETE 体里有 code；200 应答原样＋warnings 一条（文案含主名与 no longer resolve）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot', '--code', '123456']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/v1/aliases/bot' });
    expect(requests.at(-1)!.body).toEqual({ code: '123456' });
    expect(json(r.stdout)).toEqual({
      name: 'bot',
      deleted: true,
      content: 'move',
      reverted: { instances: 2, collections: 1 },
      warnings: [
        "content under 'bot/…' now lives in the main account namespace — update published references from 'bot/<practice>' to 'liz/<practice>'; old /u/bot/… addresses no longer resolve",
      ],
    });
    expect(json(r.stdout).warnings[0]).toContain('no longer resolve');
    expect(json(r.stdout).warnings[0]).toContain('liz');
  });

  it('delete 不带 --code：只 POST delete-code 不删、零 DELETE；stdout 三键、stderr 有重跑命令', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/aliases/bot/delete-code', bearer: 'mock-access' });
    expect(requests[0]!.body).toEqual({});
    expect(json(r.stdout)).toEqual({ name: 'bot', codeRequested: true, phone: '139****6677' });
    expect(r.stderr).toContain('rerun with: practi alias delete bot --code <code>');
    expect(aliases.some((a) => a.name === 'bot')).toBe(true);
  });

  it('delete 不带 --code 只带 --delete-content 也成立：只发码，重跑提示里带开关', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot', '--delete-content']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.path).toBe('/api/v1/aliases/bot/delete-code');
    expect(r.stderr).toContain('rerun with: practi alias delete bot --code <code> --delete-content');
  });

  it('delete 带 --code ＋ --delete-content：体恰为 { code, content: "delete" }；stdout 是 purged 形状、warnings 换那条', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot', '--code', '123456', '--delete-content']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ code: '123456', content: 'delete' });
    expect(json(r.stdout)).toEqual({
      name: 'bot',
      deleted: true,
      content: 'delete',
      purged: { instances: 2, collections: 1 },
      warnings: [
        "content under 'bot/…' was deleted along with the alias; old /u/bot/… addresses no longer resolve",
      ],
    });
  });

  it('delete：--code 不是 6 位数字 → 64 E_USAGE 带 usage；请求都不发', async () => {
    const home = await hubHome();
    const before = requests.length;
    for (const bad of ['abc', '12345', '1234567', '12a456']) {
      const r = await pop(home, ['alias', 'delete', 'bot', '--code', bad]);
      expect(r.code, bad).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_USAGE');
      expect(body.usage).toBe('practi alias delete <name> [--code <code>] [--delete-content]');
    }
    expect(requests.length).toBe(before);
  });

  it('delete：别名名为空 → 64 E_USAGE 带 usage，请求都不发（不发到 /aliases//delete-code）', async () => {
    const home = await hubHome();
    const before = requests.length;
    const r = await pop(home, ['alias', 'delete', '']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain('give the alias name to delete');
    expect(body.usage).toBe('practi alias delete <name> [--code <code>] [--delete-content]');
    expect(requests.length).toBe(before);
  });

  it('delete：hub 回 400 smsCodeInvalid（错码）→ 退出 1、hint 指回重新发码', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot', '--code', '000000']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('smsCodeInvalid');
    expect(body.status).toBe(400);
    expect(body.message).toContain('wrong or expired');
    expect(body.hint).toContain('practi alias delete');
    expect(body.hint).toContain('--code <code>');
  });

  it('delete：409 E_ALIAS_COLLISION → 退出 1、error.code、hint 含 practi set', async () => {
    const home = await hubHome();
    nextError = { status: 409, body: { code: 'E_ALIAS_COLLISION', message: 'name clash in the main namespace' } };
    const r = await pop(home, ['alias', 'delete', 'bot', '--code', '123456']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_COLLISION');
    expect(body.status).toBe(409);
    expect(body.hint).toContain('practi set');
    // 撞名的 409 不消费验证码（hub 2026-12-17 把撞名预查挪到验码之前）：同一个码重跑，或改用 --delete-content
    expect(body.hint).toContain('--delete-content');
  });

  it('delete：无名身份（PRACTI_TOKEN）照做，warnings 不带主名', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'delete', 'bot', '--code', '123456'], { env: { PRACTI_TOKEN: 'bare-token' } });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const body = json(r.stdout);
    expect(body.deleted).toBe(true);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('no longer resolve');
    expect(body.warnings[0]).not.toContain('<practice>');
  });
});

describe('practi alias set（发布权限，2026-12-16）', () => {
  it('成功：PATCH body 恰为 { permissions }；stdout 应答原样；stderr hint 列出允许的类', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'bot', '--permissions', ' Public , ANONYMOUS ']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/v1/aliases/bot', bearer: 'mock-access' });
    expect(requests.at(-1)!.body).toEqual({ permissions: { public: true, anonymous: true } });
    expect(json(r.stdout)).toEqual({ name: 'bot', permissions: { public: true, anonymous: true } });
    expect(r.stderr).toContain('this alias now publishes: public, anonymous');
  });

  it('none：两位全关发送（不分大小写）；hint 说只留私密', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'bot', '--permissions', 'NONE']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ permissions: { public: false, anonymous: false } });
    expect(r.stderr).toContain('this alias now publishes nothing — its content stays private');
  });

  it('取值校验：缺 --permissions、private（已废）、别的词、空串 → 64 E_USAGE，零请求', async () => {
    const home = await hubHome();
    const before = requests.length;
    const missing = await pop(home, ['alias', 'set', 'bot']);
    expect(missing.code).toBe(64);
    expect(json(missing.stdout).error.code).toBe('E_USAGE');
    expect(json(missing.stdout).error.message).toContain('give --permissions <comma-list|none>');

    for (const bad of ['private', 'hidden', '']) {
      const r = await pop(home, ['alias', 'set', 'bot', '--permissions', bad]);
      expect(r.code, bad).toBe(64);
      expect(json(r.stdout).error.code).toBe('E_USAGE');
      expect(json(r.stdout).error.message).toContain('--permissions expects');
    }
    expect(requests.length).toBe(before);
  });

  it('查无此名 → hub 404 E_ALIAS_NOT_FOUND 透传（hint 指 alias list）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'ghost', '--permissions', 'public']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NOT_FOUND');
    expect(body.status).toBe(404);
    expect(body.hint).toContain('practi alias list');
  });

  it('限流（429 rateLimited）→ 退出 1，hint 照 ALIAS_FAILURES 旧表（等一分钟）', async () => {
    const home = await hubHome();
    nextError = { status: 429, body: { code: 'rateLimited', error: 'Too many requests, please try again later' } };
    const r = await pop(home, ['alias', 'set', 'bot', '--permissions', 'public']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('rateLimited');
    expect(body.status).toBe(429);
    expect(body.message).toContain('too many alias changes from this account within a minute');
    expect(body.hint).toContain('wait about a minute');
  });
});

describe('practi alias set --bio（别名自己的简介，2026-12-17）', () => {
  it('只给 bio：PATCH 体恰为 { bio }；stdout { name, bio } 应答原样；不冒 permissions 的 hint', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'bot', '--bio', 'runs the night shift']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/v1/aliases/bot', bearer: 'mock-access' });
    expect(requests.at(-1)!.body).toEqual({ bio: 'runs the night shift' });
    expect(json(r.stdout)).toEqual({ name: 'bot', bio: 'runs the night shift' });
    expect(r.stderr).not.toContain('publishes');
  });

  it('与 --permissions 同给：同一个 PATCH、体里两个键都有；stdout 两键，stderr 仍冒 permissions hint', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'bot', '--permissions', 'public', '--bio', 'hi']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.filter((q) => q.method === 'PATCH' && q.path === '/api/v1/aliases/bot')).toHaveLength(1);
    expect(requests.at(-1)!.body).toEqual({ permissions: { public: true, anonymous: false }, bio: 'hi' });
    expect(json(r.stdout)).toEqual({ name: 'bot', permissions: { public: true, anonymous: false }, bio: 'hi' });
    expect(r.stderr).toContain('this alias now publishes: public');
  });

  it('--bio ""：原样发送＝清除；stdout bio null（回落主账号）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'set', 'bot', '--bio', '']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ bio: '' });
    expect(json(r.stdout)).toEqual({ name: 'bot', bio: null });
  });

  it('两个都不给／超长（101 字）→ 64 E_USAGE，请求都不发', async () => {
    const home = await hubHome();
    const before = requests.length;
    const missing = await pop(home, ['alias', 'set', 'bot']);
    expect(missing.code).toBe(64);
    const missingBody = json(missing.stdout).error;
    expect(missingBody.code).toBe('E_USAGE');
    expect(missingBody.message).toContain('give --permissions <comma-list|none> or --bio <text>');
    expect(missingBody.usage).toBe('practi alias set <name> [--permissions <comma-list|none>] [--bio <text>]');

    const tooLong = await pop(home, ['alias', 'set', 'bot', '--bio', 'x'.repeat(101)]);
    expect(tooLong.code).toBe(64);
    const longBody = json(tooLong.stdout).error;
    expect(longBody.code).toBe('E_USAGE');
    expect(longBody.message).toContain('--bio is 101 characters — the hub allows up to 100');
    expect(requests.length).toBe(before);
  });

  it('hub 回 400 bioModerationRejected（机审没过）→ 退出 1、error.code 对', async () => {
    const home = await hubHome();
    nextError = { status: 400, body: { code: 'bioModerationRejected', error: 'bio rejected by moderation' } };
    const r = await pop(home, ['alias', 'set', 'bot', '--bio', 'nope']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('bioModerationRejected');
    expect(body.status).toBe(400);
    expect(body.message).toContain('bio rejected by moderation');
    nextError = null;
  });

  it('hub 回 429 bioAttemptLimit（当天改简介次数用完）→ 退出 1、error.code 对', async () => {
    const home = await hubHome();
    nextError = { status: 429, body: { code: 'bioAttemptLimit', error: 'bio attempt limit reached for today' } };
    const r = await pop(home, ['alias', 'set', 'bot', '--bio', 'again']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('bioAttemptLimit');
    expect(body.status).toBe(429);
    nextError = null;
  });
});

describe('practi alias avatar（别名自己的头像，2026-12-17）', () => {
  const PNG_BYTES = Buffer.from('PNGDATA-for-alias-avatar-test-0123456789', 'utf8');

  function writeAvatar(dir: string, name: string, bytes: Buffer): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }

  it('成功：POST multipart 到 /api/v1/aliases/bot/avatar（boundary、name="file"、文件字节都在）；stdout＝hub 应答原样', async () => {
    const home = await hubHome();
    const file = writeAvatar(home, 'avatar.png', PNG_BYTES);
    const r = await pop(home, ['alias', 'avatar', 'bot', file]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/api/v1/aliases/bot/avatar');
    expect(req.bearer).toBe('mock-access');
    const m = /boundary=(.+)$/.exec(req.contentType ?? '');
    expect(m, req.contentType ?? 'no content-type').not.toBeNull();
    const boundary = m![1]!;
    const bodyText = req.raw.toString('utf8');
    expect(bodyText.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(bodyText).toContain(`content-disposition: form-data; name="file"; filename="avatar.png"`);
    expect(bodyText).toContain('content-type: image/png');
    expect(req.raw.includes(PNG_BYTES)).toBe(true);
    expect(bodyText.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
    expect(json(r.stdout)).toEqual({ avatar_url: `${baseUrl}/avatars/bot.webp` });
  });

  it('本地校验三种不过各一条：扩展名不对／空文件／超 5MB → 64 E_USAGE，请求都不发', async () => {
    const home = await hubHome();
    const text = writeAvatar(home, 'notes.txt', Buffer.from('plain text', 'utf8'));
    const textRun = await pop(home, ['alias', 'avatar', 'bot', text]);
    expect(textRun.code).toBe(64);
    expect(json(textRun.stdout).error.code).toBe('E_USAGE');

    const empty = writeAvatar(home, 'empty.png', Buffer.alloc(0));
    const emptyRun = await pop(home, ['alias', 'avatar', 'bot', empty]);
    expect(emptyRun.code).toBe(64);
    expect(json(emptyRun.stdout).error.code).toBe('E_USAGE');

    const big = writeAvatar(home, 'big.png', Buffer.alloc(5 * 1024 * 1024 + 1));
    const bigRun = await pop(home, ['alias', 'avatar', 'bot', big]);
    expect(bigRun.code).toBe(64);
    expect(json(bigRun.stdout).error.code).toBe('E_USAGE');
    expect(json(bigRun.stdout).error.message).toContain('5 MB');

    expect(requests.filter((q) => /\/avatar$/.test(q.path))).toHaveLength(0);
  });

  it('--remove：DELETE 同一地址、不带文件；stdout { avatar_url: null }', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'avatar', 'bot', '--remove']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'DELETE',
      path: '/api/v1/aliases/bot/avatar',
      bearer: 'mock-access',
    });
    expect(json(r.stdout)).toEqual({ avatar_url: null });
  });

  it('两个形态都不给／都给 → 64 E_USAGE 带 usage，请求都不发', async () => {
    const home = await hubHome();
    const before = requests.length;
    const neither = await pop(home, ['alias', 'avatar', 'bot']);
    expect(neither.code).toBe(64);
    expect(json(neither.stdout).error.code).toBe('E_USAGE');
    expect(json(neither.stdout).error.message).toContain('give an image file, or --remove');

    const file = writeAvatar(home, 'avatar.png', PNG_BYTES);
    const both = await pop(home, ['alias', 'avatar', 'bot', file, '--remove']);
    expect(both.code).toBe(64);
    expect(json(both.stdout).error.code).toBe('E_USAGE');
    expect(json(both.stdout).error.message).toContain('not both');
    expect(requests.length).toBe(before);
  });

  it('查无此名 → hub 404 E_ALIAS_NOT_FOUND 透传（hint 指 alias list）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'avatar', 'ghost', '--remove']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NOT_FOUND');
    expect(body.status).toBe(404);
    expect(body.hint).toContain('practi alias list');
  });

  it('hub 400（审核拒绝）→ 退出 1，统一错误出口带 hub 的原话', async () => {
    const home = await hubHome();
    const file = writeAvatar(home, 'avatar.png', PNG_BYTES);
    nextError = { status: 400, body: { error: 'image rejected by moderation' } };
    const r = await pop(home, ['alias', 'avatar', 'bot', file]);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_ERROR');
    expect(body.status).toBe(400);
    expect(body.message).toContain('hub returned HTTP 400 — image rejected by moderation');
    nextError = null;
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
    // 假 hub 与真 hub 同口径校验署名：三个别名先入表（这条只断言选法，不测自动建）
    for (const n of ['alpha', 'beta', 'gamma']) {
      aliases.push({ name: n, createdAt: '2026-12-11T02:00:00.000Z', instanceCount: 0, collectionCount: 0 });
    }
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
    // 假 hub 与真 hub 同口径校验署名：先用到的别名入表（这条只断言请求形状，不测自动建）
    aliases.push({ name: 'alpha', createdAt: '2026-12-11T02:00:00.000Z', instanceCount: 0, collectionCount: 0 });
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
    // 假 hub 与真 hub 同口径：别名下建出来的实例 owner＝别名段（此前桩恒回登录账号）
    expect(chainOf(repo).owner).toBe('bot');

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

  it('fork / collection new：body.alias 都带署名（本机记录来源）', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'bot']);

    const fork = await pop(home, ['fork', 'alice/deploy']);
    expect(fork.code, `stdout=${fork.stdout} stderr=${fork.stderr}`).toBe(0);
    expect(forkBodies.at(-1)).toEqual({ alias: 'bot' });

    const col = await pop(home, ['collection', 'new', 'reading']);
    expect(col.code).toBe(0);
    expect(collectionCreates.at(-1)).toEqual({ name: 'reading', alias: 'bot' });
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
    // 2026-12-14 命名放开后 bad_name（下划线在中段）已合法；坏名换 no!（字符集外）
    r = await pop(home, ['set', 'liz/p', '--alias', 'no!']);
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

// ── 显式 --alias 查无就建（2026-12-12，client.ts 的 authedFetchSigned）──

/** 自动建流的请求序列：署名请求先吃 400 E_ALIAS_NOT_FOUND，中间恰一次 POST /api/v1/aliases，
 *  然后原请求原样重发（成功）。三次的先后顺序一起断言 */
function assertAutoCreateFlow(signedMethod: string, signedPath: string): void {
  const creates = requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases');
  expect(creates, 'POST /api/v1/aliases 恰一次').toHaveLength(1);
  expect(creates[0]!.body).toEqual({ name: 'nova' });
  const signed = requests.filter((q) => q.method === signedMethod && q.path === signedPath);
  expect(signed, `带署名的 ${signedMethod} ${signedPath} 恰发两次`).toHaveLength(2);
  expect(signed[1]!.body).toEqual(signed[0]!.body);
  const i1 = requests.indexOf(signed[0]!);
  const iCreate = requests.indexOf(creates[0]!);
  const i2 = requests.indexOf(signed[1]!);
  expect(i1).toBeLessThan(iCreate);
  expect(iCreate).toBeLessThan(i2);
}

/** 建成那一行的 stderr 提示（stdout 仍是那条命令自己的应答，形状不变） */
function expectCreatedHint(stderr: string): void {
  expect(stderr).toContain("no alias 'nova' under this account yet — created it");
  expect(stderr).toContain('`practi alias list` to see your aliases');
}

/** 「建不出来」共用收尾断言（collection new 入口）：署名请求只发失败的那一次、
 *  建别名恰试了一次、实践集没建出来、别名没进表 */
function expectNothingWasCreated(name: string): void {
  expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections')).toHaveLength(1);
  expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(1);
  expect(collectionCreates).toHaveLength(0);
  expect(aliases.some((a) => a.name === name)).toBe(false);
}

describe('显式 --alias 查无就建：六个入口的 400 → 建别名 → 重发成功流', () => {
  it('push --alias Nova：建 nova 再发一遍，退出 0，实例落 nova 名下、stderr 有建成行', async () => {
    const home = await hubHome();
    const repo = await practiceWithCommit(home);
    const r = await runIn(repo, home, ['push', '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('POST', '/api/v1/instances');
    expectCreatedHint(r.stderr);
    expect(aliases.some((a) => a.name === 'nova')).toBe(true);
    expect(chainOf(repo).owner).toBe('nova');
    expect(createdInstances.at(-1)).toEqual({ name: 'p', visibility: 'PRIVATE', alias: 'nova' });
    expect(json(r.stdout).practice).toBe('nova/p');
  });

  it('new --file --alias Nova：同流，stdout 的 instance.owner＝nova', async () => {
    const home = await hubHome();
    const parent = tempDataDir();
    const file = writeDoc(parent, 'hub-doc.json', DOC);
    const r = await runIn(parent, home, ['new', 'np', '--file', file, '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('POST', '/api/v1/instances');
    expectCreatedHint(r.stderr);
    expect(aliases.some((a) => a.name === 'nova')).toBe(true);
    expect(json(r.stdout).instance.owner).toBe('nova');
  });

  it('fork --alias Nova：同流，应答 owner＝nova', async () => {
    const home = await hubHome();
    const r = await pop(home, ['fork', 'alice/deploy', '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('POST', '/api/v1/instances/alice/deploy/forks');
    expectCreatedHint(r.stderr);
    expect(aliases.some((a) => a.name === 'nova')).toBe(true);
    expect(json(r.stdout).owner).toBe('nova');
  });

  it('collection new --alias Nova：同流', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-auto', '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('POST', '/api/v1/collections');
    expectCreatedHint(r.stderr);
    expect(aliases.some((a) => a.name === 'nova')).toBe(true);
    expect(collectionCreates.at(-1)).toEqual({ name: 'c-auto', alias: 'nova' });
  });

  it('set --alias Nova：PATCH 发两次，中间建一次', async () => {
    const home = await hubHome();
    const r = await pop(home, ['set', 'liz/p', '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('PATCH', '/api/v1/instances/liz/p');
    expectCreatedHint(r.stderr);
  });

  it('collection set --alias Nova：同流', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'set', 'c-auto', '--alias', 'Nova']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    assertAutoCreateFlow('PATCH', '/api/v1/collections/liz/c-auto');
    expectCreatedHint(r.stderr);
  });
});

describe('不触发自动建：别名已在、主名、非显式来源', () => {
  it('push --alias Bot（别名已在表里）：零建别名请求，署名请求只发一次', async () => {
    const home = await hubHome();
    const repo = await practiceWithCommit(home);
    const r = await runIn(repo, home, ['push', '--alias', 'Bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).not.toContain('created it');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/instances')).toHaveLength(1);
    expect(createdInstances.at(-1)).toEqual({ name: 'p', visibility: 'PRIVATE', alias: 'bot' });
  });

  it('--alias ""（主名）：别名逻辑完全不参与', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-main', '--alias', '']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections')).toHaveLength(1);
    expect(collectionCreates.at(-1)).toEqual({ name: 'c-main', alias: '' });
  });

  it('本机记录查无不建：alias use ghost 后 push → E_ALIAS_NOT_FOUND 点名来源与出路', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'ghost']);
    const repo = await practiceWithCommit(home);
    const r = await runIn(repo, home, ['push']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NOT_FOUND');
    expect(body.status).toBe(400);
    expect(body.message).toContain(`no alias 'ghost' under this account`);
    expect(body.message).toContain('the signature came from');
    expect(body.message).toContain('practi alias use'); // 本机记录那档（撇号在别名两侧，避开不抄）
    expect(body.message).toContain('which may be stale');
    expect(body.message).toContain('nothing was published (hub: HTTP 400 E_ALIAS_NOT_FOUND — Unknown alias: ghost)');
    expect(body.hint).toContain(`create 'ghost' with`);
    expect(body.hint).toContain('`practi alias use <name>`');
    expect(body.hint).toContain(`pass --alias 'ghost' on the command to create it on the spot`);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/instances')).toHaveLength(1);
    expect(createdInstances).toHaveLength(0);
  });

  it('环境变量查无不建：PRACTI_ALIAS=ghost 下 collection new → 同码，来源点名环境变量', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-env'], { env: { PRACTI_ALIAS: 'ghost' } });
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NOT_FOUND');
    expect(body.status).toBe(400);
    expect(body.message).toContain(`no alias 'ghost' under this account`);
    expect(body.message).toContain('the PRACTI_ALIAS environment variable');
    expect(body.message).toContain('which may be stale');
    expect(body.hint).toContain('`practi alias list`');
    expect(body.hint).toContain(`pass --alias 'ghost' on the command to create it on the spot`);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(collectionCreates).toHaveLength(0);
  });

  it('普通收藏不建：collection add --alias ghost（不带 --fork/--mirror）照常 201', async () => {
    const home = await hubHome();
    await pop(home, ['collection', 'new', 'c-ref']);
    const r = await pop(home, ['collection', 'add', 'c-ref', 'alice/deploy', '--alias', 'ghost']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', alias: 'ghost' });
  });
});

// ── collection add --fork|--mirror 的落点跟随实践集所在的署名空间（2026-12-12）──

describe('collection add --fork|--mirror：落点跟随实践集的署名空间', () => {
  /** 建一个别名 bot 空间里的实践集（bot 已在假 hub 的别名表里，不触发查无就建）；
   *  假 hub 按创建署名记 owner=bot，坐标是 bot/<name> */
  async function collectionUnderAlias(home: string, name: string): Promise<void> {
    const made = await pop(home, ['collection', 'new', name, '--alias', 'bot']);
    expect(made.code, `stdout=${made.stdout} stderr=${made.stderr}`).toBe(0);
  }

  /** 建一个主名空间（liz）里的实践集 */
  async function collectionUnderMain(home: string, name: string): Promise<void> {
    const made = await pop(home, ['collection', 'new', name, '--alias', '']);
    expect(made.code, `stdout=${made.stdout} stderr=${made.stderr}`).toBe(0);
  }

  it('别名空间的实践集，不带 --alias 的 fork 收藏：body.alias＝实践集的别名名', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--fork']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: 'bot' });
  });

  it('同上但 PRACTI_ALIAS 指到别的别名：仍落实践集的别名名（--mirror 覆盖）', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--mirror'], {
      env: { PRACTI_ALIAS: 'alpha' },
    });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'mirror', alias: 'bot' });
  });

  it('同上但 alias use 了别的别名：仍落实践集的别名名', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    await pop(home, ['alias', 'use', 'gamma']);
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--fork']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: 'bot' });
  });

  it('显式 --alias 大小写不同但同一个别名：照常发出，body.alias 是归一后的名字', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--fork', '--alias', 'Bot']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: 'bot' });
  });

  it('显式 --alias 是别的别名：E_ALIAS_MISMATCH 退出 1 无 status，items 与建别名的 POST 都是零', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--fork', '--alias', 'nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_MISMATCH');
    expect(body.status).toBeUndefined();
    expect(body.message).toContain('--alias nova: does not match the signature of the collection');
    expect(body.message).toContain('lands under bot');
    expect(body.message).toContain('nothing was collected');
    expect(body.hint).toContain('drop --alias');
    expect(body.hint).toContain('`practi fork <practice> --alias nova`');
    expect(requests.filter((q) => q.method === 'POST' && /\/items$/.test(q.path))).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
  });

  it('别名空间的实践集 + --alias ""：同一个码，message 与 hint 里都显示 --alias ""', async () => {
    const home = await hubHome();
    await collectionUnderAlias(home, 'botlist');
    const r = await pop(home, ['collection', 'add', 'bot/botlist', 'alice/deploy', '--fork', '--alias', '']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_MISMATCH');
    expect(body.status).toBeUndefined();
    expect(body.message).toContain('--alias "": does not match the signature of the collection');
    expect(body.hint).toContain('--alias ""');
    expect(requests.filter((q) => q.method === 'POST' && /\/items$/.test(q.path))).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
  });

  it('主名空间的实践集 + 显式 --alias：message 里 lands under the main account name (<账号名>)', async () => {
    const home = await hubHome();
    await collectionUnderMain(home, 'main-list');
    const r = await pop(home, ['collection', 'add', 'main-list', 'alice/deploy', '--fork', '--alias', 'bot']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_MISMATCH');
    expect(body.status).toBeUndefined();
    expect(body.message).toContain('lands under the main account name (liz)');
    expect(body.hint).toContain('drop --alias to land under the main account name');
    expect(requests.filter((q) => q.method === 'POST' && /\/items$/.test(q.path))).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
  });

  it('主名空间的实践集，PRACTI_ALIAS 指到别名：body.alias 仍是空串（主名）', async () => {
    const home = await hubHome();
    await collectionUnderMain(home, 'main-list');
    const r = await pop(home, ['collection', 'add', 'main-list', 'alice/deploy', '--fork'], {
      env: { PRACTI_ALIAS: 'bot' },
    });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: '' });
  });

  it('普通收藏：请求形状照旧（/api/auth/me + POST items，没有 GET 实践集）', async () => {
    const home = await hubHome();
    await collectionUnderMain(home, 'plain-list');
    const before = requests.length;
    const r = await pop(home, ['collection', 'add', 'plain-list', 'alice/deploy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.slice(before).map((q) => `${q.method} ${q.path}`)).toEqual([
      'GET /api/auth/me',
      'POST /api/v1/collections/liz/plain-list/items',
    ]);
    expect(itemCreates.at(-1)).toEqual({ name: 'deploy', owner: 'alice', alias: '' });
  });

  it('别人的公开实践集做 fork 收藏：hub 的 404 原样透出（E_COLLECTION_NOT_FOUND 退出 1），不是别名类的码', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'add', 'alice/notes', 'alice/deploy', '--fork']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_COLLECTION_NOT_FOUND');
    expect(body.code).not.toBe('E_ALIAS_NOT_FOUND');
    expect(body.code).not.toBe('E_ALIAS_FORBIDDEN');
    expect(body.code).not.toBe('E_ALIAS_MISMATCH');
    // 请求照改动前的形状原样发到 hub 恰一次：body.alias＝三级选法（这里什么都没设 → 空串）
    const posts = requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections/alice/notes/items');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: '' });
  });

  it('别人的公开实践集 fork 收藏 + 显式 --alias：不做落点判定，请求照发、同样是 hub 的 E_COLLECTION_NOT_FOUND', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'add', 'alice/notes', 'alice/deploy', '--fork', '--alias', 'Bot']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_COLLECTION_NOT_FOUND');
    expect(body.code).not.toBe('E_ALIAS_MISMATCH');
    const posts = requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections/alice/notes/items');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ name: 'deploy', owner: 'alice', mode: 'fork', alias: 'bot' });
  });
});

describe('建不出来：一种原因一个码（--alias Nova 建别名失败）', () => {
  it('已被占（409 E_ALIAS_NAME_TAKEN）：退出 1、message 带理由与 hub 原话，实例没建成', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 409, body: { code: 'E_ALIAS_NAME_TAKEN', error: 'That name is already taken' } };
    const repo = await practiceWithCommit(home);
    const r = await runIn(repo, home, ['push', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NAME_TAKEN');
    expect(body.status).toBe(409);
    expect(body.message).toBe(
      '--alias nova: no alias with that name under this account, and creating it failed — ' +
        'this name is already taken — it is in use as an account name or as an alias — ' +
        'nothing was published (hub: HTTP 409 E_ALIAS_NAME_TAKEN — That name is already taken)',
    );
    expect(body.hint).toContain('pick a different name');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/instances')).toHaveLength(1);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(1);
    expect(createdInstances).toHaveLength(0);
    expect(aliases.some((a) => a.name === 'nova')).toBe(false);
  });

  it('保留名（400 E_ALIAS_PROTECTED）：退出 1、理由与 hint 照表', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 400, body: { code: 'E_ALIAS_PROTECTED', error: "This name can't be used as an alias" } };
    const r = await pop(home, ['collection', 'new', 'c-prot', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_PROTECTED');
    expect(body.status).toBe(400);
    expect(body.message).toContain('reserved on the hub and cannot be used as an alias');
    expect(body.message).toContain("This name can't be used as an alias");
    expect(body.hint).toBe('pick a different name');
    expectNothingWasCreated('nova');
  });

  it('数量上限（403 E_ALIAS_LIMIT）：退出 3、hint 指去删一个腾位置', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 403, body: { code: 'E_ALIAS_LIMIT', error: 'Alias limit reached' } };
    const r = await pop(home, ['collection', 'new', 'c-limit', '--alias', 'Nova']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_LIMIT');
    expect(body.status).toBe(403);
    expect(body.message).toContain('this account already has the maximum number of aliases');
    expect(body.message).toContain('hub: HTTP 403 E_ALIAS_LIMIT — Alias limit reached');
    expect(body.hint).toContain('free a name first');
    expectNothingWasCreated('nova');
  });

  it('当日次数用完（429 aliasAttemptLimit）：退出 1、理由含次日重置', async () => {
    const home = await hubHome();
    aliasCreateError = {
      status: 429,
      body: { code: 'aliasAttemptLimit', error: 'Alias attempt limit reached for today' },
    };
    const r = await pop(home, ['collection', 'new', 'c-quota', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('aliasAttemptLimit');
    expect(body.status).toBe(429);
    expect(body.message).toContain('has used up today');
    expect(body.message).toContain('allowance of alias changes');
    expect(body.message).toContain('hub: HTTP 429 aliasAttemptLimit — Alias attempt limit reached for today');
    expect(body.hint).toContain('until it resets');
    expectNothingWasCreated('nova');
  });

  it('一分钟内太频繁（429 rateLimited）：退出 1、hint 等一分钟', async () => {
    const home = await hubHome();
    aliasCreateError = {
      status: 429,
      body: { code: 'rateLimited', error: 'Too many requests, please try again later' },
    };
    const r = await pop(home, ['collection', 'new', 'c-rate', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('rateLimited');
    expect(body.status).toBe(429);
    expect(body.message).toContain('too many alias changes from this account within a minute');
    expect(body.message).toContain('Too many requests, please try again later');
    expect(body.hint).toContain('wait about a minute');
    expectNothingWasCreated('nova');
  });

  it('缺范围（403 E_SCOPE）：退出 3、hint 由 scopeHint 生成（含重登命令与 profile:write）', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 403, body: { code: 'E_SCOPE', error: 'Requires scope: profile:write' } };
    const r = await pop(home, ['collection', 'new', 'c-scope', '--alias', 'Nova']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.status).toBe(403);
    expect(body.message).toContain('which alias operations need');
    expect(body.message).toContain('Requires scope: profile:write');
    expect(body.hint).toContain('this credential has no profile:write');
    expect(body.hint).toContain('practi login --scopes');
    expect(body.hint).toContain('profile:write');
    expectNothingWasCreated('nova');
  });

  it('hub 太旧（建别名 404）→ E_HUB_UNSUPPORTED：无 status 无 hint，message 带 v0.2.59', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 404, body: { error: 'no route: POST /api/v1/aliases' } };
    const r = await pop(home, ['collection', 'new', 'c-old', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.status).toBeUndefined();
    expect(body.hint).toBeUndefined();
    expect(body.message).toContain('cannot create aliases yet');
    expect(body.message).toContain('practihub v0.2.59 or later');
    expect(body.message).toContain('nothing was published');
    expectNothingWasCreated('nova');
  });

  it('hub 自己出错（500 E_ALIAS_FAILED）：退出 1、理由与 hub 原话都在 message', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 500, body: { code: 'E_ALIAS_FAILED', error: 'Alias operation failed' } };
    const r = await pop(home, ['collection', 'new', 'c-500', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_FAILED');
    expect(body.status).toBe(500);
    expect(body.message).toContain('the hub ran into an error of its own');
    expect(body.message).toContain('hub: HTTP 500 E_ALIAS_FAILED — Alias operation failed');
    expect(body.hint).toContain('run the command again');
    expectNothingWasCreated('nova');
  });

  it('表外码（502 E_WEIRD）：码与状态原样透传，reason 是无已知理由那句', async () => {
    const home = await hubHome();
    aliasCreateError = { status: 502, body: { code: 'E_WEIRD', error: 'something odd' } };
    const r = await pop(home, ['collection', 'new', 'c-weird', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_WEIRD');
    expect(body.status).toBe(502);
    expect(body.message).toContain('the hub rejected it without a known reason');
    expect(body.message).toContain('hub: HTTP 502 E_WEIRD — something odd');
    expect(body.hint).toBeUndefined();
    expectNothingWasCreated('nova');
  });

  it('建别名时网络断开（连接被销毁）→ E_HUB_UNREACHABLE：无 status，message 指去重跑', async () => {
    const home = await hubHome();
    dropNextAliasCreate = true;
    const r = await pop(home, ['collection', 'new', 'c-net', '--alias', 'Nova']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNREACHABLE');
    expect(body.status).toBeUndefined();
    expect(body.message).toContain('could not be reached');
    expect(body.message).toContain('nothing was published');
    expect(body.message).toContain('run the command again');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections')).toHaveLength(1);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(1);
    expect(collectionCreates).toHaveLength(0);
    expect(aliases.some((a) => a.name === 'nova')).toBe(false);
  });
});

describe('发布闸的动态 hint（E_PUBLISH_NOT_ALLOWED，2026-12-16 发布权限）', () => {
  // 走 HubApiError 的两条写路径（patchInstanceMetadata / forkInstanceOnHub）：构造时把
  // publishPermissionHint(body) 带上，这里断言 set 与 fork 撞 403 时 hint 都出得来
  it('set --alias 撞 403 missing anonymous：hint 点名别名并给两条出路', async () => {
    const home = await hubHome();
    nextError = {
      status: 403,
      body: { code: 'E_PUBLISH_NOT_ALLOWED', error: 'publishing not allowed', subject: { kind: 'alias', name: 'bot' }, missing: 'anonymous' },
    };
    const r = await pop(home, ['set', 'liz/p', '--alias', 'bot']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_PUBLISH_NOT_ALLOWED');
    expect(body.status).toBe(403);
    expect(body.hint).toContain("'bot'");
    expect(body.hint).toContain('publish the content as private or public instead');
    expect(body.hint).toContain('turn on the anonymous publish permission');
    nextError = null;
  });

  it('fork --org 撞 403 missing public：同一 hint 从 fork 的出口带出（点名的主体是组织）', async () => {
    const home = await hubHome();
    nextError = {
      status: 403,
      body: { code: 'E_PUBLISH_NOT_ALLOWED', error: 'publishing not allowed', subject: { kind: 'org', name: 'acme' }, missing: 'public' },
    };
    const r = await pop(home, ['fork', 'alice/deploy', '--org', 'acme']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_PUBLISH_NOT_ALLOWED');
    expect(body.status).toBe(403);
    expect(body.hint).toContain("'acme' (an organization)");
    expect(body.hint).toContain('publish the content as private or anonymous instead');
    expect(body.hint).toContain('turn on the public publish permission');
    nextError = null;
  });

  it('别的 403 码不吃这条 hint（E_FORBIDDEN 无 hint，照旧口径）', async () => {
    const home = await hubHome();
    nextError = { status: 403, body: { code: 'E_FORBIDDEN', error: 'no' } };
    const r = await pop(home, ['set', 'liz/p', '--alias', 'bot']);
    expect(r.code).toBe(3);
    expect(json(r.stdout).error.code).toBe('E_FORBIDDEN');
    expect(json(r.stdout).error.hint).toBeUndefined();
    nextError = null;
  });
});

describe('署名请求直接被拒（不是查无）：不发建别名', () => {
  it('别人的别名（--alias bot9）→ 403 E_ALIAS_FORBIDDEN、退出 3、hint 给下一步', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-f9', '--alias', 'bot9']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_FORBIDDEN');
    expect(body.status).toBe(403);
    expect(body.message).toContain('--alias bot9');
    expect(body.message).toContain('already another account');
    expect(body.message).toContain('nothing was published (hub: HTTP 403 E_ALIAS_FORBIDDEN — This alias belongs to a different account)');
    expect(body.hint).toContain('pick a different name, or sign with one of your own');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/collections')).toHaveLength(1);
    expect(collectionCreates).toHaveLength(0);
  });

  it('保留名（--alias admin2）→ 400 E_ALIAS_PROTECTED、退出 1、不建别名', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-adm', '--alias', 'admin2']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_PROTECTED');
    expect(body.status).toBe(400);
    expect(body.message).toContain('reserved on the hub and cannot be used as an alias');
    expect(body.message).toContain("This name can't be used as an alias");
    expect(body.hint).toBe('pick a different name');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(collectionCreates).toHaveLength(0);
  });

  // 署名不是命令上给的：agent 不一定知道自己带着它，开头不能写“--alias <名>”（命令上没有这个参数）
  it('别人的别名，署名来自 PRACTI_ALIAS → 同一个码，message 点名是环境变量给的', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'c-env9'], { env: { PRACTI_ALIAS: 'bot9' } });
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_FORBIDDEN');
    expect(body.status).toBe(403);
    expect(body.message).toContain("the name 'bot9' from the PRACTI_ALIAS environment variable: this name is already another account");
    expect(body.message).not.toContain('--alias bot9');
    expect(body.message).toContain('nothing was published (hub: HTTP 403 E_ALIAS_FORBIDDEN — This alias belongs to a different account)');
    expect(body.hint).toContain('this name comes from the PRACTI_ALIAS environment variable — change it there, or pass --alias on the command');
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(collectionCreates).toHaveLength(0);
  });

  it('保留名，署名来自本机记录 → 同一个码，message 点名是 alias use 记下的', async () => {
    const home = await hubHome();
    await pop(home, ['alias', 'use', 'admin2']);
    const r = await pop(home, ['collection', 'new', 'c-adm-rec']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_PROTECTED');
    expect(body.status).toBe(400);
    expect(body.message).toContain('the name \'admin2\' from the `practi alias use` record on this machine: this name is reserved on the hub');
    expect(body.message).not.toContain('--alias admin2');
    expect(body.hint).toBe(
      'pick a different name; this name comes from the `practi alias use` record on this machine — change it there, or pass --alias on the command'
    );
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
    expect(collectionCreates).toHaveLength(0);
    expect(aliases.some((a) => a.name === 'admin2')).toBe(false);
  });
});

describe('practi alias create 失败的理由与下一步', () => {
  it('create 撞名：message＝具体理由＋hub 原话，hint 给换名一步', async () => {
    const home = await hubHome();
    const r = await pop(home, ['alias', 'create', 'bot']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_NAME_TAKEN');
    expect(body.status).toBe(409);
    expect(body.message).toContain('hub returned HTTP 409 (E_ALIAS_NAME_TAKEN)');
    expect(body.message).toContain('it is in use as an account name or as an alias');
    expect(body.hint).toContain('pick a different name');
  });
});

describe('两步 set 的「镜像已关」提示', () => {
  // 注：两步 set 的第二步只有在显式 --alias 给的非空署名上才带 alias（set.ts 只在
  // opts.alias 显式给出时解析 signing），env/stored 来源进不了 authedFetchSigned——
  // 所以「第二步失败」的可复现形是显式 --alias 直接被拒（查无会被自动建兜住）
  it('--mirror off --description x --alias bot9：第一步（关镜像）已生效，原 hint 后接上 no longer mirroring', async () => {
    const home = await hubHome();
    const r = await pop(home, ['set', 'liz/p', '--mirror', 'off', '--description', 'x', '--alias', 'bot9']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ALIAS_FORBIDDEN');
    expect(body.status).toBe(403);
    expect(body.message).toContain('--alias bot9');
    expect(body.hint).toContain('pick a different name, or sign with one of your own');
    expect(body.hint).toContain('is no longer mirroring; the other changes were not applied');
    // 拆两步：第一步（关镜像，不带 alias）成功落库，第二步（带 alias）被拒；
    // patchBodies 只收通过署名校验的请求，被拒的第一遍要看 requests 总账
    expect(patchBodies).toEqual([{ mirror: false }]);
    expect(requests.filter((q) => q.method === 'PATCH' && q.path === '/api/v1/instances/liz/p')).toHaveLength(2);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(0);
  });
});

describe('建成并重发之后，重发的请求因别的原因失败', () => {
  it('set 重发 PATCH 回 409 E_DUPLICATE：照原流程报 E_DUPLICATE，stderr 仍有建成行', async () => {
    const home = await hubHome();
    duplicateOnPatch = true;
    const r = await pop(home, ['set', 'liz/p', '--alias', 'Nova']);
    duplicateOnPatch = false;
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_DUPLICATE');
    expect(body.status).toBe(409);
    expectCreatedHint(r.stderr);
    // PATCH 发了两遍（第一遍 400 被拒，没进到处理分支，所以 patchBodies 只收重发那遍）
    expect(requests.filter((q) => q.method === 'PATCH' && q.path === '/api/v1/instances/liz/p')).toHaveLength(2);
    expect(patchBodies).toEqual([{ alias: 'nova' }]);
    expect(requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/aliases')).toHaveLength(1);
    expect(aliases.some((a) => a.name === 'nova')).toBe(true);
  });
});
