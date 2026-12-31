import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalOrigin, computeContentHash, computeNodeHash, parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl, writeDoc } from './helpers.js';

/**
 * practi outdated（POP 3.0.0 上游更新发现，3 号规格 §5.3 的客户端）：对着假 hub 打桩
 * POST /api/v1/pop/lineage/check 与 GET /api/v1/pop/<hash>。覆盖：分批（>50）、direction
 * 由所在数组映射、只取 upstream=true、三路收集（自 children／siblings＋声明父 children
 * 去掉叶子自身，未公开改写叶子靠父路报出）、来路闭包排除（自己来路里的哈希不报）、
 * 按 latest_hash 去重、interface_compatible 三态、E_HUB_UNSUPPORTED（旧 hub 404）、
 * 无更新、哈希形/地址形/稿名形（1.0：稿名走 lint 同款预检算根哈希；进文件夹的用法已退役）、
 * --choose 的前缀展开与坏选择、content_hash 排除（2026-12-19：行与叶子的步骤本体哈希相同＝
 * 只差接线或来路，不报）、输出拆 successors／siblingHints 两数组（2026-12-31；children 方向
 * 豁免 25b 时间闸＝圆桌定案 D，缺 created_at 的宁多报）。
 */

const ME = { username: 'tester' };

/** 地址形测试用的支头（null=不服务该端点内容） */
let addrHead: string | null = null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** check 的一次应答配置：body.hashes → 逐输入的 children/siblings 行（upstream 显式给） */
type CheckRow = { hash: string; name: string; upstream: boolean; content_hash?: string; source?: Record<string, unknown> };
interface CheckResult {
  children?: CheckRow[];
  siblings?: CheckRow[];
  children_has_more?: boolean;
  siblings_has_more?: boolean;
}
interface MockState {
  /** 输入哈希 → 应答形状（没配的输入=空形状）；每次 POST 后清空断言用计数 */
  plan: Map<string, CheckResult>;
  /** GET /api/v1/pop/<hash> 的文档表 */
  docs: Map<string, unknown>;
  /** GET /api/v1/pop/<hash> 信封的 created_at（缺省给个早期时刻；裁决 25b 用例叶子给晚的） */
  created: Map<string, string>;
  checkStatus: number;
  checkBodies: string[][];
  popCalls: string[];
  /** GET /api/v1/instances/upstream/tea/revisions/<hash> 的取版记录（裁决 25 的史集合来源） */
  revCalls: string[];
}

const mock: MockState = {
  plan: new Map(),
  docs: new Map(),
  created: new Map(),
  checkStatus: 200,
  checkBodies: [],
  popCalls: [],
  revCalls: [],
};

let server: http.Server;
let baseUrl: string;

/** 地址形实例的修订列表（null=缺省只给支头一版；裁决 25 用例给多版） */
let addrRevisions: Array<{ seq: number; root_hash: string }> | null = null;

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
      const p = (req.url ?? '').split('?')[0]!;
      if (req.method === 'POST' && p === '/api/v1/pop/lineage/check') {
        const body = JSON.parse(await readBody(req)) as { hashes?: unknown };
        const hashes = Array.isArray(body.hashes) ? (body.hashes as string[]) : [];
        mock.checkBodies.push(hashes);
        if (mock.checkStatus !== 200) {
          respond(res, mock.checkStatus, { error: 'not found', code: 'E_NOT_FOUND' });
          return;
        }
        respond(res, 200, {
          results: hashes.map((h) => {
            const plan = mock.plan.get(h);
            return {
              hash: h,
              parents: [],
              children: plan?.children ?? [],
              siblings: plan?.siblings ?? [],
              children_has_more: plan?.children_has_more === true,
              siblings_has_more: plan?.siblings_has_more === true,
            };
          }),
        });
        return;
      }
      const popMatch = /^\/api\/v1\/pop\/(sha256:[0-9a-f]{64})$/.exec(decodeURIComponent(p));
      if (req.method === 'GET' && popMatch !== null) {
        const hash = popMatch[1]!;
        mock.popCalls.push(hash);
        const doc = mock.docs.get(hash);
        if (doc === undefined) {
          respond(res, 404, { error: 'not found', code: 'E_NOT_FOUND' });
          return;
        }
        respond(res, 200, { root_hash: hash, document: doc, created_at: mock.created.get(hash) ?? '2026-12-18T00:00:00.000Z' });
        return;
      }
      if (req.method === 'GET' && p === '/api/v1/instances/upstream/tea') {
        respond(res, 200, {
          name: 'tea',
          ref: 'upstream/tea',
          visibility: 'PUBLIC',
          owner: { account: 'upstream' },
          branch: 'main',
          branch_head_hash: addrHead,
          branches: [{ name: 'main', head_hash: addrHead, is_default: true }],
          revisions:
            addrHead === null
              ? []
              : (addrRevisions ?? [
                  { seq: 1, root_hash: addrHead, parent_hash: null, message: 'v1', created_at: '2026-12-18T00:00:00.000Z', status: 'APPROVED' },
                ]),
          fork: null,
          issues_enabled: true,
        });
        return;
      }
      const revMatch = /^\/api\/v1\/instances\/upstream\/tea\/revisions\/(sha256:[0-9a-f]{64})$/.exec(decodeURIComponent(p));
      if (req.method === 'GET' && revMatch !== null) {
        const rh = revMatch[1]!;
        mock.revCalls.push(rh);
        const doc = mock.docs.get(rh);
        if (doc === undefined) {
          respond(res, 404, { error: 'not found', code: 'E_NOT_FOUND' });
          return;
        }
        respond(res, 200, { root_hash: rh, document: doc, status: 'APPROVED' });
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
      scope: 'practice:read practice:write',
      client_name: 'practi cli',
      access_token: 'mock-access',
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
  return dir;
}

/** 工作稿（1.0）：两片叶子——L1（Boil water，无 origin）与 L2（Pour，origin=[P]）。
 *  稿名形直接把文档写进配置家的 drafts/（预检读文件，不需要 meta）。 */
async function seedDraft(home: string): Promise<{ leaves: { hash: string; name: string }[]; parents: string[] }> {
  const P = `sha256:${'aa'.repeat(32)}`;
  const doc = {
    name: 'Make tea',
    description: 'From kettle to cup',
    children: [
      { name: 'Boil water', content: 'Fill the kettle and switch it on.', inputs: [{ name: 'kettle' }], outputs: [{ name: 'boiling water', spec: '100C' }] },
      { name: 'Pour', content: 'Pour along the wall.', origin: [P], inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] },
    ],
  };
  writeDoc(path.join(home, 'drafts'), 'tea-local.json', doc);
  const parsed = parseDocument(doc);
  const rootNode = parsed.nodeHashes.get(parsed.rootHash)! as { children: { hash: string }[] };
  return {
    leaves: [
      { hash: rootNode.children[0]!.hash, name: 'Boil water' },
      { hash: rootNode.children[1]!.hash, name: 'Pour' },
    ],
    parents: [P],
  };
}

const SRC = { owner: 'upstream', name: 'tea', ref: 'upstream/tea', owner_kind: 'profile' };

describe('practi outdated：检测输入与两数组产出', () => {
  it('叶子+父哈希发出（checked）、direction 按数组映射、只取 upstream=true、三态按推导集现算', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const [L1, L2] = leaves;
    const P = parents[0]!;

    // 新版文档：N1 与旧 L1 声明逐字相同（→ true），N3 与旧 L2 不同（→ false）
    const docN1 = { name: 'Boil water', content: 'Fill the kettle and switch it on at the wall.', inputs: [{ name: 'kettle' }], outputs: [{ name: 'boiling water', spec: '100C' }] };
    const docN3 = { name: 'Pour', content: 'Pour down the side into a warm cup.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea', spec: '85C' }] };
    const N1 = parseDocument(docN1).rootHash;
    const N3 = parseDocument(docN3).rootHash;
    mock.docs.set(N1, docN1);
    mock.docs.set(N3, docN3);
    mock.plan = new Map([
      [L1!.hash, { children: [{ hash: N1, name: 'Boil water', upstream: true, source: SRC }, { hash: N1, name: 'Boil water', upstream: false, source: SRC }], children_has_more: true }],
      [L2!.hash, { siblings: [{ hash: N3, name: 'Pour', upstream: true, source: SRC }] }],
      [P, { children: [{ hash: N1, name: 'Boil water', upstream: false, source: SRC }] }],
    ]);
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    // 输入=叶子全集+各叶子的 origin 父哈希，去重保序，一批（≤50）
    expect(mock.checkBodies).toEqual([[L1!.hash, L2!.hash, P]]);
    const out = json(r.stdout) as {
      practice: string;
      action: string;
      checked: number;
      has_more: boolean;
      successors: Array<Record<string, unknown>>;
      siblingHints: Array<Record<string, unknown>>;
    };
    expect(out.practice).toBe('tea-local');
    expect(out.action).toBe('outdated');
    expect(out.checked).toBe(3);
    expect(out.has_more).toBe(true);
    expect(out.successors).toHaveLength(1); // upstream=false 的行（自身 children 与父 P 的 children 两路）都不产出行
    expect(out.siblingHints).toHaveLength(1);
    expect(out.successors[0]).toMatchObject({
      leaf_hash: L1!.hash,
      leaf_name: 'Boil water',
      direction: 'children',
      latest_hash: N1,
      latest_name: 'Boil water',
      source: SRC,
      interface_compatible: true,
    });
    expect(out.siblingHints[0]).toMatchObject({
      leaf_hash: L2!.hash,
      leaf_name: 'Pour',
      direction: 'siblings',
      latest_hash: N3,
      latest_name: 'Pour',
      interface_compatible: false,
    });
    expect(Object.keys(out.siblingHints[0]!)).toContain('source');
    expect(r.stderr).toContain('1 successor(s), 1 sibling hint(s) across 2 leaf(s)');
    mock.plan = new Map();
    mock.docs.clear();
  });

  it('无更新：两数组皆 []、退出 0，stderr 一行摘要', async () => {
    const home = await hubHome();
    await seedDraft(home);
    mock.plan = new Map();
    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code).toBe(0);
    const out = json(r.stdout) as { successors: unknown[]; siblingHints: unknown[]; has_more: boolean };
    expect(out.successors).toEqual([]);
    expect(out.siblingHints).toEqual([]);
    expect(out.has_more).toBe(false);
    expect(r.stderr).toContain('no upstream updates');
  });

  it('hub 没有检测接口（404）→ E_HUB_UNSUPPORTED，hint 写最低 hub 版本', async () => {
    const home = await hubHome();
    await seedDraft(home);
    mock.checkStatus = 404;
    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code).toBe(1);
    const err = json(r.stdout).error as { code: string; hint?: string };
    expect(err.code).toBe('E_HUB_UNSUPPORTED');
    expect(err.hint).toContain('0.7.0');
    mock.checkStatus = 200;
  });

  it('>50 个哈希自动分批（60 叶 → 50+10）', async () => {
    const home = await hubHome();
    const leaves = Array.from({ length: 60 }, (_, i) => ({
      name: `Step ${i + 1}`,
      content: `Do unit ${i + 1} of the batch run and record the reading.`,
      outputs: [{ name: `reading ${i + 1}` }],
    }));
    const doc = { name: 'Big batch', description: 'sixty leaves', children: leaves };
    writeDoc(path.join(home, 'drafts'), 'big.json', doc);
    mock.checkBodies = [];
    const r = await pop(home, ['outdated', 'big']);
    expect(r.code, r.stderr).toBe(0);
    expect(mock.checkBodies.map((b) => b.length)).toEqual([50, 10]);
    const out = json(r.stdout) as { checked: number };
    expect(out.checked).toBe(60);
  });

  it('<hash> 形：按哈希读文档（GET /api/v1/pop/<hash>），前缀不接受（E_USAGE）', async () => {
    const home = await hubHome();
    const doc = {
      name: 'Remote tea',
      description: 'read by hash',
      children: [
        { name: 'Boil water', content: 'Fill the kettle and switch it on.', outputs: [{ name: 'boiling water' }] },
      ],
    };
    const root = parseDocument(doc).rootHash;
    const leaf = parseDocument((doc.children as Record<string, unknown>[])[0]).rootHash;
    mock.docs.set(root, doc);
    mock.plan = new Map();
    mock.checkBodies = [];
    mock.popCalls = [];

    const r = await pop(home, ['outdated', root]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.popCalls).toEqual([root]);
    expect(mock.checkBodies).toEqual([[leaf]]); // 输入=叶子（不是根）
    const out = json(r.stdout) as { practice: string; successors: unknown[]; siblingHints: unknown[] };
    expect(out.practice).toBe(root);
    expect(out.successors).toEqual([]);
    expect(out.siblingHints).toEqual([]);

    const bad = await pop(home, ['outdated', root.slice(0, 19)]);
    expect(bad.code).toBe(64);
    expect((json(bad.stdout).error as { code: string }).code).toBe('E_USAGE');
    mock.docs.clear();
  });

  it('<owner>/<name>[@branch] 形：直读支头文档，practice 标签是 ref', async () => {
    const home = await hubHome();
    const doc = {
      name: 'Upstream tea',
      description: 'addressed by owner/name',
      children: [{ name: 'Boil water', content: 'Fill the kettle and switch it on.', outputs: [{ name: 'boiling water' }] }],
    };
    addrHead = parseDocument(doc).rootHash;
    const leaf = parseDocument((doc.children as Record<string, unknown>[])[0]).rootHash;
    mock.docs.set(addrHead, doc);
    mock.plan = new Map();
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'upstream/tea']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { practice: string };
    expect(out.practice).toBe('upstream/tea');
    expect(mock.checkBodies).toEqual([[leaf]]);
    addrHead = null;
    mock.docs.clear();
  });
});

describe('practi outdated：未公开改写叶子由父路补 siblingHints 与 latest_hash 去重', () => {
  it('未公开的改写叶子：N 回空形状，父 P 的 children 里 upstream=true 行补进 siblingHints（direction=siblings）', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const L2 = leaves[1]!;
    const P = parents[0]!;
    const docN3 = { name: 'Pour', content: 'Pour down the side into a warm cup.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] };
    const docN4 = { name: 'Pour', content: 'Pour along the wall into a warm cup.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea', spec: '85C' }] };
    const N3 = parseDocument(docN3).rootHash;
    const N4 = parseDocument(docN4).rootHash;
    mock.docs.set(N3, docN3);
    mock.plan = new Map([
      [L2.hash, {}], // N 未公开：hub 对它回空形状（与「没有更新」不可区分）
      [P, { children: [{ hash: N3, name: 'Pour', upstream: true, source: SRC }, { hash: N4, name: 'Pour', upstream: false, source: SRC }], children_has_more: true }],
    ]);
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.checkBodies).toEqual([[leaves[0]!.hash, L2.hash, P]]);
    const out = json(r.stdout) as { checked: number; has_more: boolean; successors: unknown[]; siblingHints: Array<Record<string, unknown>> };
    expect(out.checked).toBe(3);
    expect(out.has_more).toBe(true); // 父结果的 has_more 照算（口径不变）
    expect(out.successors).toHaveLength(0);
    expect(out.siblingHints).toHaveLength(1); // 父路 upstream=false 的 N4 不进 siblingHints
    expect(out.siblingHints[0]).toMatchObject({
      leaf_hash: L2.hash,
      leaf_name: 'Pour',
      direction: 'siblings',
      latest_hash: N3,
      latest_name: 'Pour',
      source: SRC,
      interface_compatible: true, // 旧叶子取自本地文档，与 N 是否公开无关
    });
    mock.plan = new Map();
    mock.docs.clear();
  });

  it('已公开叶子：父 P 的 children 与自己的 children/siblings 重合时同一 latest_hash 只报一次，direction 以自己的数组为准', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const L2 = leaves[1]!;
    const P = parents[0]!;
    const docNX = { name: 'Pour', content: 'Pour slowly along the wall.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] };
    const docNY = { name: 'Pour', content: 'Pour along the wall into a preheated cup.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea', spec: '85C' }] };
    const NX = parseDocument(docNX).rootHash;
    const NY = parseDocument(docNY).rootHash;
    mock.docs.set(NX, docNX);
    mock.docs.set(NY, docNY);
    mock.plan = new Map([
      // N 已公开：自己的 children／siblings 有答；父 P 的 children 与之重合（NX、NY 都在）
      [L2.hash, { children: [{ hash: NX, name: 'Pour', upstream: true, source: SRC }], siblings: [{ hash: NY, name: 'Pour', upstream: true, source: SRC }, { hash: `sha256:${'ee'.repeat(32)}`, name: 'Pour', upstream: false, source: SRC }] }],
      [P, { children: [{ hash: NX, name: 'Pour', upstream: true, source: SRC }, { hash: NY, name: 'Pour', upstream: true, source: SRC }] }],
    ]);

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: Array<Record<string, unknown>>; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors).toHaveLength(1); // NX 三路重合只报一次；自 siblings 路 upstream=false 的行不进 siblingHints
    expect(out.siblingHints).toHaveLength(1);
    expect(out.successors[0]).toMatchObject({ leaf_hash: L2.hash, direction: 'children', latest_hash: NX, interface_compatible: true }); // NX 也在父的 children 里，direction 仍以自己的数组为准（①优先于③）
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: L2.hash, direction: 'siblings', latest_hash: NY, interface_compatible: false });
    mock.plan = new Map();
    mock.docs.clear();
  });

  it('父 P 的 children 里出现 N 自身：不进 N 自己的输出', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const L2 = leaves[1]!;
    const P = parents[0]!;
    const docN3 = { name: 'Pour', content: 'Pour down the side.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] };
    const N3 = parseDocument(docN3).rootHash;
    mock.docs.set(N3, docN3);
    mock.plan = new Map([
      [L2.hash, {}],
      // N 自身那行故意给 upstream=true：去掉发生在 upstream 筛选之前、与值无关，这样才验得出
      [P, { children: [{ hash: L2.hash, name: 'Pour', upstream: true, source: SRC }, { hash: N3, name: 'Pour', upstream: true, source: SRC }] }],
    ]);

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: unknown[]; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors).toHaveLength(0);
    expect(out.siblingHints).toHaveLength(1);
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: L2.hash, direction: 'siblings', latest_hash: N3 });
    mock.plan = new Map();
    mock.docs.clear();
  });
});

describe('practi outdated：interface_compatible 三态与 --choose', () => {
  /** 新版文档：根=choice，两个分支各是一条 action（B1 与旧叶子声明逐字同，B2 不同） */
  function choiceDoc(oldLeafName: string): { doc: Record<string, unknown>; choiceHash: string; b1: string; b2: string } {
    const doc = {
      name: 'Make hot drink',
      description: 'choice between tea and espresso',
      op: 'choice',
      children: [
        { name: oldLeafName, content: 'same declarations as the old leaf', outputs: [{ name: 'cup of tea' }] },
        { name: 'Pull espresso', content: 'Pull a double shot instead.', outputs: [{ name: 'espresso' }] },
      ],
    };
    const parsed = parseDocument(doc);
    const choiceHash = parsed.rootHash;
    const root = parsed.root as { children: { hash: string }[] };
    return { doc, choiceHash, b1: root.children[0]!.hash, b2: root.children[1]!.hash };
  }

  async function seedPlain(home: string): Promise<{ leafHash: string }> {
    const doc = { name: 'Plain', children: [{ name: 'Make tea', content: 'Brew a cup of tea from loose leaves.', outputs: [{ name: 'cup of tea' }] }] };
    writeDoc(path.join(home, 'drafts'), 'plain.json', doc);
    const parsed = parseDocument(doc);
    const rootNode = parsed.nodeHashes.get(parsed.rootHash)! as { children: { hash: string }[] };
    return { leafHash: rootNode.children[0]!.hash };
  }

  it('新版含未决选择 → interface_compatible 键不出现、附 choices_needed；--choose 选完 → true / false', async () => {
    const home = await hubHome();
    const { leafHash } = await seedPlain(home);
    const { doc, choiceHash, b1, b2 } = choiceDoc('Make tea');
    const N = parseDocument(doc).rootHash;
    mock.docs.set(N, doc);
    mock.plan = new Map([[leafHash, { children: [{ hash: N, name: 'Make hot drink', upstream: true, source: SRC }] }]]);

    // 不带 --choose：无法自动判定
    const r0 = await pop(home, ['outdated', 'plain']);
    expect(r0.code, r0.stderr).toBe(0);
    const out0 = json(r0.stdout) as { successors: Array<Record<string, unknown>>; siblingHints: unknown[] };
    expect(out0.successors).toHaveLength(1);
    expect(out0.siblingHints).toHaveLength(0);
    expect(out0.successors[0]!.interface_compatible).toBeUndefined();
    const needed = out0.successors[0]!.choices_needed as Array<{ nodeHash: string; branches: { branchHash: string }[] }>;
    expect(needed).toHaveLength(1);
    expect(needed[0]!.nodeHash).toBe(choiceHash);
    expect(needed[0]!.branches.map((b) => b.branchHash).sort()).toEqual([b1, b2].sort());

    // --choose（≥4 位前缀）选 B1：声明逐字同 → true
    const r1 = await pop(home, ['outdated', 'plain', '--choose', `${choiceHash.slice(7, 15)}:${b1.slice(7, 15)}`]);
    expect(r1.code, r1.stderr).toBe(0);
    const out1 = json(r1.stdout) as { successors: Array<Record<string, unknown>> };
    expect(out1.successors[0]!.interface_compatible).toBe(true);
    expect(out1.successors[0]!.choices_needed).toBeUndefined();

    // 选 B2：声明不同 → false
    const r2 = await pop(home, ['outdated', 'plain', '--choose', `${choiceHash.slice(7, 15)}:${b2.slice(7, 15)}`]);
    expect(r2.code, r2.stderr).toBe(0);
    const out2 = json(r2.stdout) as { successors: Array<Record<string, unknown>> };
    expect(out2.successors[0]!.interface_compatible).toBe(false);

    // 坏选择：分支解析得出但不是该 choice 的直接子节点（这里=choice 自己）→ E_NO_SUCH_BRANCH
    const bad = await pop(home, ['outdated', 'plain', '--choose', `${choiceHash.slice(7, 15)}:${choiceHash.slice(7, 15)}`]);
    expect(bad.code).toBe(1);
    expect((json(bad.stdout).error as { code: string }).code).toBe('E_NO_SUCH_BRANCH');

    mock.plan = new Map();
    mock.docs.clear();
  });

  it('--choose 文法不对 → E_USAGE；给出的选择不属于新版子树 → 对该行跳过（不炸）', async () => {
    const home = await hubHome();
    const { leafHash } = await seedPlain(home);
    const plain = { name: 'Make tea', content: 'Brew a cup of tea from loose leaves.', outputs: [{ name: 'cup of tea' }] };
    const N = parseDocument(plain).rootHash;
    mock.docs.set(N, plain);
    mock.plan = new Map([[leafHash, { children: [{ hash: N, name: 'Make tea', upstream: true, source: SRC }] }]]);

    const badSyntax = await pop(home, ['outdated', 'plain', '--choose', 'no-colon-here']);
    expect(badSyntax.code).toBe(64);
    expect((json(badSyntax.stdout).error as { code: string }).code).toBe('E_USAGE');

    // 选择指向别的文档的节点：这棵新版子树里没有 → 跳过、照常比较（声明逐字同 → true）
    const other = `sha256:${'cd'.repeat(32)}`;
    const r = await pop(home, ['outdated', 'plain', '--choose', `${other.slice(7, 15)}:${other.slice(7, 25)}`]);
    expect(r.code, r.stderr).toBe(0);
    const out = json(r.stdout) as { successors: Array<Record<string, unknown>> };
    expect(out.successors[0]!.interface_compatible).toBe(true);

    mock.plan = new Map();
    mock.docs.clear();
  });
});

describe('practi outdated：来路闭包排除（自己的来路不是上游更新）', () => {
  /**
   * 叶子 L2 带声明来路 [P, Q]：P 是本地池里没有的外部哈希；Q 在同一棵树里（Steep），它自己
   * 又声明来路 [R]（Warm cup 的哈希，也在池里）。L2 的来路闭包＝{P, Q, R}。
   */
  async function seedClosure(home: string): Promise<{ L1: string; L2: string; P: string; Q: string; R: string }> {
    const P = `sha256:${'aa'.repeat(32)}`;
    const steep = { name: 'Steep', content: 'Steep the leaves in hot water for a while.', origin: [] as string[], outputs: [{ name: 'strong tea' }] };
    const warm = { name: 'Warm cup', content: 'Warm the cup before pouring the tea in.', outputs: [{ name: 'warm cup' }] };
    const R = parseDocument(warm).rootHash;
    steep.origin = [R];
    const Q = parseDocument(steep).rootHash;
    const doc = {
      name: 'Make tea',
      description: 'From kettle to cup',
      children: [
        { name: 'Boil water', content: 'Fill the kettle and switch it on.', outputs: [{ name: 'boiling water', spec: '100C' }] },
        { name: 'Pour', content: 'Pour along the wall.', origin: canonicalOrigin([P, Q]), inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] },
        steep,
        warm,
      ],
    };
    writeDoc(path.join(home, 'drafts'), 'tea-closure.json', doc);
    const parsed = parseDocument(doc);
    const rootNode = parsed.nodeHashes.get(parsed.rootHash)! as { children: { hash: string }[] };
    return { L1: rootNode.children[0]!.hash, L2: rootNode.children[1]!.hash, P, Q, R };
  }

  it('闭包里的哈希在 children／siblings／父的 children 里以 upstream=true 出现也不进输出；闭包外的上游新版照报', async () => {
    const home = await hubHome();
    const { L1, L2, P, Q, R } = await seedClosure(home);
    const docNX = { name: 'Boil water', content: 'Fill the kettle at the sink and switch it on.', outputs: [{ name: 'boiling water', spec: '100C' }] };
    const docNY = { name: 'Steep', content: 'Steep the leaves a bit longer for a stronger cup.', outputs: [{ name: 'strong tea' }] };
    const NX = parseDocument(docNX).rootHash;
    const NY = parseDocument(docNY).rootHash;
    mock.docs.set(NX, docNX);
    mock.docs.set(NY, docNY);
    const rowP = { hash: P, name: 'Pour', upstream: true, source: SRC };
    mock.plan = new Map([
      // 闭包外的真上游新版：NX 报（① 路）、NY 报（③ 路）
      [L1, { children: [{ hash: NX, name: 'Boil water', upstream: true, source: SRC }] }],
      // 闭包成员 P 在 ①② 路出现、R 在 ③ 路（Q 的 children）出现——都是叶子自己的来路，跳过
      [L2, { children: [rowP], siblings: [rowP] }],
      [P, {}],
      [Q, { children: [{ hash: R, name: 'Warm cup', upstream: true, source: SRC }, { hash: NY, name: 'Steep', upstream: true, source: SRC }] }],
    ]);
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'tea-closure']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    // 输入=叶子全集（Steep、Warm cup 也是叶子）+各叶子声明的父，去重保序——L2 的 origin
    // 在叶子 Q、R 入队之前处理，两个父按规范形排序插在中间
    expect(mock.checkBodies).toEqual([[L1, L2, ...canonicalOrigin([P, Q]), R]]);
    const out = json(r.stdout) as { checked: number; successors: Array<Record<string, unknown>>; siblingHints: Array<Record<string, unknown>> };
    expect(out.checked).toBe(5);
    expect(out.successors).toHaveLength(2); // 闭包成员 P、R 都不进输出
    expect(out.siblingHints).toHaveLength(1);
    expect(out.successors[0]).toMatchObject({ leaf_hash: L1, direction: 'children', latest_hash: NX, interface_compatible: true });
    // L2 的三路：P 在 ①children ②siblings 里、R 在 ③Q 的 children 里，都以 upstream=true 出现——全是
    // L2 的来路（闭包 {P, Q, R}），跳过；闭包外的 NY（Q 的上游新版）照报。NY（Steep）与 Pour 推导集
    // 不同 → false——排除只看闭包，兼容判定照常
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: L2, direction: 'siblings', latest_hash: NY, interface_compatible: false });
    // Steep 自己作为叶子：R 也在它的闭包里（它声明 origin=[R]），同样从它的 children 里跳过
    expect(out.successors[1]).toMatchObject({ leaf_hash: Q, direction: 'children', latest_hash: NY, interface_compatible: true });
    mock.plan = new Map();
    mock.docs.clear();
  });
});

describe('practi outdated：content_hash 排除（2026-12-19，同一步骤只差接线或来路的不算更新）', () => {
  it('行带与叶子相同的 content_hash → 不进输出且不占去重位；没有或不同 → 照旧进', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const [L1, L2] = leaves;
    const P = parents[0]!;
    // 叶子的步骤本体哈希（CLI 同款口径：对解析产物算 computeContentHash）
    const l1Key = computeContentHash(
      parseDocument({ name: 'Boil water', content: 'Fill the kettle and switch it on.', inputs: [{ name: 'kettle' }], outputs: [{ name: 'boiling water', spec: '100C' }] }).root,
    );
    // NX＝hub 上「同一步骤重新接线」的版本（§9 自含：from 指向同文档内的节点）。hub 行报的
    // content_hash 是权威——第一行报它与叶子的步骤本体哈希相同（只差接线）
    const source = { name: 'Fill kettle', content: 'Fill the kettle with cold water from the tap.', outputs: [{ name: 'filled kettle' }] };
    const rewired = { name: 'Boil water', content: 'Fill the kettle and switch it on.', inputs: [{ name: 'filled kettle', from: parseDocument(source).rootHash }], outputs: [{ name: 'boiling water', spec: '100C' }] };
    const docNX = { name: 'Boil water (rewired)', description: 'the same step, rewired', op: 'seq', children: [source, rewired] };
    const docNY = { name: 'Pour', content: 'Pour down the side into a warm cup.', inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] };
    const NX = parseDocument(docNX).rootHash;
    const NY = parseDocument(docNY).rootHash;
    expect(NX).not.toBe(L1!.hash);
    mock.docs.set(NX, docNX);
    mock.docs.set(NY, docNY);
    mock.plan = new Map([
      // 同一个 NX 两行：先带与叶子相同的 content_hash（排除，且不占去重位——否则第二行会被去重掉），
      // 后一行不带 content_hash（照旧进输出）
      [L1!.hash, { children: [
        { hash: NX, name: 'Boil water', upstream: true, content_hash: l1Key, source: SRC },
        { hash: NX, name: 'Boil water', upstream: true, source: SRC },
      ] }],
      // content_hash 不同（别的步骤的新版）→ 照旧进
      [L2!.hash, { siblings: [{ hash: NY, name: 'Pour', upstream: true, content_hash: `sha256:${'cc'.repeat(32)}`, source: SRC }] }],
      [P, {}],
    ]);
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { checked: number; successors: Array<Record<string, unknown>>; siblingHints: Array<Record<string, unknown>> };
    expect(out.checked).toBe(3);
    expect(out.successors).toHaveLength(1); // 排除的行不报、也不占位
    expect(out.siblingHints).toHaveLength(1);
    expect(out.successors[0]).toMatchObject({ leaf_hash: L1!.hash, direction: 'children', latest_hash: NX });
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: L2!.hash, direction: 'siblings', latest_hash: NY, interface_compatible: true });
    mock.plan = new Map();
    mock.docs.clear();
  });
});

describe('practi outdated：带接线的候选新版（2026-12-19，此前整条命令报 E_FLOW_FROM）', () => {
  it('候选步骤的 from 指向原树里别的节点：够不着的 from 当对外输入，推导照常出 interface_compatible；哈希不符仍拒', async () => {
    const home = await hubHome();
    const { leaves, parents } = await seedDraft(home);
    const L2 = leaves[1]!; // Pour：inputs [{ boiling water }]、outputs [{ cup of tea }]
    const P = parents[0]!;
    // 候选＝Pour 的改写：接线指针指向原树里的上游步骤——单独取回来时文档里没有那个节点
    const outside = `sha256:${'bb'.repeat(32)}`;
    const docN = {
      type: 'action', // hub 回的是落库后的形态（带 type），不是作者写的原始文档
      name: 'Pour',
      content: 'Pour down the side into a warm cup.',
      origin: [P],
      inputs: [{ name: 'boiling water', from: outside }],
      outputs: [{ name: 'cup of tea' }],
    };
    const N = computeNodeHash(docN);
    expect(N).toMatch(/^sha256:[0-9a-f]{64}$/); // 完整性靠原节点的哈希；这份文档单取时过不了 parseDocument（正是本例）
    mock.docs.set(N, docN);
    mock.plan = new Map([[L2.hash, { siblings: [{ hash: N, name: 'Pour', upstream: true, source: SRC }] }]]);
    mock.checkBodies = [];

    const r = await pop(home, ['outdated', 'tea-local']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: unknown[]; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors).toHaveLength(0);
    expect(out.siblingHints).toHaveLength(1);
    // 旧叶子的输入／产出与候选逐字相同 → 可直接替换；候选带 from 的输入按子树口径算对外输入
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: L2.hash, latest_hash: N, interface_compatible: true });
    expect(mock.popCalls).toContain(N);

    // 完整性：hub 回的文档与它声称的哈希不符 → 照旧拒用（E_HUB_ERROR）
    mock.docs.set(N, { ...docN, content: 'tampered on the way' });
    const bad = await pop(home, ['outdated', 'tea-local']);
    expect(bad.code).toBe(1);
    expect((json(bad.stdout) as { error: { code: string } }).error.code).toBe('E_HUB_ERROR');
    mock.plan = new Map();
    mock.docs.clear();
  });
});

describe('practi outdated：自己修订史排除（裁决 25，2026-12-31 线上误报修复）', () => {
  it('地址形：v1 旧叶子（在自己史里）不报，真上游新版照报；史来自逐版取文档', async () => {
    const home = await hubHome();
    const P = `sha256:${'aa'.repeat(32)}`;
    const docV1 = {
      name: 'History tea',
      description: 'v1',
      children: [{ name: 'Pour', content: 'first take along the wall.', origin: [P], outputs: [{ name: 'cup of tea' }] }],
    };
    const v1root = parseDocument(docV1).rootHash;
    const oldLeaf = parseDocument(docV1.children[0] as Record<string, unknown>).rootHash;
    const docV2 = {
      name: 'History tea',
      description: 'v2',
      children: [{ name: 'Pour', content: 'second take with a warm cup.', origin: [P], outputs: [{ name: 'cup of tea' }] }],
    };
    addrHead = parseDocument(docV2).rootHash;
    const leaf = parseDocument(docV2.children[0] as Record<string, unknown>).rootHash;
    const docGenuine = { name: 'Pour', content: 'upstream improves the pour.', outputs: [{ name: 'cup of tea' }] };
    const genuine = parseDocument(docGenuine).rootHash;
    mock.docs.set(addrHead, docV2);
    mock.docs.set(v1root, docV1);
    mock.docs.set(genuine, docGenuine);
    addrRevisions = [
      { seq: 2, root_hash: addrHead },
      { seq: 1, root_hash: v1root },
    ];
    mock.plan = new Map([
      [
        leaf,
        {
          siblings: [
            { hash: oldLeaf, name: 'Pour', upstream: true, source: SRC },
            { hash: genuine, name: 'Pour', upstream: true, source: SRC },
          ],
        },
      ],
      [P, {}],
    ]);
    mock.revCalls = [];

    const r = await pop(home, ['outdated', 'upstream/tea']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: unknown[]; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors).toHaveLength(0); // 史里的 oldLeaf 不报（旧行为会报它并建议回退）
    expect(out.siblingHints).toHaveLength(1);
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: leaf, latest_hash: genuine, interface_compatible: true });
    expect(mock.revCalls).toContain(v1root); // 历史确实来自逐版取文档

    addrHead = null;
    addrRevisions = null;
    mock.plan = new Map();
    mock.docs.clear();
  });

  it('稿名形：meta 的来源+基准圈史（≤基准版）；基准之后的版本不入史', async () => {
    const home = await hubHome();
    const P = `sha256:${'aa'.repeat(32)}`;
    const docV1 = {
      name: 'Pulled tea',
      description: 'v1',
      children: [
        { name: 'Boil water', content: 'Fill the kettle and switch it on.', outputs: [{ name: 'boiling water', spec: '100C' }] },
        { name: 'Pour', content: 'Pour along the wall.', origin: [P], inputs: [{ name: 'boiling water' }], outputs: [{ name: 'cup of tea' }] },
      ],
    };
    const v1root = parseDocument(docV1).rootHash;
    const v1boil = parseDocument(docV1.children[0] as Record<string, unknown>).rootHash;
    const v1pour = parseDocument(docV1.children[1] as Record<string, unknown>).rootHash;
    const docV3 = {
      name: 'Pulled tea',
      description: 'v3',
      children: [{ name: 'Boil water', content: 'Fill the kettle at the sink.', outputs: [{ name: 'boiling water', spec: '100C' }] }],
    };
    addrHead = parseDocument(docV3).rootHash; // 来源实例的支头（基准之后）
    addrRevisions = [
      { seq: 3, root_hash: addrHead },
      { seq: 2, root_hash: `sha256:${'dd'.repeat(32)}` }, // 取不到的中间版：跳过不炸
      { seq: 1, root_hash: v1root },
    ];
    mock.docs.set(addrHead, docV3);
    mock.docs.set(v1root, docV1);
    const docGenuine = { name: 'Boil water', content: 'Boil at the sink, upstream edition.', outputs: [{ name: 'boiling water', spec: '100C' }] };
    const genuine = parseDocument(docGenuine).rootHash;
    mock.docs.set(genuine, docGenuine);
    mock.plan = new Map([
      [
        v1boil,
        {
          siblings: [
            { hash: v1pour, name: 'Pour', upstream: true, source: SRC }, // 在史里（v1 树）→ 不报
            { hash: genuine, name: 'Boil water', upstream: true, source: SRC }, // 史外真新版 → 报
          ],
        },
      ],
      [P, {}],
    ]);
    // 拉来的稿：文档=v1 全文，meta 记来源与基准（base.seq=1）
    writeDoc(path.join(home, 'drafts'), 'tea-pull.json', docV1);
    fs.writeFileSync(path.join(home, 'drafts', 'tea-pull.meta.json'), `${JSON.stringify({
      version: 1,
      name: 'tea-pull',
      source: { kind: 'instance', owner: 'upstream', name: 'tea', branch: 'main', seq: null },
      base: { seq: 1, root_hash: v1root },
    }, null, 2)}\n`);
    mock.revCalls = [];

    const r = await pop(home, ['outdated', 'tea-pull']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: unknown[]; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors).toHaveLength(0);
    expect(out.siblingHints).toHaveLength(1);
    expect(out.siblingHints[0]).toMatchObject({ leaf_hash: v1boil, latest_hash: genuine });
    expect(mock.revCalls).toContain(v1root); // 基准版入史
    expect(mock.revCalls).not.toContain(addrHead); // 基准之后的版本不取

    addrHead = null;
    addrRevisions = null;
    mock.plan = new Map();
    mock.docs.clear();
  });

  it('25b 时间闸只闸同主体：同主体更早排除；跨作者更早、children 真后继豁免、缺时间的照报', async () => {
    const home = await hubHome();
    const P = `sha256:${'aa'.repeat(32)}`;
    const docV2 = {
      name: 'Sibling tea',
      description: 'v2',
      children: [{ name: 'Pour', content: 'second take with a warm cup.', origin: [P], outputs: [{ name: 'cup of tea' }] }],
    };
    addrHead = parseDocument(docV2).rootHash;
    const leaf = parseDocument(docV2.children[0] as Record<string, unknown>).rootHash;
    // 兄弟类三候选：治理类（同主体、更早→排除）、同主体后来的新版（→报）、别人更早的版本（→排除）
    const docSameOld = { name: 'Pour', content: 'same owner earlier rewrite.', outputs: [{ name: 'cup of tea' }] };
    const sameOld = parseDocument(docSameOld).rootHash;
    const docSameNew = { name: 'Pour', content: 'same owner later rewrite.', outputs: [{ name: 'cup of tea' }] };
    const sameNew = parseDocument(docSameNew).rootHash;
    const docOther = { name: 'Pour', content: 'other owner earlier rewrite.', outputs: [{ name: 'cup of tea' }] };
    const other = parseDocument(docOther).rootHash;
    // children 候选＝声明边直接指向叶子的真后继（先推 Y 后推 L 的剧本：首存早于叶子），豁免时间闸照报
    const docSucc = { name: 'Pour', content: 'declared successor, stored before the leaf.', origin: [leaf], outputs: [{ name: 'cup of tea' }] };
    const succ = parseDocument(docSucc).rootHash;
    // 兄弟类候选不带 created_at：时间闸没得比 → 宁可多报
    const docNoTime = { name: 'Pour', content: 'sibling rewrite without a timestamp.', outputs: [{ name: 'cup of tea' }] };
    const noTime = parseDocument(docNoTime).rootHash;
    mock.docs.set(addrHead, docV2);
    mock.docs.set(leaf, docV2.children[0]); // 叶子已公开：25b 要读它的首存时间
    mock.docs.set(sameNew, docSameNew);
    mock.docs.set(other, docOther);
    mock.docs.set(succ, docSucc);
    mock.docs.set(noTime, docNoTime);
    // 叶子首存晚于两个旧候选、早于同主体的新候选
    mock.created.set(leaf, '2026-12-22T06:54:46.829Z');
    mock.plan = new Map([
      [
        leaf,
        {
          children: [
            { hash: succ, name: 'Pour', upstream: true, created_at: '2026-12-20T00:00:00.000Z', source: SRC }, // 早于叶子首存仍照报（D）
          ],
          siblings: [
            { hash: sameOld, name: 'Pour', upstream: true, created_at: '2026-12-22T06:09:49.257Z', source: SRC },
            { hash: sameNew, name: 'Pour', upstream: true, created_at: '2026-12-22T07:30:00.000Z', source: SRC },
            { hash: other, name: 'Pour', upstream: true, created_at: '2026-12-22T06:09:49.257Z', source: { ref: 'someone/tea', owner: 'someone', owner_kind: 'profile', name: 'tea' } },
            { hash: noTime, name: 'Pour', upstream: true, source: SRC },
          ],
        },
      ],
      [P, {}],
    ]);

    const r = await pop(home, ['outdated', 'upstream/tea']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout) as { successors: Array<Record<string, unknown>>; siblingHints: Array<Record<string, unknown>> };
    expect(out.successors.map((u) => u.latest_hash)).toEqual([succ]); // children 方向不吃时间闸（D）：声明边本身就是「更新」的规范信号
    expect(out.siblingHints.map((u) => u.latest_hash)).toEqual([sameNew, other, noTime]); // sameOld（同主体更早）拦下；other（别人更早，裁决 19 场景）与 noTime（缺时间宁多报）照报

    addrHead = null;
    addrRevisions = null;
    mock.plan = new Map();
    mock.docs.clear();
    mock.created.clear();
  });
});
