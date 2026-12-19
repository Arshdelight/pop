import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { fetchDirectInstance, HubApiError } from '../src/client.js';
import { CliError } from '../src/cli/errors.js';
import { freePort, init, restoreHubUrl, tempDataDir, useHubUrl } from './helpers.js';
import { planRewrite, sendRewrite, type CommitRow } from '../src/rewrite.js';

/**
 * rewrite 模块（practi 1.0 第 3a 步，规格 10.1）的正反例：planRewrite 在客户端拼出**整实例**
 * 的改写计划——别的支够得着的版本一律留下、seq 照服务端排法本地模拟；sendRewrite 复查支头后
 * 发送。断链、权限不够、头被动都在本地或复查处拦下（零写请求）。
 * mock hub 打桩照真 hub 的 forceRewriteBranch（hub 仓 instances.ts）：parent 缺失 400、
 * stable 排序重编号 1..n、支表对齐（缺席的非默认支删、默认支挪到新链头）、
 * 应答 { ok, instance_id, head, dropped, commits }；实例视图带 writable/manageable/privileged。
 * 模块级测试（不经 CLI 子进程）：配置家用临时目录，hub 指 127.0.0.1 的 mock。
 */

/* 文档都够长（不触发 W_THIN_CONTENT——模块测试不校验，但与其它套件同款书写） */
const DOC1 = { type: 'action', name: 'Tea', description: 'first', content: 'The first revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };
const DOC2 = { type: 'action', name: 'Tea', description: 'second', content: 'The second revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };
const DOC3 = { type: 'action', name: 'Tea', description: 'third', content: 'The third revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };
const DOC_AMENDED = { type: 'action', name: 'Tea', description: 'amended', content: 'The amended head body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };

const r1 = parseDocument(DOC1).rootHash;
const r2 = parseDocument(DOC2).rootHash;
const r3 = parseDocument(DOC3).rootHash;
const rX = parseDocument(DOC_AMENDED).rootHash;

const OWNER = 'rewriter';
const NAME = 'tea';

interface Row {
  seq: number;
  root_hash: string;
  parent_hash: string | null;
  message: string;
}

interface InstanceState {
  branches: Map<string, Row[]>;
  access?: { writable: boolean; manageable: boolean; privileged: boolean };
}

let server: http.Server;
let baseUrl: string;
/** key `owner/name` → 实例状态（支链新的在先） */
let instances: Map<string, InstanceState>;
let forcePosts: { key: string; branch: string; body: Record<string, unknown> }[];
/** 覆写 force 端点的应答（403 用例） */
let forceReply: { status: number; body: Record<string, unknown> } | null;

const rev = (seq: number, root: string, parent: string | null, message: string): Row => ({
  seq, root_hash: root, parent_hash: parent, message,
});

/** main 支从链表建（新的在先、seq 1..n） */
function seedInstance(key: string, chain: { doc: unknown; message: string }[]): void {
  const state: InstanceState = { branches: new Map([['main', []]]) };
  instances.set(key, state);
  let parent: string | null = null;
  let seq = 1;
  for (const entry of chain) {
    const root = parseDocument(entry.doc).rootHash;
    state.branches.get('main')!.unshift(rev(seq, root, parent, entry.message));
    parent = root;
    seq += 1;
  }
}

/** 从 main 的某个根分出支（那支的链＝main 里从这个根到根的部分，照 mock 建支路由的语义） */
function forkFrom(key: string, name: string, fromRoot: string): void {
  const main = instances.get(key)!.branches.get('main')!;
  const idx = main.findIndex((r) => r.root_hash === fromRoot);
  instances.get(key)!.branches.set(name, main.slice(idx).map((r) => ({ ...r })));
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

/** mock 的 force 端点（照真 hub：整实例重建）——push.test.ts 的同款，抽小了只留模块用例要的 */
function rebuild(key: string, targetBranch: string, body: Record<string, unknown>): { status: number; payload: Record<string, unknown> } {
  const state = instances.get(key)!;
  const commits = body.commits as { root_hash: string; parent_hash: string | null; message: string }[];
  if (!Array.isArray(commits) || commits.length === 0) {
    return { status: 400, payload: { code: 'E_SCHEMA', message: 'force push must carry a non-empty `commits` array' } };
  }
  const rootsInCommits = new Set(commits.map((c) => c.root_hash));
  if (commits.find((c) => c.parent_hash !== null && !rootsInCommits.has(c.parent_hash))) {
    return { status: 400, payload: { code: 'E_SCHEMA', message: 'the chain is broken (a parent is missing from `commits`)' } };
  }
  // seq 服务端统一收口：stable 排序 parent null 在前，再反复取「parent 已放置、自己未放置」的第一条
  const sorted = [...commits].sort((a, b) => (a.parent_hash === null ? -1 : b.parent_hash === null ? 1 : 0));
  const placed = new Set<string | null>([null]);
  const ordered: { root_hash: string; parent_hash: string | null; message: string; seq: number }[] = [];
  while (ordered.length < sorted.length) {
    const next = sorted.find((c) => placed.has(c.parent_hash) && !placed.has(c.root_hash));
    if (!next) return { status: 400, payload: { code: 'E_SCHEMA', message: 'the chain is broken (a parent is missing from `commits`)' } };
    ordered.push({ ...next, seq: ordered.length + 1 });
    placed.add(next.root_hash);
  }
  const newRoots = new Set(ordered.map((c) => c.root_hash));
  const head = ordered[ordered.length - 1]!.root_hash;
  const pointers = { ...((body.branches ?? {}) as Record<string, string | null>) };
  const dangling = Object.entries(pointers).find(([, r]) => r !== null && !newRoots.has(r));
  if (dangling) {
    return { status: 400, payload: { code: 'E_SCHEMA', message: `branch "${dangling[0]}" points at ${dangling[1]}, which is not on the new chain` } };
  }
  if (!(targetBranch in pointers)) pointers[targetBranch] = head;
  const seqByRoot = new Map(ordered.map((c) => [c.root_hash, c.seq]));
  const byRoot = new Map(ordered.map((c) => [c.root_hash, c]));
  const historyFrom = (headRoot: string | null): Row[] => {
    const walk: { root_hash: string; parent_hash: string | null; message: string }[] = [];
    for (let cur = headRoot; cur !== null; ) {
      const c = byRoot.get(cur)!;
      walk.push(c);
      cur = c.parent_hash;
    }
    return walk.map((c) => rev(seqByRoot.get(c.root_hash)!, c.root_hash, c.parent_hash, c.message));
  };
  const oldRoots = new Set<string>();
  for (const rows of state.branches.values()) for (const r of rows) oldRoots.add(r.root_hash);
  const next = new Map<string, Row[]>();
  for (const [b, headRoot] of Object.entries(pointers)) next.set(b, historyFrom(headRoot));
  if (!next.has('main')) next.set('main', historyFrom(head)); // 缺席的默认支挪到新链头
  state.branches = next;
  const dropped = [...oldRoots].filter((r) => !newRoots.has(r)).length;
  return { status: 200, payload: { ok: true, instance_id: 'inst-rewrite', head, dropped, commits: ordered.length } };
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', baseUrl);
    const p = url.pathname;

    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)(\/branches\/([^/]+)\/revisions)?$/.exec(p);
    if (instMatch) {
      const [, owner, name, revSeg, branchName] = instMatch;
      const key = `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;
      const state = instances.get(key);
      if (revSeg && req.method === 'POST') {
        if (!state) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const target = decodeURIComponent(branchName!);
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        forcePosts.push({ key, branch: target, body });
        if (forceReply !== null) {
          respond(res, forceReply.status, forceReply.body);
          return;
        }
        const out = rebuild(key, target, body);
        respond(res, out.status, out.payload);
        return;
      }
      if (!state) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const wanted = url.searchParams.get('branch') ?? 'main';
      const chain = state.branches.get(wanted);
      if (chain === undefined) {
        respond(res, 404, { error: `Branch "${wanted}" not found`, code: 'E_BRANCH_NOT_FOUND' });
        return;
      }
      const access = state.access ?? { writable: true, manageable: true, privileged: true };
      respond(res, 200, {
        name: decodeURIComponent(name),
        description: 'served by the rewrite mock hub',
        visibility: 'PRIVATE',
        owner: { account: decodeURIComponent(owner) },
        branches: [...state.branches.entries()].map(([b, rows]) => ({ name: b, head_hash: rows[0]?.root_hash ?? null, is_default: b === 'main' })),
        branch: wanted,
        branch_head_hash: chain[0]?.root_hash ?? null,
        revisions: chain,
        fork: null,
        issues_enabled: true,
        writable: access.writable,
        manageable: access.manageable,
        privileged: access.privileged,
      });
      return;
    }

    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** 已登录凭据的临时配置家（模块级调用也要过 authedFetch 的本地检查） */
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

function resetHub(): void {
  instances = new Map();
  forcePosts = [];
  forceReply = null;
}

/** planRewrite + sendRewrite 的一步式调用（正例用） */
async function rewrite(dataDir: string, target: { branch?: string }, transform: (chain: (CommitRow & { seq: number })[]) => CommitRow[], opts: { newRoot?: string; documents?: { root_hash: string; document: unknown }[] } = {}) {
  const plan = await planRewrite(dataDir, baseUrl, { owner: OWNER, name: NAME, ...target }, { transform, newRoot: opts.newRoot });
  const reply = await sendRewrite(dataDir, { owner: OWNER, name: NAME, ...target }, plan, opts.documents ?? []);
  return { plan, reply };
}

describe('rewrite：别的支够得着的版本一律留下', () => {
  it('drop 中间的版本：别的支（从它分出）把它留在 commits；seq 模拟与服务端一致（那支的编号跟着重排）', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }, { doc: DOC2, message: 'second' }, { doc: DOC3, message: 'third' }]);
    forkFrom(`${OWNER}/${NAME}`, 'dev', r2); // dev：[v2, v1]
    const home = await hubHome();

    const { plan, reply } = await rewrite(home, {}, (chain) => [
      { root_hash: chain[0]!.root_hash, parent_hash: chain[1]!.parent_hash, message: chain[0]!.message }, // 丢 v2：头接它的父
      ...chain.slice(2),
    ]);
    expect(plan.commits).toEqual([
      { root_hash: r3, parent_hash: r1, message: 'third' },
      { root_hash: r1, parent_hash: null, message: 'first' },
      { root_hash: r2, parent_hash: r1, message: 'second' }, // dev 还够得着 → 留下
    ]);
    expect(plan.branches).toEqual({ main: r3, dev: r2 });
    expect(plan.dropped).toBe(0);
    expect(plan.chain).toEqual([
      { root_hash: r3, parent_hash: r1, message: 'third', seq: 2 },
      { root_hash: r1, parent_hash: null, message: 'first', seq: 1 },
    ]);
    expect(plan.old_head).toBe(r3);
    expect(plan.head).toBe(r3);
    // 应答的 head 照真 hub＝ordered 末条（seq 最后排到的那条）——多链重建时这里落到 dev 的头
    expect(reply).toMatchObject({ ok: true, head: r2, dropped: 0, commits: 3 });
    expect(forcePosts).toHaveLength(1);
    expect(forcePosts[0]!.body.branches).toEqual({ main: r3, dev: r2 });

    // seq 模拟与服务端一致：main 重排为 2/1，dev 的 v2 从 2 挪到 3
    const mainView = await fetchDirectInstance(home, baseUrl, OWNER, NAME, undefined, 'main');
    expect(mainView.revisions.map((r) => ({ root: r.root_hash, seq: r.seq }))).toEqual([
      { root: r3, seq: 2 },
      { root: r1, seq: 1 },
    ]);
    const devView = await fetchDirectInstance(home, baseUrl, OWNER, NAME, undefined, 'dev');
    expect(devView.revisions.map((r) => ({ root: r.root_hash, seq: r.seq }))).toEqual([
      { root: r2, seq: 3 },
      { root: r1, seq: 1 },
    ]);
    expect(plan.chain.map((c) => c.seq)).toEqual(mainView.revisions.map((r) => r.seq));
  });

  it('reset：谁也够不着的版本才丢（dropped 记数），默认支挪到新头、dev 支原头不动', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }, { doc: DOC2, message: 'second' }, { doc: DOC3, message: 'third' }]);
    forkFrom(`${OWNER}/${NAME}`, 'dev', r1); // dev 就是 v1
    const home = await hubHome();

    const { plan, reply } = await rewrite(home, {}, (chain) => chain.filter((c) => c.seq <= 1)); // reset 到 v1
    expect(plan.commits).toEqual([{ root_hash: r1, parent_hash: null, message: 'first' }]);
    expect(plan.branches).toEqual({ main: r1, dev: r1 });
    expect(plan.dropped).toBe(2); // v2、v3 谁也够不着
    expect(reply).toMatchObject({ dropped: 2, head: r1 });
    const devView = await fetchDirectInstance(home, baseUrl, OWNER, NAME, undefined, 'dev');
    expect(devView.branch_head_hash).toBe(r1); // dev 原样
  });

  it('amend：指着旧头的另一支不动——旧头以那支的历史留在 commits，支表照旧', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }, { doc: DOC2, message: 'second' }]);
    forkFrom(`${OWNER}/${NAME}`, 'dev', r2); // dev 头就是 v2（amend 要换掉的那条）
    const home = await hubHome();

    const { plan, reply } = await rewrite(
      home,
      {},
      (chain) => [{ root_hash: rX, parent_hash: chain[0]!.parent_hash, message: 'amended head' }, ...chain.slice(1)],
      { newRoot: rX, documents: [{ root_hash: rX, document: DOC_AMENDED }] },
    );
    expect(plan.commits).toEqual([
      { root_hash: rX, parent_hash: r1, message: 'amended head' },
      { root_hash: r1, parent_hash: null, message: 'first' },
      { root_hash: r2, parent_hash: r1, message: 'second' }, // dev 指着旧头 → 旧头留下
    ]);
    expect(plan.branches).toEqual({ main: rX, dev: r2 });
    expect(plan.dropped).toBe(0);
    expect(plan.chain.map((c) => c.root_hash)).toEqual([rX, r1]);
    expect(reply).toMatchObject({ ok: true, head: r2, dropped: 0 }); // 应答 head＝ordered 末条（dev 的头）
    const devView = await fetchDirectInstance(home, baseUrl, OWNER, NAME, undefined, 'dev');
    expect(devView.revisions.map((r) => r.root_hash)).toEqual([r2, r1]); // dev 一条没动
  });
});

describe('rewrite：反例（本地拦下，零写请求）', () => {
  it('hub 上的历史断链 → E_HUB_ERROR（不发请求）', async () => {
    resetHub();
    const ghost = `sha256:${'ab'.repeat(32)}`;
    instances.set(`${OWNER}/broken`, {
      branches: new Map([['main', [rev(2, r3, ghost, 'orphan')]]]),
    });
    const home = await hubHome();
    const err = await planRewrite(home, baseUrl, { owner: OWNER, name: 'broken' }, { transform: (c) => c }).catch((e: unknown) => e as CliError);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('E_HUB_ERROR');
    expect((err as CliError).message).toMatch(/the history of rewriter\/broken is broken on the hub — nothing was changed/);
    expect(forcePosts).toHaveLength(0);
  });

  it('准备期间头被人动了 → E_HEAD_MOVED（零写请求，hint 重跑命令）', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }, { doc: DOC2, message: 'second' }]);
    const home = await hubHome();
    const plan = await planRewrite(home, baseUrl, { owner: OWNER, name: NAME }, { transform: (chain) => chain.slice(1) });
    // plan 与 send 之间，hub 头往前走了
    const main = instances.get(`${OWNER}/${NAME}`)!.branches.get('main')!;
    main.unshift(rev(3, r3, main[0]!.root_hash, 'rival push'));
    const err = await sendRewrite(home, { owner: OWNER, name: NAME }, plan, []).catch((e: unknown) => e as CliError);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('E_HEAD_MOVED');
    expect((err as CliError).message).toBe(`the head of ${OWNER}/${NAME}@main moved while the rewrite was being prepared`);
    expect((err as CliError).hint).toBe('run the command again');
    expect((err as CliError).exitCode).toBe(1);
    expect(forcePosts).toHaveLength(0);
  });

  it('hub 回 403 → hint 覆盖为权限那句话', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }, { doc: DOC2, message: 'second' }]);
    const home = await hubHome();
    const plan = await planRewrite(home, baseUrl, { owner: OWNER, name: NAME }, { transform: (chain) => chain.slice(1) });
    forceReply = { status: 403, body: { code: 'E_FORBIDDEN', message: 'forbidden by the hub' } };
    try {
      const err = await sendRewrite(home, { owner: OWNER, name: NAME }, plan, []).catch((e: unknown) => e as CliError);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('E_FORBIDDEN');
      expect((err as CliError).exitCode).toBe(3);
      expect((err as CliError).hint).toBe('rewriting history needs the owner or an organization admin — collaborators cannot');
    } finally {
      forceReply = null;
    }
  });

  it('manageable === false（editor 协作者）→ 本地 E_FORBIDDEN 退出 3，零请求', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }]);
    instances.get(`${OWNER}/${NAME}`)!.access = { writable: true, manageable: false, privileged: true };
    const home = await hubHome();
    const err = await planRewrite(home, baseUrl, { owner: OWNER, name: NAME }, { transform: (c) => c }).catch((e: unknown) => e as CliError);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('E_FORBIDDEN');
    expect((err as CliError).exitCode).toBe(3);
    expect((err as CliError).message).toBe('rewriting history needs the owner or an organization admin — collaborators cannot');
    expect((err as CliError).hint).toContain(`practi fork ${OWNER}/${NAME}`);
    expect(forcePosts).toHaveLength(0);
  });

  it('目标支不在支表 → E_BRANCH_NOT_FOUND，hint 指 practi branch', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }]);
    const home = await hubHome();
    const err = await planRewrite(home, baseUrl, { owner: OWNER, name: NAME, branch: 'ghost' }, { transform: (c) => c }).catch((e: unknown) => e as CliError);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('E_BRANCH_NOT_FOUND');
    expect((err as CliError).hint).toBe(`list them with practi branch ${OWNER}/${NAME}`);
    expect(forcePosts).toHaveLength(0);
  });

  it('transform 产出未知根且没给 newRoot → E_LOCAL（internal）', async () => {
    resetHub();
    seedInstance(`${OWNER}/${NAME}`, [{ doc: DOC1, message: 'first' }]);
    const home = await hubHome();
    const err = await planRewrite(home, baseUrl, { owner: OWNER, name: NAME }, { transform: () => [{ root_hash: rX, parent_hash: null, message: 'x' }] }).catch(
      (e: unknown) => e as CliError,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('E_LOCAL');
    expect((err as CliError).message).toBe('internal: transform produced an unknown root');
    expect(forcePosts).toHaveLength(0);
  });

  it('实例不在场 → 视图的 404 原样上抛（HubApiError）', async () => {
    resetHub();
    const home = await hubHome();
    const err = await planRewrite(home, baseUrl, { owner: OWNER, name: 'ghost' }, { transform: (c) => c }).catch((e: unknown) => e as HubApiError);
    expect(err).toBeInstanceOf(HubApiError);
    expect((err as HubApiError).status).toBe(404);
    expect((err as HubApiError).code).toBe('E_INSTANCE_NOT_FOUND');
  });
});
