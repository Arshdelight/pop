import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 工作稿（practi 1.0 第 1a/1b-1 步）：new / pull / edit / ls 的 drafts 语义。
 * mock hub 打桩实例视图、单修订、按哈希读（pop/<hash>）、users/<name> 与我的实例清单——
 * 校验照真 hub（404 带 E_ 码、pop 404 话术「Document not found or not readable」）。
 * 全部走 127.0.0.1，配置家用临时目录（--data-dir + PRACTI_HOME 双保险），不碰真实 ~/.practi。
 */

/* 文档按导出形态书写（带 type——真实 hub 上的文档就是 exportSubtree 形态） */
const DOC_A = { type: 'action', name: 'Pulled practice', content: 'The first revision body.' };
const DOC_B = { type: 'action', name: 'Pulled practice v2', content: 'The second revision body.' };
const DOC_TAMPER = { type: 'action', name: 'Impostor', content: 'Not what the address says.' };
/** 合法 POP 文档（new --from 用） */
const DOC_VALID = { type: 'action', name: 'Seeded action', content: 'Body text of a seeded draft.' };

const rA = parseDocument(DOC_A).rootHash;
const rB = parseDocument(DOC_B).rootHash;

/** 带 {hash} 子引用的文档（valid 三态的 null 档） */
const DOC_REFS = { type: 'practice', name: 'With refs', op: 'seq', children: [{ hash: rA }] };

const OWNER = 'tester';
const NAME = 'tea';
const HEX_A = rA.slice('sha256:'.length);

interface Revision {
  seq: number;
  root_hash: string;
  parent_hash: string | null;
  message: string;
  created_at: string;
  status: string;
}

let server: http.Server;
let baseUrl: string;
/** 按哈希可读的文档（pop/<hash> 与 revisions/<hash> 共用一张表） */
let docs: Map<string, unknown>;
/** 实例的支链（新的在先）；测试里改它模拟「头往前走了」 */
const instances = new Map<string, Revision[]>();
/** 置真时修订端点返回冒名文档（验根失败路径） */
let tamperRev = false;
/** 置真时 pop/<hash> 返回冒名文档 */
let tamperPop = false;
/** 置真时 pop/<hash> 模拟 hub 的宽容查找：请求 rA 命中 stripped_hash，应答 rB 那一行 */
let shiftPop = false;
/** 我的实例清单行（GET /api/v1/instances 与 users/<name> 用） */
let myRows: Record<string, unknown>[];
/** 匿名实例（anonymous/<名>/<seq>）的支链 */
const anonInstances = new Map<string, Revision[]>();

const rev = (seq: number, root: string, parent: string | null, message: string): Revision => ({
  seq,
  root_hash: root,
  parent_hash: parent,
  message,
  created_at: `2026-12-19T10:0${seq}:00.000Z`,
  status: 'PRIVATE',
});

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  docs = new Map([
    [rA, DOC_A],
    [rB, DOC_B],
  ]);
  instances.set(`${OWNER}/${NAME}`, [rev(2, rB, rA, 'second revision'), rev(1, rA, null, 'first revision')]);
  anonInstances.set(`tea/2`, [rev(2, rB, rA, 'second revision'), rev(1, rA, null, 'first revision')]);
  myRows = [{ owner_account: OWNER, name: NAME, ref: `${OWNER}/${NAME}`, visibility: 'PRIVATE', revision_count: 2 }];
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;

    if (p === '/api/auth/me') {
      respond(res, 200, { username: OWNER });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'GET') {
      respond(res, 200, { results: myRows });
      return;
    }
    const usersMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(p);
    if (usersMatch && req.method === 'GET') {
      if (decodeURIComponent(usersMatch[1]!) === OWNER) respond(res, 200, { instances: myRows.map((r) => ({ ...r, owner: OWNER })) });
      else respond(res, 404, { error: 'User not found' });
      return;
    }
    const anonRevMatch = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)\/revisions\/([^/]+)$/.exec(p);
    if (anonRevMatch && req.method === 'GET') {
      const chain = anonInstances.get(`${decodeURIComponent(anonRevMatch[1]!)}/${anonRevMatch[2]}`);
      const ref = decodeURIComponent(anonRevMatch[3]!);
      const doc = chain !== undefined ? docs.get(ref) : undefined;
      if (doc !== undefined) respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE' });
      else respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
      return;
    }
    const anonMatch = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)$/.exec(p);
    if (anonMatch && req.method === 'GET') {
      const chain = anonInstances.get(`${decodeURIComponent(anonMatch[1]!)}/${anonMatch[2]}`);
      if (!chain) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name: decodeURIComponent(anonMatch[1]!),
        description: 'Anonymous instance served by the drafts mock hub',
        visibility: 'PUBLIC',
        owner: { account: 'anonymous' },
        branches: [{ name: 'main', head_hash: chain[0]?.root_hash ?? null, is_default: true }],
        branch: 'main',
        branch_head_hash: chain[0]?.root_hash ?? null,
        revisions: chain,
      });
      return;
    }
    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (revMatch && req.method === 'GET') {
      const [, owner, name, hash] = revMatch;
      const chain = instances.get(`${owner}/${name}`);
      if (!chain) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const ref = decodeURIComponent(hash);
      if (tamperRev) {
        respond(res, 200, { root_hash: ref, document: DOC_TAMPER, status: 'PRIVATE' });
        return;
      }
      const doc = docs.get(ref);
      if (doc !== undefined) respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE' });
      else respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
      return;
    }
    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (instMatch && req.method === 'GET') {
      const [, owner, name] = instMatch;
      const chain = instances.get(`${owner}/${name}`);
      if (!chain) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const wanted = url.searchParams.get('branch');
      if (wanted !== null && wanted !== 'main') {
        respond(res, 404, { error: `Branch "${wanted}" not found`, code: 'E_BRANCH_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name: decodeURIComponent(name),
        description: 'Served by the drafts mock hub',
        visibility: 'PRIVATE',
        owner: { account: owner },
        branches: [{ name: 'main', head_hash: chain[0]?.root_hash ?? null, is_default: true }],
        branch: 'main',
        branch_head_hash: chain[0]?.root_hash ?? null,
        revisions: chain,
      });
      return;
    }
    const popMatch = /^\/api\/v1\/pop\/([^/]+)$/.exec(p);
    if (popMatch && req.method === 'GET') {
      const hash = decodeURIComponent(popMatch[1]!);
      if (tamperPop) {
        respond(res, 200, { root_hash: hash, document: DOC_TAMPER });
        return;
      }
      if (shiftPop) {
        // hub 的宽容查找：请求的哈希只命中 stripped_hash → 应答那一行，root_hash ≠ 请求值
        respond(res, 200, { root_hash: rB, document: DOC_B, status: 'PRIVATE', ref_count: 0 });
        return;
      }
      const doc = docs.get(hash);
      if (doc !== undefined) {
        respond(res, 200, { root_hash: hash, document: doc, status: 'PRIVATE', ref_count: 0 });
      } else {
        // 真 hub 的 404 话术（src/lib/pop/service.ts：不泄露存在性）
        respond(res, 404, { code: 'E_NOT_FOUND', message: 'Document not found or not readable' });
      }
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

const draftFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.json`);
const metaFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.meta.json`);
const readDraft = (home: string, name: string): unknown => JSON.parse(fs.readFileSync(draftFile(home, name), 'utf8'));
const readMeta = (home: string, name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(metaFile(home, name), 'utf8')) as Record<string, unknown>;
/** 文件字节的 sha256（hex 不带前缀——meta.file_hash 存的形状） */
const hexOf = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

describe('practi new：新建工作稿（不上网）', () => {
  it('骨架：写入 spec 2.1 的 JSON＋meta（来历全空档、file_hash 是刚写文件的指纹）；stdout/stderr 照契约', async () => {
    const home = tempDataDir();
    const out = await pop(home, ['new', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const file = draftFile(home, 'tea');
    expect(json(out.stdout)).toEqual({ action: 'created', draft: 'tea', path: file });
    // 骨架是一个合法的动作节点——不写 children: []（带 children 就得至少有一个子节点）；
    // 默认带 CC-BY-4.0：公开实践没有 license 等于没授予复用权，作者看得见、可改可删
    expect(readDraft(home, 'tea')).toEqual({ name: 'tea', description: '', license: 'CC-BY-4.0' });
    expect(parseDocument(readDraft(home, 'tea')).rootHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const meta = readMeta(home, 'tea');
    expect(meta).toMatchObject({ version: 1, name: 'tea', source: null, base: null, last_push: null, pending_blobs: [] });
    expect(meta.file_hash).toBe(hexOf(file));
    expect(typeof meta.created_at).toBe('string');
    expect(out.stderr).toContain(`next: write the practice into ${file}`);
    expect(out.stderr).toMatch(/practi lint tea/);
    expect(out.stderr).toMatch(/practi push tea/);
  });

  it('--from 文件：原样写入不校验、记 file_hash；--from - 读标准输入', async () => {
    const home = tempDataDir();
    const src = path.join(tempDataDir(), 'seed.json');
    fs.writeFileSync(src, JSON.stringify(DOC_VALID), 'utf8');
    const seeded = await pop(home, ['new', '抄来的', '--from', src]);
    expect(seeded.code, `stderr=${seeded.stderr}`).toBe(0);
    expect(json(seeded.stdout).draft).toBe('抄来的');
    // --from 是作者写的文档：原样写入，空骨架的默认 license 不替它补
    expect(readDraft(home, '抄来的')).toEqual(DOC_VALID);
    expect(readMeta(home, '抄来的').file_hash).toBe(hexOf(draftFile(home, '抄来的')));

    const piped = await pop(home, ['new', 'piped', '--from', '-'], { input: JSON.stringify(DOC_A) });
    expect(piped.code, `stderr=${piped.stderr}`).toBe(0);
    expect(readDraft(home, 'piped')).toEqual(DOC_A);
    expect(readMeta(home, 'piped').file_hash).toBe(hexOf(draftFile(home, 'piped')));
  });

  it('重名 → 退出 1 E_DRAFT_EXISTS，hint 指 practi edit；非法名 → 用法错 64', async () => {
    const home = tempDataDir();
    const first = await pop(home, ['new', 'tea']);
    expect(first.code).toBe(0);
    const again = await pop(home, ['new', 'tea']);
    expect(again.code).toBe(1);
    const err = json(again.stdout).error;
    expect(err.code).toBe('E_DRAFT_EXISTS');
    expect(err.hint).toContain('practi edit tea');

    const bad = await pop(home, ['new', 'bad.name']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
    expect(json(bad.stdout).error.message).toContain('got "bad.name"');

    const long = await pop(home, ['new', 'a'.repeat(64)]);
    expect(long.code).toBe(64);
    expect(json(long.stdout).error.code).toBe('E_USAGE');
  });

  it('--from 不是 JSON、或不是 JSON 对象 → E_JSON 退出 1', async () => {
    const home = tempDataDir();
    const junk = path.join(tempDataDir(), 'junk.json');
    fs.writeFileSync(junk, '{ not json', 'utf8');
    const bad = await pop(home, ['new', 'x1', '--from', junk]);
    expect(bad.code).toBe(1);
    expect(json(bad.stdout).error.code).toBe('E_JSON');

    const arr = path.join(tempDataDir(), 'arr.json');
    fs.writeFileSync(arr, '[1,2]', 'utf8');
    const notObject = await pop(home, ['new', 'x2', '--from', arr]);
    expect(notObject.code).toBe(1);
    expect(json(notObject.stdout).error.code).toBe('E_JSON');
  });
});

describe('practi pull：实例源', () => {
  it('拉支头：文档落盘，meta 记 source（owner/name/branch/seq）与 base（seq＋根）', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout);
    expect(body.action).toBe('created');
    expect(body.draft).toBe(NAME);
    expect(body.path).toBe(draftFile(home, NAME));
    expect(body.source).toEqual({ kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null });
    expect(body.base).toEqual({ seq: 2, root_hash: rB });
    expect(readDraft(home, NAME)).toEqual(DOC_B);
    const meta = readMeta(home, NAME);
    expect(meta.source).toEqual(body.source);
    expect(meta.base).toEqual(body.base);
    expect(meta.file_hash).toBe(hexOf(draftFile(home, NAME)));
    expect(out.stderr).toContain(`next: edit ${draftFile(home, NAME)}`);
  });

  it('--rev v1 出旧版（base.seq=1）；显式稿名按给的走', async () => {
    const home = await hubHome();
    const old = await pop(home, ['pull', `${OWNER}/${NAME}`, '底稿', '--rev', 'v1']);
    expect(old.code, `stdout=${old.stdout} stderr=${old.stderr}`).toBe(0);
    expect(json(old.stdout).draft).toBe('底稿');
    expect(json(old.stdout).base).toEqual({ seq: 1, root_hash: rA });
    expect(readDraft(home, '底稿')).toEqual(DOC_A);
  });

  it('裸名＝我的实例（owner 由登录账号补上）；匿名三段记 seq；同名支上没有的 vN → 退出 1', async () => {
    const home = await hubHome();
    const bare = await pop(home, ['pull', NAME]);
    expect(bare.code, `stdout=${bare.stdout} stderr=${bare.stderr}`).toBe(0);
    expect(json(bare.stdout).source).toEqual({ kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null });

    // 匿名三段：source.seq 是那个序号，稿名取 <名>
    const anon = await pop(home, ['pull', 'anonymous/tea/2']);
    expect(anon.code, `stdout=${anon.stdout} stderr=${anon.stderr}`).toBe(0);
    expect(json(anon.stdout).draft).toBe('tea');
    expect(json(anon.stdout).source).toEqual({ kind: 'instance', owner: 'anonymous', name: 'tea', branch: 'main', seq: 2 });
    expect(json(anon.stdout).base).toEqual({ seq: 2, root_hash: rB });

    const missing = await pop(home, ['pull', `${OWNER}/${NAME}`, '--rev', 'v9']);
    expect(missing.code).toBe(1);
    expect(json(missing.stdout).error.code).toBe('E_LOCAL');
    expect(json(missing.stdout).error.message).toMatch(/no revision v9/);
  });

  it('hub 404 → 原码保留，hint 照实说「私密与不存在同答 404——确信存在先 login」', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', `${OWNER}/ghost`]);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(err.hint).toContain('not found, or private to someone else');
    expect(err.hint).toContain('practi login');
  });

  it('取回文档验根不符 → E_HUB_ERROR 拒绝，不落盘', async () => {
    const home = await hubHome();
    tamperRev = true;
    try {
      const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
      expect(out.code).toBe(1);
      const err = json(out.stdout).error;
      expect(err.code).toBe('E_HUB_ERROR');
      expect(err.message).toMatch(/hash mismatch/);
      expect(fs.existsSync(draftFile(home, NAME))).toBe(false);
    } finally {
      tamperRev = false;
    }
  });
});

describe('practi pull：哈希源', () => {
  it('裸 64-hex：稿名取前 8 位 hex，base.seq 为 null；带 sha256: 前缀同路（内容一致 → unchanged）', async () => {
    const home = await hubHome();
    const bare = await pop(home, ['pull', HEX_A]);
    expect(bare.code, `stdout=${bare.stdout} stderr=${bare.stderr}`).toBe(0);
    const body = json(bare.stdout);
    expect(body.action).toBe('created');
    expect(body.draft).toBe(HEX_A.slice(0, 8));
    expect(body.source).toEqual({ kind: 'hash', hash: rA });
    expect(body.base).toEqual({ seq: null, root_hash: rA });
    expect(readDraft(home, HEX_A.slice(0, 8))).toEqual(DOC_A);

    const prefixed = await pop(home, ['pull', rA]);
    expect(prefixed.code).toBe(0);
    expect(json(prefixed.stdout).action).toBe('unchanged');
  });

  it('哈希源与 --rev 同给 → 用法错 64；hub 上没有的哈希 → 404 带 hint', async () => {
    const home = await hubHome();
    const conflict = await pop(home, ['pull', HEX_A, '--rev', 'v1']);
    expect(conflict.code).toBe(64);
    expect(json(conflict.stdout).error.code).toBe('E_USAGE');

    const missing = await pop(home, ['pull', 'ab'.repeat(32)]);
    expect(missing.code).toBe(1);
    const err = json(missing.stdout).error;
    expect(err.code).toBe('E_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(err.hint).toContain('not found, or private to someone else');

    const tampered = await pop(home, ['pull', HEX_A]);
    expect(tampered.code).toBe(0);
    tamperPop = true;
    try {
      const out = await pop(home, ['pull', rB]);
      expect(out.code).toBe(1);
      expect(json(out.stdout).error.code).toBe('E_HUB_ERROR');
      expect(json(out.stdout).error.message).toMatch(/hash mismatch/);
    } finally {
      tamperPop = false;
    }
  });

  it('宽容查找照收：请求 rA 命中 stripped_hash、应答 rB 那一行 → 成功，base.root_hash 记应答的根', async () => {
    const home = await hubHome();
    shiftPop = true;
    try {
      const out = await pop(home, ['pull', HEX_A]);
      expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
      const body = json(out.stdout);
      expect(body.source).toEqual({ kind: 'hash', hash: rA }); // source 记请求的那个哈希
      expect(body.base).toEqual({ seq: null, root_hash: rB }); // base 记验过的应答根
      expect(readDraft(home, HEX_A.slice(0, 8))).toEqual(DOC_B);
      expect(readMeta(home, HEX_A.slice(0, 8)).base).toEqual({ seq: null, root_hash: rB });
    } finally {
      shiftPop = false;
    }
  });
});

describe('practi pull：同名工作稿三态', () => {
  it('unchanged：再拉同根不写（文档与 meta 都不动）', async () => {
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/${NAME}`]);
    const before = fs.statSync(draftFile(home, NAME)).mtimeMs;
    const metaBefore = readMeta(home, NAME);
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('unchanged');
    expect(json(out.stdout).base).toEqual({ seq: 2, root_hash: rB });
    expect(fs.statSync(draftFile(home, NAME)).mtimeMs).toBe(before);
    expect(readMeta(home, NAME)).toEqual(metaBefore);
  });

  it('updated：支头往前走、稿未改 → 文档与 meta 更新到新头', async () => {
    const home = await hubHome();
    instances.set(`${OWNER}/${NAME}`, [rev(1, rA, null, 'first revision')]);
    try {
      const first = await pop(home, ['pull', `${OWNER}/${NAME}`]);
      expect(json(first.stdout).base).toEqual({ seq: 1, root_hash: rA });
      instances.set(`${OWNER}/${NAME}`, [rev(2, rB, rA, 'second revision'), rev(1, rA, null, 'first revision')]);
      const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
      expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
      expect(json(out.stdout).action).toBe('updated');
      expect(json(out.stdout).base).toEqual({ seq: 2, root_hash: rB });
      expect(readDraft(home, NAME)).toEqual(DOC_B);
      expect(readMeta(home, NAME).base).toEqual({ seq: 2, root_hash: rB });
      expect(readMeta(home, NAME).file_hash).toBe(hexOf(draftFile(home, NAME))); // 同步点重记指纹
    } finally {
      instances.set(`${OWNER}/${NAME}`, [rev(2, rB, rA, 'second revision'), rev(1, rA, null, 'first revision')]);
    }
  });

  it('改过 → E_DRAFT_EXISTS（hint 指另起稿名）；换源同拒', async () => {
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/${NAME}`]);
    // 本地改过（内容仍是合法 POP，根不同）
    fs.writeFileSync(draftFile(home, NAME), JSON.stringify({ ...DOC_B, content: 'locally edited' }, null, 2), 'utf8');
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_DRAFT_EXISTS');
    expect(err.hint).toMatch(/pull under a new name: practi pull tester\/tea tea-2/);
    // 文档没被动过
    expect((readDraft(home, NAME) as { content: string }).content).toBe('locally edited');

    // 换源同拒：先按哈希拉同名稿（base=rA），再从实例拉（支头=rB）——来源不同不覆盖
    const hashFirst = await pop(home, ['pull', HEX_A, '同名']);
    expect(json(hashFirst.stdout).action).toBe('created');
    const other = await pop(home, ['pull', `${OWNER}/tea`, '同名']);
    expect(other.code).toBe(1);
    expect(json(other.stdout).error.code).toBe('E_DRAFT_EXISTS');
  });
});

describe('practi pull：空实践（10.2 第 5 条）', () => {
  it('空支 → 骨架工作稿（文档同 new），source 记实例与支、base null；stderr 一行指 push', async () => {
    const home = await hubHome();
    instances.set(`${OWNER}/blank`, []);
    const out = await pop(home, ['pull', `${OWNER}/blank`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      action: 'created',
      draft: 'blank',
      path: draftFile(home, 'blank'),
      source: { kind: 'instance', owner: OWNER, name: 'blank', branch: 'main', seq: null },
      base: null,
    });
    expect(readDraft(home, 'blank')).toEqual({ name: 'blank', description: '', license: 'CC-BY-4.0' });
    expect(readMeta(home, 'blank').source).toEqual({ kind: 'instance', owner: OWNER, name: 'blank', branch: 'main', seq: null });
    expect(readMeta(home, 'blank').base).toBeNull();
    expect(readMeta(home, 'blank').file_hash).toBe(hexOf(draftFile(home, 'blank')));
    expect(out.stderr).toContain('this practice has no versions yet — the next practi push blank lands here');
  });

  it('--rev 在空支上照旧报错（vN 查无 → E_LOCAL，不落盘）', async () => {
    const home = await hubHome();
    instances.set(`${OWNER}/blank2`, []);
    const out = await pop(home, ['pull', `${OWNER}/blank2`, '--rev', 'v1']);
    expect(out.code).toBe(1);
    expect(json(out.stdout).error.code).toBe('E_LOCAL');
    expect(json(out.stdout).error.message).toMatch(/no revision v1/);
    expect(fs.existsSync(draftFile(home, 'blank2'))).toBe(false);
  });
});

describe('practi edit：交回路径与状态', () => {
  it('new 出的骨架：合法动作节点 → valid true、root_hash 是骨架的根、刚建好 changed false；stdout 形状照契约', async () => {
    const home = tempDataDir();
    await pop(home, ['new', 'tea']);
    const out = await pop(home, ['edit', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      draft: 'tea',
      path: draftFile(home, 'tea'),
      source: null,
      base: null,
      changed: false,
      valid: true,
      root_hash: parseDocument({ name: 'tea', description: '', license: 'CC-BY-4.0' }).rootHash,
      last_push: null,
    });
    expect(out.stderr).not.toMatch(/practi lint tea/); // 合法、无引用——不需要 lint 提示
  });

  it('合法文档：valid true、root_hash 是当前根、刚写入 changed false；pull 来未改 → changed false、来历照报', async () => {
    const home = tempDataDir();
    const src = path.join(tempDataDir(), 'seed.json');
    fs.writeFileSync(src, JSON.stringify(DOC_VALID), 'utf8');
    await pop(home, ['new', 'seeded', '--from', src]);
    const out = await pop(home, ['edit', 'seeded']);
    expect(out.code).toBe(0);
    expect(json(out.stdout)).toMatchObject({ valid: true, root_hash: parseDocument(DOC_VALID).rootHash, changed: false });

    const hub = await hubHome();
    await pop(hub, ['pull', `${OWNER}/${NAME}`]);
    const pulled = await pop(hub, ['edit', NAME]);
    expect(pulled.code).toBe(0);
    expect(json(pulled.stdout)).toEqual({
      draft: NAME,
      path: draftFile(hub, NAME),
      source: { kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null },
      base: { seq: 2, root_hash: rB },
      changed: false,
      valid: true,
      root_hash: rB,
      last_push: null,
    });
  });

  it('改了文件 → changed true；文件坏掉 → 不报错（valid false、root_hash null、changed true）', async () => {
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/${NAME}`]);
    fs.writeFileSync(draftFile(home, NAME), JSON.stringify({ ...DOC_B, content: 'locally edited' }, null, 2), 'utf8');
    const changed = await pop(home, ['edit', NAME]);
    expect(changed.code).toBe(0);
    expect(json(changed.stdout).changed).toBe(true);
    expect(json(changed.stdout).valid).toBe(true);

    fs.writeFileSync(draftFile(home, NAME), '{ broken', 'utf8');
    const broken = await pop(home, ['edit', NAME]);
    expect(broken.code).toBe(0);
    expect(json(broken.stdout)).toMatchObject({ valid: false, root_hash: null, changed: true });
    expect(broken.stderr).toMatch(/practi lint tea/);
  });

  it('带 {hash} 子引用的文档 → valid null、root_hash null（离线算不出），stderr 提示 lint 会解析', async () => {
    const home = tempDataDir();
    await pop(home, ['new', 'refs']);
    fs.writeFileSync(draftFile(home, 'refs'), `${JSON.stringify(DOC_REFS, null, 2)}\n`, 'utf8');
    const out = await pop(home, ['edit', 'refs']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toMatchObject({ valid: null, root_hash: null, changed: true });
    expect(out.stderr).toMatch(/practi lint refs/);
    expect(out.stderr).toMatch(/\{hash\} child references/);
  });

  it('稿不存在 → 退出 1 E_DRAFT_NOT_FOUND，hint 指 practi ls；--open 没有编辑器可用 → 用法错 64', async () => {
    const home = tempDataDir();
    const ghost = await pop(home, ['edit', 'ghost']);
    expect(ghost.code).toBe(1);
    const err = json(ghost.stdout).error;
    expect(err.code).toBe('E_DRAFT_NOT_FOUND');
    expect(err.hint).toContain('practi ls');

    const noEditor = await pop(home, ['new', 'tea']);
    expect(noEditor.code).toBe(0);
    const out = await pop(home, ['edit', 'tea', '--open'], { env: { EDITOR: undefined, VISUAL: undefined } });
    expect(out.code).toBe(64);
    expect(json(out.stdout).error.code).toBe('E_USAGE');
  });

  it('--open：编辑器改完文件后重算输出；编辑器非零退出只写一行 stderr、输出照常', async () => {
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/${NAME}`]);
    const editorScript = path.join(tempDataDir(), 'draft-editor.js');
    fs.writeFileSync(
      editorScript,
      "const fs = require('node:fs');\n" +
        'fs.writeFileSync(process.argv[2], process.env.EDITOR_PAYLOAD ?? "", "utf8");\n' +
        'process.exit(Number(process.env.EDITOR_EXIT ?? "0"));\n',
      'utf8',
    );
    const editor = `"${process.execPath}" "${editorScript}"`;

    const good = await pop(home, ['edit', NAME, '--open', '--editor', editor], {
      env: { EDITOR_PAYLOAD: JSON.stringify({ ...DOC_B, content: 'edited via editor' }) },
    });
    expect(good.code, `stdout=${good.stdout} stderr=${good.stderr}`).toBe(0);
    expect(json(good.stdout).changed).toBe(true);
    expect(json(good.stdout).valid).toBe(true);
    expect(readDraft(home, NAME)).toEqual({ ...DOC_B, content: 'edited via editor' });

    const failing = await pop(home, ['edit', NAME, '--open', '--editor', editor], {
      env: { EDITOR_PAYLOAD: '{ broken', EDITOR_EXIT: '3' },
    });
    expect(failing.code, `stdout=${failing.stdout} stderr=${failing.stderr}`).toBe(0);
    expect(failing.stderr).toMatch(/editor exited with code 3/);
    expect(json(failing.stdout)).toMatchObject({ valid: false, root_hash: null, changed: true });
  });
});

describe('practi ls：列工作稿', () => {
  it('空 → { drafts: [] }，stderr 一句空态提示', async () => {
    const home = tempDataDir();
    const out = await pop(home, ['ls']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({ drafts: [] });
    expect(out.stderr).toMatch(/practi new <name>/);
  });

  it('按稿名排序；每行恰有 name/path/source/base/changed/last_push 六键；刚建好 changed false', async () => {
    const home = tempDataDir();
    await pop(home, ['new', 'beta-draft']);
    await pop(home, ['new', 'alpha-draft']);
    const out = await pop(home, ['ls']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const drafts = json(out.stdout).drafts;
    expect(drafts.map((d: { name: string }) => d.name)).toEqual(['alpha-draft', 'beta-draft']);
    for (const row of drafts) {
      expect(Object.keys(row).sort()).toEqual(['base', 'changed', 'last_push', 'name', 'path', 'source']);
      expect(row.source).toBeNull();
      expect(row.base).toBeNull();
      expect(row.changed).toBe(false);
      expect(row.last_push).toBeNull();
    }
  });

  it('带引用的工作稿 → stderr 逐稿提示 practi lint 会解析', async () => {
    const home = tempDataDir();
    await pop(home, ['new', 'refsy']);
    fs.writeFileSync(draftFile(home, 'refsy'), `${JSON.stringify(DOC_REFS, null, 2)}\n`, 'utf8');
    const out = await pop(home, ['ls']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).drafts).toHaveLength(1); // 行形状不变（没有 valid 键）
    expect(out.stderr).toMatch(/"refsy" carries \{hash\} child references/);
    expect(out.stderr).toMatch(/practi lint refsy/);
  });

  it('pull 来历进 ls 行（source/base/changed）；ls me 与 ls <自己> 走我的实例视角', async () => {
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/${NAME}`]);
    const out = await pop(home, ['ls']);
    expect(out.code).toBe(0);
    const row = json(out.stdout).drafts.find((d: { name: string }) => d.name === NAME);
    expect(row.source).toEqual({ kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null });
    expect(row.base).toEqual({ seq: 2, root_hash: rB });
    expect(row.changed).toBe(false);

    const me = await pop(home, ['ls', 'me']);
    expect(me.code, `stderr=${me.stderr}`).toBe(0);
    expect(json(me.stdout)).toEqual([{ owner: OWNER, name: NAME, ref: `${OWNER}/${NAME}`, visibility: 'PRIVATE', title: null, description: null, revisions: 2, updated: null }]);

    const self = await pop(home, ['ls', OWNER]);
    expect(self.code).toBe(0);
    expect(json(self.stdout)).toEqual(json(me.stdout));
  });
});
