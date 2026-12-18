import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl, writeDoc } from './helpers.js';

/**
 * practi lint <稿名|文件>（practi 1.0 第 1b 步，规格 2.4）：上传前自检——预检
 * （preflight.ts，lint 与 push 共用）读文档、解析 {hash} 子引用（GET /api/v1/pop/<哈希>，
 * 需要登录）、导入临时工作台、校验根子树（忽略 E_BLOB_MISSING）。**报告式**：文档本身的
 * 问题（读不到、JSON 坏、引用 404、导入被拒 E_SCHEMA/E_MEDIA_REF 等、校验问题）都进
 * errors 清单退出 1——这时 root_hash 为 null、needs/gets 为空；只有用法错（64）与
 * 未登录／缺范围（2／3）走统一错误出口。W_* 退出 0 且照 printQualityHints 打 stderr。
 * stdout 一律 { target, draft?, path, root_hash, errors, warnings, needs, gets,
 * pending_blobs }；needs/gets 是 SDK aggregateView 的 externalInputs / finalOutputs。
 * mock hub 打桩 pop/<哈希>（404 话术照真 hub），配置家用临时目录，不碰真实 ~/.practi。
 */

/* 记录质量「干净」的文档（旧 lint 测试同款形状：描述＋足量内容＋带 spec 的产出） */
const DOC_GOOD = {
  type: 'action',
  name: 'Well recorded practice',
  description: 'what this does, in one line',
  content: 'An opening paragraph that explains the point of this practice.',
  outputs: [{ name: 'migrated workspace', spec: 'exists' }],
};
/** W_ 级：合法但瘦（W_THIN_CONTENT＋W_NO_VERIFY），不拦 */
const DOC_THIN = { type: 'action', name: 'Thin practice', content: 'x' };
/** E_ 级：未知字段（parseDocument 就拒） */
const DOC_E = { type: 'action', name: 'Broken', content: 'Unknown field present.', bogus: 1 };
/** E_ 级：媒体引用悬空（导入能过 parse，resolveMediaRefs 拒） */
const DOC_MEDIA = { type: 'action', name: 'Dangling media', content: 'See ![pic](pic.png).' };
/** needs/gets：一条没被树内供给的 input、一条没被消费的 output */
const DOC_FLOW = {
  type: 'action',
  name: 'Flow practice',
  description: 'described so the root itself is not questioned',
  content: 'An opening paragraph that explains the point of this practice.',
  inputs: [{ name: 'raw material' }],
  outputs: [{ name: 'finished thing', spec: 'exists' }],
};

const DOC_LEAF = {
  type: 'action',
  name: 'Leaf step',
  content: 'Do the leaf thing carefully and verify the per-file result before moving on.',
  outputs: [{ name: 'leaf done', spec: 'exists' }],
};
const rLeaf = parseDocument(DOC_LEAF).rootHash;
/** 一层引用：children 里只有 {hash} */
const DOC_REFS_LEAF = { type: 'practice', name: 'Refs leaf', op: 'seq', children: [{ hash: rLeaf }] };
/** 两层引用：TOP → MID → LEAF（取回的文档自己还带引用，递归到底）。含引用的文档
 *  parseDocument 解不了（E_DANGLING），MID 的根用它的展开形态算——内容寻址下同根 */
const DOC_MID = { type: 'practice', name: 'Mid practice', op: 'seq', children: [{ hash: rLeaf }] };
const rMid = parseDocument({ type: 'practice', name: 'Mid practice', op: 'seq', children: [DOC_LEAF] }).rootHash;
const DOC_TOP = { type: 'practice', name: 'Top practice', op: 'seq', children: [{ hash: rMid }] };
/** 同一哈希引用两次（一次预检只取一次） */
const DOC_DUP = { type: 'practice', name: 'Dup refs', op: 'seq', children: [{ hash: rLeaf }, { hash: rLeaf }] };
/** 展开后的完整文档（根哈希在展开形态上算） */
const EXPANDED_TOP = {
  type: 'practice',
  name: 'Top practice',
  op: 'seq',
  children: [{ type: 'practice', name: 'Mid practice', op: 'seq', children: [DOC_LEAF] }],
};
const EXPANDED_LEAF_DOC = { type: 'practice', name: 'Refs leaf', op: 'seq', children: [DOC_LEAF] };

const GHOST_HASH = `sha256:${'ab'.repeat(32)}`;
const OWNER = 'tester';

interface LintBody {
  target: string;
  draft?: string;
  path: string;
  root_hash: string | null;
  errors: { code: string; message: string; hash?: string; name?: string; hint?: string }[];
  warnings: { code: string; message: string; hash?: string; name?: string; hint?: string }[];
  needs: { name: string; spec?: string; refHash: string }[];
  gets: { name: string; spec?: string; refHash: string }[];
  pending_blobs: { name: string; hash: string; mime: string; size: number }[];
}

let server: http.Server;
let baseUrl: string;
/** 按哈希可读的文档（pop/<hash>） */
const docs = new Map<string, unknown>();
/** 每次 GET pop/<hash> 记一条（同一哈希只取一次的断言用） */
let popGets: string[] = [];

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  docs.set(rLeaf, DOC_LEAF);
  docs.set(rMid, DOC_MID);
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const p = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
    const popMatch = /^\/api\/v1\/pop\/([^/]+)$/.exec(p);
    if (popMatch && req.method === 'GET') {
      const hash = decodeURIComponent(popMatch[1]!);
      popGets.push(hash);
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

/** mock hub + 已登录凭据的配置家（同 drafts.test.ts 的 hubHome） */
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

/** 手写一份 meta（blob 挂接是第 1b-2 步的事，这里直接摆 pending_blobs 进来） */
function writeMeta(home: string, name: string, pending: unknown[]): void {
  fs.writeFileSync(
    metaFile(home, name),
    JSON.stringify(
      {
        version: 1,
        name,
        created_at: '2026-12-19T00:00:00.000Z',
        file_hash: null,
        source: null,
        base: null,
        last_push: null,
        pending_blobs: pending,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

beforeEach(() => {
  popGets = [];
});

describe('lint：目标解析（稿名 vs 文件路径）', () => {
  it('按稿名：干净文档 → exit 0，errors/warnings 全空，root_hash 是文档根，gets 是它声明的产出', async () => {
    const home = await hubHome();
    await pop(home, ['new', 'lintme', '--from', writeDoc(tempDataDir(), 'good.json', DOC_GOOD)]);
    const out = await pop(home, ['lint', 'lintme']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    expect(Object.keys(body).sort()).toEqual(['draft', 'errors', 'gets', 'needs', 'path', 'pending_blobs', 'root_hash', 'target', 'warnings']);
    expect(body.target).toBe('lintme');
    expect(body.draft).toBe('lintme');
    expect(body.path).toBe(draftFile(home, 'lintme'));
    expect(body.root_hash).toBe(parseDocument(DOC_GOOD).rootHash);
    expect(body.errors).toEqual([]);
    expect(body.warnings).toEqual([]);
    expect(body.needs).toEqual([]);
    expect(body.gets).toEqual([{ name: 'migrated workspace', spec: 'exists', refHash: parseDocument(DOC_GOOD).rootHash }]);
    expect(body.pending_blobs).toEqual([]);
    expect(popGets).toEqual([]); // 没有引用就不联网
  });

  it('按文件路径：stdout 不带 draft 键，path 是解析后的文件', async () => {
    const home = await hubHome();
    const file = writeDoc(tempDataDir(), 'loose.json', DOC_GOOD);
    const out = await pop(home, ['lint', file]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    expect(Object.keys(body).sort()).toEqual(['errors', 'gets', 'needs', 'path', 'pending_blobs', 'root_hash', 'target', 'warnings']);
    expect(body.target).toBe(file);
    expect(body.path).toBe(file);
    expect(body.root_hash).toBe(parseDocument(DOC_GOOD).rootHash);
  });

  it('无引用的文档未登录也能 lint（引用解析才要凭据）', async () => {
    useHubUrl(baseUrl); // hub 指向 mock，但配置家没有凭据
    const file = writeDoc(tempDataDir(), 'clean.json', DOC_GOOD);
    const out = await pop(tempDataDir(), ['lint', file]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).root_hash).toBe(parseDocument(DOC_GOOD).rootHash);
    expect(popGets).toEqual([]);
  });

  it('工作稿不存在、路径也读不到 → 报告式 E_LOCAL 进 errors（退出 1）；缺参数 → 用法错 64', async () => {
    const home = await hubHome();
    const ghost = await pop(home, ['lint', 'ghost-draft']);
    expect(ghost.code).toBe(1);
    const body = json(ghost.stdout) as LintBody;
    expect(body.root_hash).toBeNull();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]!.code).toBe('E_LOCAL');
    expect(body.errors[0]!.message).toMatch(/cannot read/);
    expect(body.needs).toEqual([]);
    expect(body.gets).toEqual([]);

    const missing = await pop(home, ['lint', './no-such-file.json']);
    expect(missing.code).toBe(1);
    expect((json(missing.stdout) as LintBody).errors[0]!.message).toMatch(/cannot read/);

    const noArgs = await pop(home, ['lint']);
    expect(noArgs.code).toBe(64);
    expect(json(noArgs.stdout).error.code).toBe('E_USAGE');
  });
});

describe('lint：判定与两张对外清单', () => {
  it('导入被拒走报告式：未知字段 → errors[0] E_SCHEMA（退出 1、root_hash null）；悬空媒体引用 → E_MEDIA_REF', async () => {
    const home = await hubHome();
    const eOut = await pop(home, ['lint', writeDoc(tempDataDir(), 'broken.json', DOC_E)]);
    expect(eOut.code).toBe(1);
    const eBody = json(eOut.stdout) as LintBody;
    expect(eBody.root_hash).toBeNull();
    expect(eBody.errors).toHaveLength(1);
    expect(eBody.errors[0]!.code).toBe('E_SCHEMA');
    expect(eBody.errors[0]!.message).toMatch(/bogus/);
    expect(eBody.needs).toEqual([]);
    expect(eBody.gets).toEqual([]);

    const mOut = await pop(home, ['lint', writeDoc(tempDataDir(), 'media.json', DOC_MEDIA)]);
    expect(mOut.code).toBe(1);
    const mBody = json(mOut.stdout) as LintBody;
    expect(mBody.errors[0]!.code).toBe('E_MEDIA_REF');
    expect(mBody.errors[0]!.message).toMatch(/media reference/);
  });

  it('W_ 级不拦：exit 0，warnings 带 code/message/hash/name，stderr 照 printQualityHints 提示', async () => {
    const home = await hubHome();
    const out = await pop(home, ['lint', writeDoc(tempDataDir(), 'thin.json', DOC_THIN)]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    const codes = body.warnings.map((w) => w.code);
    expect(codes).toContain('W_THIN_CONTENT');
    expect(codes).toContain('W_NO_VERIFY');
    const thin = body.warnings.find((w) => w.code === 'W_THIN_CONTENT')!;
    expect(thin.name).toBe('Thin practice');
    expect(thin.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(out.stderr).toMatch(/W_THIN_CONTENT/);
  });

  it('needs 与 gets：未供给的 input 进 needs，未消费的 output 进 gets（键名照 SDK 的两张表）', async () => {
    const home = await hubHome();
    const out = await pop(home, ['lint', writeDoc(tempDataDir(), 'flow.json', DOC_FLOW)]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    const root = parseDocument(DOC_FLOW).rootHash;
    expect(body.needs).toEqual([{ name: 'raw material', refHash: root }]);
    expect(body.gets).toEqual([{ name: 'finished thing', spec: 'exists', refHash: root }]);
  });
});

describe('lint：{hash} 引用解析（preflight 与 lint 共用）', () => {
  it('一层引用：取回、落同一工作台，root_hash 按展开形态算，needs/gets 也来自展开后的树', async () => {
    const home = await hubHome();
    await pop(home, ['new', 'refsy', '--from', writeDoc(tempDataDir(), 'refs.json', DOC_REFS_LEAF)]);
    const out = await pop(home, ['lint', 'refsy']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    expect(body.root_hash).toBe(parseDocument(EXPANDED_LEAF_DOC).rootHash);
    expect(popGets).toEqual([rLeaf]);
    expect(body.errors).toEqual([]);
    // 展开后的树里那一步的产出被消费了吗？没有——gets 列它
    expect(body.gets).toEqual([{ name: 'leaf done', spec: 'exists', refHash: rLeaf }]);
  });

  it('嵌套两层引用：递归到底（TOP → MID → LEAF 各取一次）', async () => {
    const home = await hubHome();
    const file = writeDoc(tempDataDir(), 'top.json', DOC_TOP);
    const out = await pop(home, ['lint', file]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).root_hash).toBe(parseDocument(EXPANDED_TOP).rootHash);
    expect(popGets).toEqual([rMid, rLeaf]); // 先外后内，各一次
  });

  it('同一哈希只取一次：children 里引用它两次也只有一个 GET', async () => {
    const home = await hubHome();
    const out = await pop(home, ['lint', writeDoc(tempDataDir(), 'dup.json', DOC_DUP)]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(popGets).toEqual([rLeaf]);
    expect(json(out.stdout).root_hash).toBe(
      parseDocument({ type: 'practice', name: 'Dup refs', op: 'seq', children: [DOC_LEAF, DOC_LEAF] }).rootHash,
    );
  });

  it('引用 404（不存在或无权读取）→ 报告式 E_DANGLING 进 errors，hint 照实说并指 login', async () => {
    const home = await hubHome();
    const doc = { type: 'practice', name: 'Dangling', op: 'seq', children: [{ hash: GHOST_HASH }] };
    const out = await pop(home, ['lint', writeDoc(tempDataDir(), 'ghost.json', doc)]);
    expect(out.code).toBe(1);
    const body = json(out.stdout) as LintBody;
    expect(body.root_hash).toBeNull();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]!.code).toBe('E_DANGLING');
    expect(body.errors[0]!.message).toContain(GHOST_HASH);
    expect(body.errors[0]!.hint).toContain('not found, or private to someone else');
    expect(body.errors[0]!.hint).toContain('practi login');
  });

  it('带引用而未登录 → exit 2（E_NOT_LOGGED_IN），一个请求都没发出去', async () => {
    useHubUrl(baseUrl);
    const bare = tempDataDir(); // 无凭据
    await init(bare);
    const file = writeDoc(tempDataDir(), 'refs.json', DOC_REFS_LEAF);
    const out = await pop(bare, ['lint', file]);
    expect(out.code).toBe(2);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_NOT_LOGGED_IN');
    expect(popGets).toEqual([]);
  });
});

describe('lint：pending_blobs 与 W_BLOB_UNATTACHED', () => {
  it('pending_blobs 里有、文档没引用的附件 → 一条 W_BLOB_UNATTACHED（带 name/hash），清单原样回报', async () => {
    const home = await hubHome();
    const FIG = 'sha256:' + 'c'.repeat(64);
    await pop(home, ['new', 'blobby', '--from', writeDoc(tempDataDir(), 'good.json', DOC_GOOD)]);
    writeMeta(home, 'blobby', [{ name: 'a.png', hash: FIG, mime: 'image/png', size: 123 }]);
    const out = await pop(home, ['lint', 'blobby']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    const unattached = body.warnings.filter((w) => w.code === 'W_BLOB_UNATTACHED');
    expect(unattached).toHaveLength(1);
    expect(unattached[0]).toMatchObject({ name: 'a.png', hash: FIG });
    expect(unattached[0]!.hint).toMatch(/practi blob add/);
    expect(body.pending_blobs).toEqual([{ name: 'a.png', hash: FIG, mime: 'image/png', size: 123 }]);
    expect(out.stderr).toMatch(/W_BLOB_UNATTACHED/);
    expect(out.stderr).toMatch(/a\.png/);
  });

  it('文档引用了的附件不发 W_BLOB_UNATTACHED', async () => {
    const home = await hubHome();
    const FIG = 'sha256:' + 'd'.repeat(64);
    const doc = {
      type: 'action',
      name: 'Attached practice',
      description: 'what this does, in one line',
      content: 'See ![chart](a.png) for the chart this practice produces and checks.',
      attachments: [{ name: 'a.png', hash: FIG, mime: 'image/png', size: 456 }],
    };
    await pop(home, ['new', 'attached', '--from', writeDoc(tempDataDir(), 'attached.json', doc)]);
    writeMeta(home, 'attached', [{ name: 'a.png', hash: FIG, mime: 'image/png', size: 456 }]);
    const out = await pop(home, ['lint', 'attached']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as LintBody;
    expect(body.warnings.filter((w) => w.code === 'W_BLOB_UNATTACHED')).toEqual([]);
    expect(body.pending_blobs).toHaveLength(1);
  });
});
