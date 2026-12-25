import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 直读面（2026-11-27）：带 `<owner>/<name>[@branch]` 地址直接操作 hub——
 * `show` / `log` 的远程模式（读视图定位支头、取修订、验根渲染/列历史）与新命令
 * `set`（PATCH 实例元数据），以及配置面（未配置 remote 回落默认、init/config 退役）。
 * 本地 mock hub 打桩三个端点（GET 实例视图、GET 修订、PATCH 实例），凭据直写配置家——
 * 与 hub.test.ts 同构。全部走 127.0.0.1，不碰真实网络。
 */

/* 文档按导出形态书写（带 type——真实 hub 上的文档就是工作文件的 exportSubtree 形态），
 * 这样 show --doc 的 exportSubtree 往返与 hub 返回逐字段相等 */
const DOC1 = { type: 'action', name: 'Direct read first', content: 'The first revision body.' };
const DOC2 = { type: 'action', name: 'Direct read second', content: 'The second revision body.' };
const DOC3 = { type: 'action', name: 'Tampered impostor', content: 'Not what the address says.' };
/** 在实例上、但不在支的可见列表里的版本（完整哈希直取路径用） */
const DOC_UNLISTED = { type: 'action', name: 'Unlisted revision', content: 'On the instance, not in the visible list.' };

/** 选择节点（POP 3.0.0 §7）与它的两个分支——--choose 的远程用例 */
const CHOICE_ROOT = {
  type: 'practice', name: 'Hot drink', description: 'tea or espresso, reader decides', op: 'choice',
  children: [
    { type: 'action', name: 'Brew tea', content: 'Steep loose leaves for four minutes.', inputs: [{ name: 'tea leaves' }], outputs: [{ name: 'cup of tea' }] },
    { type: 'action', name: 'Pull espresso', content: 'Pull a double shot from the machine.', inputs: [{ name: 'espresso beans' }], outputs: [{ name: 'espresso' }] },
  ],
};

/** 两个 choice 叠在一条路径上（外层 choice 的分支里再嵌一层）——重复 --choose 的回归：
 *  修前的选项表没声明 multiple，parseArgs 传两次只留最后一个，永远选不全 */
const TWO_CHOICE_ROOT = {
  type: 'practice', name: 'Ship release', description: 'route then host, both chosen by the reader', op: 'choice',
  children: [
    {
      type: 'practice', name: 'Manual route', description: 'build and ship by hand', op: 'seq',
      children: [
        {
          type: 'practice', name: 'Which host', description: 'one of two hosts', op: 'choice',
          children: [
            { type: 'action', name: 'Ship to A', content: 'Upload the archive to host A and load the site front page to confirm it serves.', inputs: [{ name: 'host A account' }], outputs: [{ name: 'site live' }] },
            { type: 'action', name: 'Ship to B', content: 'Upload the archive to host B and load the site front page to confirm it serves.', inputs: [{ name: 'host B account' }], outputs: [{ name: 'site live' }] },
          ],
        },
      ],
    },
    { type: 'action', name: 'Pipeline route', content: 'Trigger the release pipeline and check its summary marks the build green.', outputs: [{ name: 'release built' }] },
  ],
};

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
let docs: Map<string, unknown>;
let chain: Revision[];
let patchBodies: Record<string, unknown>[];
/** PATCH 的请求路径（与 patchBodies 同序）——裸 <名> 补全 owner 的断言用 */
let patchPaths: string[];
/** 非空时修订端点返回这份冒名文档（验根失败路径） */
let tamperDoc: unknown;
/** 置真时实例视图回 403 E_SCOPE（统一错误出口的 scope hint 路径） */
let scopeReject = false;
/** 非空时实例视图回 403 E_FORBIDDEN，并在应答里带上这句 hint（readFailure 的 hub hint 兜底路径） */
let hubHintReject: string | null = null;
/** 非空时 PATCH 实例回这份应答（真 hub 带 changes；缺省 { ok: true }） */
let patchReply: Record<string, unknown> | null;
/** 非空时修订与按哈希读的应答带这份 outcomes（照做结果；undefined＝旧 hub，不带键） */
let outcomesReply: Row | undefined;
/** 修订端点收到的查询串（按调用顺序）——outcomes=1 的透传断言用 */
let revisionQueries: string[];

type Row = Record<string, unknown>;

const OWNER = 'tester';
const NAME = 'direct-p';

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

beforeAll(async () => {
  const port = await freePort();
  const r1 = parseDocument(DOC1).rootHash;
  const r2 = parseDocument(DOC2).rootHash;
  docs = new Map([
    [r1, DOC1],
    [r2, DOC2],
    [parseDocument(DOC_UNLISTED).rootHash, DOC_UNLISTED],
    [parseDocument(CHOICE_ROOT).rootHash, CHOICE_ROOT],
    [parseDocument(CHOICE_ROOT.children[0]!).rootHash, CHOICE_ROOT.children[0]],
    [parseDocument(CHOICE_ROOT.children[1]!).rootHash, CHOICE_ROOT.children[1]],
    [parseDocument(TWO_CHOICE_ROOT).rootHash, TWO_CHOICE_ROOT],
  ]);
  chain = [
    { seq: 2, root_hash: r2, parent_hash: r1, message: 'second revision', created_at: '2026-11-26T10:00:00.000Z', status: 'PRIVATE' },
    { seq: 1, root_hash: r1, parent_hash: null, message: 'first revision', created_at: '2026-11-25T09:00:00.000Z', status: 'PRIVATE' },
  ];
  patchBodies = [];
  patchPaths = [];
  patchReply = null;
  tamperDoc = null;
  scopeReject = false;
  hubHintReject = null;
  outcomesReply = undefined;
  revisionQueries = [];
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;

    // GET /api/v1/pop/<hash>（按哈希读）：真 hub 匿名可读（公开面）——放在 401 拦截之前
    const popMatch = /^\/api\/v1\/pop\/([^/]+)$/.exec(p);
    if (popMatch && req.method === 'GET') {
      const ref = decodeURIComponent(popMatch[1]!);
      const doc = docs.get(ref);
      if (doc !== undefined) {
        respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE', ...(outcomesReply !== undefined ? { outcomes: outcomesReply } : {}) });
      } else {
        respond(res, 404, { code: 'E_NOT_FOUND', message: 'Document not found or not readable' });
      }
      return;
    }

    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }

    if (p === '/api/auth/me') {
      respond(res, 200, { username: OWNER });
      return;
    }
    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (revMatch && req.method === 'GET') {
      const [, owner, name, hash] = revMatch;
      if ((owner !== OWNER && owner !== 'ghost-alias') || name !== NAME) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      revisionQueries.push(url.search);
      const ref = decodeURIComponent(hash);
      if (tamperDoc !== null) {
        respond(res, 200, { root_hash: ref, document: tamperDoc, status: 'PRIVATE' });
        return;
      }
      const doc = docs.get(ref);
      if (doc !== undefined) {
        respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE', ...(outcomesReply !== undefined ? { outcomes: outcomesReply } : {}) });
      } else {
        respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
      }
      return;
    }
    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (instMatch) {
      const [, owner, name] = instMatch;
      // ghost-alias：改署名用例里「别名名下的旧坐标」
      if ((owner !== OWNER && owner !== 'ghost-alias') || name !== NAME) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      if (req.method === 'PATCH') {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        patchBodies.push(body);
        patchPaths.push(p);
        respond(res, 200, patchReply ?? { ok: true });
        return;
      }
      if (req.method === 'GET') {
        if (hubHintReject !== null) {
          // hub 自己在应答里写了 hint（如 422 协议校验的“怎么改”）：readFailure 兜底带出
          respond(res, 403, { code: 'E_FORBIDDEN', message: 'this practice is private', hint: hubHintReject });
          return;
        }
        if (scopeReject) {
          // 真 hub 的 403 话术：Requires scope: X（scopeHint 从这里取缺的范围）
          respond(res, 403, { code: 'E_SCOPE', message: 'this token cannot read this practice — Requires scope: practice:write' });
          return;
        }
        const wanted = url.searchParams.get('branch');
        if (wanted !== null && wanted !== 'main') {
          respond(res, 404, { error: `Branch "${wanted}" not found`, code: 'E_BRANCH_NOT_FOUND' });
          return;
        }
        respond(res, 200, {
          name: NAME,
          description: 'Served straight from the mock hub',
          visibility: 'PRIVATE',
          refines: null,
          owner: { account: owner },
          branches: [{ name: 'main', head_hash: chain[0]?.root_hash ?? null, is_default: true }],
          branch: 'main',
          branch_head_hash: chain[0]?.root_hash ?? null,
          revisions: chain,
        });
        return;
      }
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

const r1 = parseDocument(DOC1).rootHash;
const r2 = parseDocument(DOC2).rootHash;

describe('show 直读 hub', () => {
  it('地址：默认渲染支头的 StandardView（mock hub 没给 source → null）', async () => {
    const home = await hubHome();
    const out = await pop(home, ['show', `${OWNER}/${NAME}`]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    const view = json(out.stdout) as { hash: string; name: string; source: string | null };
    expect(view.hash).toBe(r2);
    expect(view.name).toBe('Direct read second');
    expect(view.source).toBeNull();

    // 裸 <name>（＝我的实例，owner 补当前账号名）：同一视图
    const bare = await pop(home, ['show', NAME]);
    expect(bare.code, `stderr=${bare.stderr}`).toBe(0);
    expect(json(bare.stdout)).toEqual(json(out.stdout));
  });

  it('--doc 输出等于 hub 返回的文档；支头时 stderr 指路 pull，stdout 保持纯 JSON', async () => {
    const home = await hubHome();
    const out = await pop(home, ['show', `${OWNER}/${NAME}`, '--doc']);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(DOC2);
    expect(out.stderr).toMatch(/v2, the branch head/);
    expect(out.stderr).toMatch(new RegExp(`to build on it, practi pull ${OWNER}/${NAME}@main`));
  });

  it('hub 回来的文档验根不符 → 退出 1，统一错误出口（stdout JSON）', async () => {
    const home = await hubHome();
    tamperDoc = DOC3;
    try {
      const out = await pop(home, ['show', `${OWNER}/${NAME}`]);
      expect(out.code).toBe(1);
      const body = json(out.stdout);
      expect(body.error.code).toBe('E_HUB_ERROR');
      expect(body.error.message).toMatch(/hash mismatch/);
    } finally {
      tamperDoc = null;
    }
  });

  it('--rev v1 出旧版本；--doc 旧版提示它不是头；前缀哈希同路', async () => {
    const home = await hubHome();
    const old = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', 'v1']);
    expect(old.code).toBe(0);
    expect((json(old.stdout) as { name: string }).name).toBe('Direct read first');

    const oldDoc = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', 'v1', '--doc']);
    expect(oldDoc.code).toBe(0);
    expect(JSON.parse(oldDoc.stdout)).toEqual(DOC1);
    expect(oldDoc.stderr).toMatch(/not the branch head \(head: v2\)/);
    expect(oldDoc.stderr).not.toMatch(/--base/);

    const byPrefix = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', r1.slice('sha256:'.length, 'sha256:'.length + 12), '--doc']);
    expect(byPrefix.code).toBe(0);
    expect(JSON.parse(byPrefix.stdout)).toEqual(DOC1);
  });

  it('--rev 给完整哈希：不在支的可见列表里也直接取，由 hub 说了算', async () => {
    const home = await hubHome();
    const out = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', parseDocument(DOC_UNLISTED).rootHash, '--doc']);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(DOC_UNLISTED);
    // 不知道它是不是头：不打支头提示
    expect(out.stderr).not.toMatch(/branch head/);
  });

  it('实例不存在 → hub 404 透传（统一错误出口：stdout JSON 带 status/code）', async () => {
    const home = await hubHome();
    const out = await pop(home, ['show', `${OWNER}/no-such`]);
    expect(out.code).toBe(1);
    const body = json(out.stdout);
    expect(body.error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(body.error.status).toBe(404);
    expect(body.error.message).toMatch(/HTTP 404/);
  });

  it('完整哈希：GET /api/v1/pop/<hash> 直读，同一 StandardView；--doc 给文档形态', async () => {
    const home = await hubHome();
    const out = await pop(home, ['show', r1]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    const view = json(out.stdout) as { hash: string; name: string };
    expect(view.hash).toBe(r1);
    expect(view.name).toBe('Direct read first');

    const doc = await pop(home, ['show', r1, '--doc']);
    expect(doc.code).toBe(0);
    expect(JSON.parse(doc.stdout)).toEqual(DOC1);
    expect(doc.stderr).not.toMatch(/branch head/); // 哈希源不知道它是不是某支的头
  });

  it('--rev 与哈希同给 → 用法错 64（哈希源已钉死那一版）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['show', r1, '--rev', 'v1']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
  });

  it('--choose（POP 3.0.0）：沿所选分支推导两张表；没选完 choicesNeeded、stderr 提醒', async () => {
    const home = await hubHome();
    const root = parseDocument(CHOICE_ROOT).rootHash;
    const b1 = parseDocument(CHOICE_ROOT.children[0]!).rootHash;
    const b2 = parseDocument(CHOICE_ROOT.children[1]!).rootHash;

    const undecided = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', root]);
    expect(undecided.code, `stderr=${undecided.stderr}`).toBe(0);
    const view = json(undecided.stdout) as { choicesNeeded: unknown[]; externalInputs?: unknown };
    expect('externalInputs' in view).toBe(false);
    expect(view.choicesNeeded).toHaveLength(1);
    expect(undecided.stderr).toContain('1 choice(s) still undecided');

    const tea = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', root, '--choose', `${root.slice(7, 15)}:${b1.slice(7, 15)}`]);
    expect(tea.code, `stderr=${tea.stderr}`).toBe(0);
    const teaView = json(tea.stdout) as { externalInputs: { name: string }[]; finalOutputs: { name: string }[]; choicesNeeded?: unknown };
    expect(teaView.choicesNeeded).toBeUndefined();
    expect(teaView.externalInputs.map((d) => d.name)).toEqual(['tea leaves']);
    expect(teaView.finalOutputs.map((d) => d.name)).toEqual(['cup of tea']);

    const esp = await pop(home, ['show', `${OWNER}/${NAME}`, '--rev', root, '--choose', `${root.slice(7, 15)}:${b2.slice(7, 15)}`]);
    expect(esp.code).toBe(0);
    const espView = json(esp.stdout) as { externalInputs: { name: string }[] };
    expect(espView.externalInputs.map((d) => d.name)).toEqual(['espresso beans']);
  });

  it('--choose 传两次（回归：选项表声明 multiple 前 parseArgs 只留最后一个）：两个 choice 都选完', async () => {
    const home = await hubHome();
    const tRoot = parseDocument(TWO_CHOICE_ROOT).rootHash;
    const hashes = parseDocument(TWO_CHOICE_ROOT).nodeHashes;
    const byName = (name: string): string => {
      const hit = [...hashes.entries()].find(([, n]) => n.name === name);
      if (hit === undefined) throw new Error(`fixture has no node named "${name}"`);
      return hit[0];
    };

    const both = await pop(home, [
      'show',
      `${OWNER}/${NAME}`,
      '--rev',
      tRoot,
      '--choose',
      `${byName('Ship release')}:${byName('Manual route')}`,
      '--choose',
      `${byName('Which host')}:${byName('Ship to A')}`,
    ]);
    expect(both.code, `stdout=${both.stdout} stderr=${both.stderr}`).toBe(0);
    const view = json(both.stdout) as { choicesNeeded?: unknown; externalInputs: { name: string }[] };
    expect(view.choicesNeeded).toBeUndefined();
    // 修前的行为：只剩第二个选择生效，choicesNeeded 里留着外层 choice、externalInputs 不出现
    expect('externalInputs' in view).toBe(true);
    expect(view.externalInputs.map((d) => d.name)).toEqual(['host A account']);
    expect(both.stderr).not.toContain('still undecided');
  });
});

describe('show 的 outcomes（照做结果）', () => {
  const OUTCOMES = {
    useful: 2,
    not_useful: 0,
    mine: { state: 'useful', note: null, refs: [], created_at: '2026-12-25T01:00:00.000Z', state_changed_at: '2026-12-25T01:00:00.000Z' },
  };

  it('地址源：修订请求带 ?source=1&outcomes=1，应答的 outcomes 原样并入顶层、排在 source 之后；--doc 不带', async () => {
    const home = await hubHome();
    outcomesReply = OUTCOMES;
    revisionQueries = [];
    try {
      const out = await pop(home, ['show', `${OWNER}/${NAME}`]);
      expect(out.code, `stderr=${out.stderr}`).toBe(0);
      expect(revisionQueries).toEqual(['?source=1&outcomes=1']);
      const view = json(out.stdout) as { source: unknown; outcomes: unknown };
      const keys = Object.keys(view);
      expect(keys[keys.length - 2]).toBe('source');
      expect(keys[keys.length - 1]).toBe('outcomes');
      expect(view.source).toBeNull(); // mock 没给 source → null
      expect(view.outcomes).toEqual(OUTCOMES); // 形状原样（mine 是完整的 OutcomeView）

      const doc = await pop(home, ['show', `${OWNER}/${NAME}`, '--doc']);
      expect(doc.code).toBe(0);
      expect(JSON.parse(doc.stdout)).toEqual(DOC2); // 文档原样，不带 outcomes
    } finally {
      outcomesReply = undefined;
    }
  });

  it('哈希源：GET /api/v1/pop/<hash> 的应答带 outcomes → 顶层并入（无 source 键，outcomes 排最后）', async () => {
    const home = await hubHome();
    outcomesReply = OUTCOMES;
    try {
      const out = await pop(home, ['show', r1]);
      expect(out.code, `stderr=${out.stderr}`).toBe(0);
      const view = json(out.stdout) as { hash: string; outcomes: unknown };
      expect(view.hash).toBe(r1);
      expect(Object.keys(view).at(-1)).toBe('outcomes');
      expect(view).not.toHaveProperty('source'); // 哈希源不带出处键
      expect(view.outcomes).toEqual(OUTCOMES);
    } finally {
      outcomesReply = undefined;
    }
  });

  it('旧 hub 无 outcomes、或两个数不齐 → 整个键不写（两条源同）', async () => {
    const home = await hubHome();
    // undefined＝旧 hub：应答不带 outcomes 键
    const oldAddress = await pop(home, ['show', `${OWNER}/${NAME}`]);
    expect(oldAddress.code).toBe(0);
    expect(json(oldAddress.stdout)).not.toHaveProperty('outcomes');
    const oldHash = await pop(home, ['show', r1]);
    expect(oldHash.code).toBe(0);
    expect(json(oldHash.stdout)).not.toHaveProperty('outcomes');

    // 两个数不齐（缺 not_useful）→ 也不写
    outcomesReply = { useful: 2 };
    try {
      const badAddress = await pop(home, ['show', `${OWNER}/${NAME}`]);
      expect(badAddress.code).toBe(0);
      expect(json(badAddress.stdout)).not.toHaveProperty('outcomes');
      const badHash = await pop(home, ['show', r1]);
      expect(badHash.code).toBe(0);
      expect(json(badHash.stdout)).not.toHaveProperty('outcomes');
    } finally {
      outcomesReply = undefined;
    }
  });

  it('匿名读 show <hash>：outcomes.mine 照 hub 给的 null', async () => {
    const dir = tempDataDir();
    await init(dir);
    useHubUrl(baseUrl); // 从没登录过的配置家 → readFetch 以匿名发
    outcomesReply = { useful: 0, not_useful: 0, mine: null };
    try {
      const out = await pop(dir, ['show', r1]);
      expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
      const view = json(out.stdout) as { outcomes: { useful: number; mine: unknown } };
      expect(view.outcomes).toEqual({ useful: 0, not_useful: 0, mine: null });
    } finally {
      outcomesReply = undefined;
    }
  });
});

describe('log 直读 hub', () => {
  it('tip 在先，行带 created_at/status（输出统一成 JSON，--limit 不再截断）', async () => {
    const home = await hubHome();
    const out = await pop(home, ['log', `${OWNER}/${NAME}`]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    const parsed = json(out.stdout) as { practice: string; branch: string; revisions: { seq: number; message: string; created_at: string }[] };
    expect(parsed.practice).toBe(`${OWNER}/${NAME}`);
    expect(parsed.branch).toBe('main');
    expect(parsed.revisions.map((r) => r.seq)).toEqual([2, 1]); // tip 在先
    expect(parsed.revisions[0]).toMatchObject({ message: 'second revision', created_at: '2026-11-26T10:00:00.000Z' });
    expect(parsed.revisions[1]).toMatchObject({ message: 'first revision', created_at: '2026-11-25T09:00:00.000Z' });
  });

  it('--json 与默认输出一致（唯一形状：practice/branch/revisions 六字段）', async () => {
    const home = await hubHome();
    const plain = await pop(home, ['log', `${OWNER}/${NAME}`]);
    const js = await pop(home, ['log', `${OWNER}/${NAME}`, '--json']);
    expect(plain.code).toBe(0);
    expect(js.code).toBe(0);
    const expected = {
      practice: `${OWNER}/${NAME}`,
      branch: 'main',
      revisions: chain.map((c) => ({
        seq: c.seq,
        root_hash: c.root_hash,
        parent_hash: c.parent_hash,
        message: c.message,
        created_at: c.created_at,
        status: c.status,
      })),
    };
    expect(json(plain.stdout)).toEqual(expected);
    expect(json(js.stdout)).toEqual(json(plain.stdout));
  });

  it('hub 回 403 E_SCOPE → 退出 3，error.code 是 E_SCOPE，hint 是完整的重登命令', async () => {
    // 旧单文件凭据，scope 只含 practice:read（hubFailure 不读身份——当前范围未知，hint 全列）
    const home = tempDataDir();
    await init(home);
    useHubUrl(baseUrl);
    fs.writeFileSync(
      path.join(home, 'practi.auth.json'),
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
    scopeReject = true;
    try {
      const out = await pop(home, ['log', `${OWNER}/${NAME}`]);
      expect(out.code).toBe(3);
      const body = json(out.stdout);
      expect(body.error.code).toBe('E_SCOPE');
      expect(body.error.status).toBe(403);
      expect(body.error.hint).toContain('practi login --scopes "');
      // 补上了缺的 practice:write；危险范围 sub-account:manage 不自动加
      expect(body.error.hint).toContain('practice:write');
      expect(body.error.hint).not.toContain('sub-account:manage');
    } finally {
      scopeReject = false;
    }
  });

  it('hub 的应答带 hint（非 E_SCOPE）→ error.hint 原样是 hub 的那句话', async () => {
    const home = await hubHome();
    const said = 'ask the owner to share the practice with you, or sign in as a collaborator';
    hubHintReject = said;
    try {
      const out = await pop(home, ['log', `${OWNER}/${NAME}`]);
      expect(out.code).toBe(3);
      const body = json(out.stdout);
      expect(body.error.code).toBe('E_FORBIDDEN');
      expect(body.error.status).toBe(403);
      expect(body.error.hint).toBe(said);
    } finally {
      hubHintReject = null;
    }
  });

  it('裸 <name>（＝我的实例）与地址同一历史；不带参数 → 用法错 64（helper 带着默认 --data-dir，裸跑面见 basics）', async () => {
    const home = await hubHome();
    const bare = await pop(home, ['log', NAME]);
    expect(bare.code, `stderr=${bare.stderr}`).toBe(0);
    expect((json(bare.stdout) as { practice: string }).practice).toBe(`${OWNER}/${NAME}`);

    const bad = await pop(home, ['log']);
    expect(bad.code).toBe(64);
    const body = json(bad.stdout);
    expect(body.error.code).toBe('E_USAGE');
    expect(body.error.usage).toMatch(/practi log/);
  });
});

describe('set：PATCH 实例元数据', () => {
  it('body 只含给过的字段；输出=最后一次 PATCH 的 hub 应答原样', async () => {
    const home = await hubHome();
    patchBodies = [];

    const one = await pop(home, ['set', `${OWNER}/${NAME}`, '--description', 'fresh text']);
    expect(one.code, `stderr=${one.stderr}`).toBe(0);
    expect(json(one.stdout)).toEqual({ ok: true });
    expect(patchBodies).toEqual([{ description: 'fresh text' }]);

    const two = await pop(home, ['set', `${OWNER}/${NAME}`, '--name', 'renamed-p', '--refines', r1]);
    expect(two.code).toBe(0);
    expect(json(two.stdout)).toEqual({ ok: true });
    expect(patchBodies[1]).toEqual({ name: 'renamed-p', refines: r1 });

    const clear = await pop(home, ['set', `${OWNER}/${NAME}`, '--description', '']);
    expect(clear.code).toBe(0);
    expect(patchBodies[2]).toEqual({ description: '' });
    expect(patchBodies[2] && 'name' in patchBodies[2]).toBe(false);

    const clearEdge = await pop(home, ['set', `${OWNER}/${NAME}`, '--refines', '']);
    expect(clearEdge.code).toBe(0);
    expect(patchBodies[3]).toEqual({ refines: null });
  });

  it('一个字段都不给 → 用法错 64（E_USAGE 带 usage），不发请求', async () => {
    const home = await hubHome();
    patchBodies = [];
    const none = await pop(home, ['set', `${OWNER}/${NAME}`]);
    expect(none.code).toBe(64);
    const body = json(none.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toMatch(/nothing to set/);
    expect(body.usage).toMatch(/practi set <ref>/);
    expect(patchBodies).toHaveLength(0);
  });

  it('hub 404 → 统一错误出口（stdout JSON，退出 1）；地址不是 hub 实例 → 用法错 64', async () => {
    const home = await hubHome();
    const nf = await pop(home, ['set', `${OWNER}/missing-p`, '--name', 'x']);
    expect(nf.code).toBe(1);
    const nfBody = json(nf.stdout);
    expect(nfBody.error.status).toBe(404);
    expect(nfBody.error.message).toMatch(/HTTP 404/);

    const bad = await pop(home, ['set', 'p/q/r', '--name', 'x']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
    expect(json(bad.stdout).error.message).toMatch(/<ref>/);
  });

  it('裸 <name>＝我自己的实例：PATCH 路径的 owner 是登录账号（/api/auth/me 补全）', async () => {
    const home = await hubHome();
    patchBodies = [];
    patchPaths = [];
    const out = await pop(home, ['set', NAME, '--name', 'x']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({ ok: true });
    expect(patchPaths).toEqual([`/api/v1/instances/${OWNER}/${NAME}`]);
    expect(patchBodies).toEqual([{ name: 'x' }]);
  });

  it('改名成功后，本机记着旧地址的工作稿跟着搬（stderr 逐个提示）；别的稿不动', async () => {
    const home = await hubHome();
    patchReply = { ok: true, changes: { name: { from: NAME, to: 'renamed-p' } } };
    const metaOf = (draft: string) =>
      JSON.parse(fs.readFileSync(path.join(home, 'drafts', `${draft}.meta.json`), 'utf8')) as {
        source: { owner: string; name: string } | null;
        last_push: { owner: string; name: string } | null;
      };
    expect((await pop(home, ['pull', `${OWNER}/${NAME}`])).code).toBe(0);
    expect((await pop(home, ['pull', `${OWNER}/${NAME}`, 'copy'])).code).toBe(0);
    expect((await pop(home, ['new', 'unrelated'])).code).toBe(0);
    expect(metaOf(NAME).source).toMatchObject({ owner: OWNER, name: NAME });

    const renamed = await pop(home, ['set', `${OWNER}/${NAME}`, '--name', 'renamed-p']);
    expect(renamed.code, `stderr=${renamed.stderr}`).toBe(0);
    expect(json(renamed.stdout)).toEqual(patchReply);
    expect(renamed.stderr).toContain(`draft "${NAME}" now records ${OWNER}/renamed-p — practi push ${NAME} lands there`);
    expect(renamed.stderr).toContain(`draft "copy" now records ${OWNER}/renamed-p — practi push copy lands there`);
    expect(renamed.stderr).not.toContain('unrelated');
    expect(metaOf(NAME).source).toMatchObject({ owner: OWNER, name: 'renamed-p', branch: 'main' });
    expect(metaOf('copy').source).toMatchObject({ owner: OWNER, name: 'renamed-p' });
    expect(metaOf('unrelated').source).toBeNull();
  });

  it('改署名：新地址取 hub 应答的 changes.alias.to（回主名时是账号名）；地址没变就不动稿子', async () => {
    const home = await hubHome();
    const metaOf = (draft: string) =>
      JSON.parse(fs.readFileSync(path.join(home, 'drafts', `${draft}.meta.json`), 'utf8')) as { source: { owner: string; name: string } | null };
    // 稿子记的是别名名下的旧坐标
    expect((await pop(home, ['pull', `ghost-alias/${NAME}`, 'signed'])).code).toBe(0);
    expect(metaOf('signed').source).toMatchObject({ owner: 'ghost-alias', name: NAME });

    patchReply = { ok: true, changes: { alias: { from: 'ghost-alias', to: OWNER } } };
    const back = await pop(home, ['set', `ghost-alias/${NAME}`, '--alias', '']);
    expect(back.code, `stderr=${back.stderr}`).toBe(0);
    expect(back.stderr).toContain(`draft "signed" now records ${OWNER}/${NAME} — practi push signed lands there`);
    expect(metaOf('signed').source).toMatchObject({ owner: OWNER, name: NAME });

    // 改描述不动地址：没有提示、稿子不变
    patchReply = { ok: true };
    const desc = await pop(home, ['set', `${OWNER}/${NAME}`, '--description', 'x']);
    expect(desc.code).toBe(0);
    expect(desc.stderr).not.toContain('now records');
    expect(metaOf('signed').source).toMatchObject({ owner: OWNER, name: NAME });
  });
});

describe('配置面', () => {
  it('me 未登录：JSON 错误、退出码 2（E_NOT_LOGGED_IN）', async () => {
    const bare = tempDataDir();
    const me = await pop(bare, ['me']);
    expect(me.code).toBe(2);
    const body = json(me.stdout);
    expect(body.error.code).toBe('E_NOT_LOGGED_IN');
    expect(body.error.message).toMatch(/not logged in/);
  });

  it('init / config：退役指引 + 退出 64（E_RETIRED JSON）', async () => {
    const bare = tempDataDir();
    const ir = await pop(bare, ['init']);
    expect(ir.code).toBe(64);
    const irBody = json(ir.stdout);
    expect(irBody.error.code).toBe('E_RETIRED');
    expect(irBody.error.message).toMatch(/`practi init` was retired/);
    expect(irBody.error.message).toMatch(/`practi me`/);

    const cr = await pop(bare, ['config']);
    expect(cr.code).toBe(64);
    expect(json(cr.stdout).error.message).toMatch(/`practi config` was retired/);
  });
});
