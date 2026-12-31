import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi 1.0 第 3b 步：branch（10.4）、history（10.3）、issue（4.3）——直接操作 hub 上的
 * 实例。mock hub 打桩照真 hub：实例视图带 writable/manageable/privileged、POST branches
 * （from_hash 必须是实例已登记版本、重名 409 E_DUPLICATE）、DELETE branches/<支>（默认支
 * 422 E_DEFAULT_BRANCH）、?force=1 整实例重建（push.test.ts 同款：stable 排序重编号、支表
 * 对齐）、issues 六条路由。配置家用临时目录，全部走 127.0.0.1。
 */

const DOC1 = { type: 'action', name: 'Tea', description: 'first', content: 'The first revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };
const DOC2 = { type: 'action', name: 'Tea', description: 'second', content: 'The second revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };
const DOC3 = { type: 'action', name: 'Tea', description: 'third', content: 'The third revision body with enough prose to pass the quality bar.', outputs: [{ name: 'tea', spec: 'exists' }] };

const r1 = parseDocument(DOC1).rootHash;
const r2 = parseDocument(DOC2).rootHash;
const r3 = parseDocument(DOC3).rootHash;

const OWNER = 'tester';

interface Rev {
  seq: number;
  root_hash: string;
  parent_hash: string | null;
  message: string;
}

interface InstanceState {
  branches: Map<string, Rev[]>;
  access: { writable: boolean; manageable: boolean; privileged: boolean };
}

let server: http.Server;
let baseUrl: string;
/** key `owner/name` → 实例状态（支链新的在先） */
let instances: Map<string, InstanceState>;
let branchPosts: { key: string; body: Record<string, unknown> }[];
let branchDeletes: { key: string; branch: string }[];
let forcePosts: { key: string; branch: string; body: Record<string, unknown> }[];
/** issue 四条的请求记录（method、path、查询串、body） */
let issueRequests: { method: string; path: string; query: string; body: Record<string, unknown> }[];
/** issues 路由的 canned 应答（每个测试自行覆盖） */
let issuesList: Record<string, unknown>;
let issuesListStatus: number;
let issueNewStatus: number;
let issueNewReply: Record<string, unknown>;
let issueShowStatus: number;
let issueShowReply: Record<string, unknown>;
let issueCommentStatus: number;
let issueCommentReply: Record<string, unknown>;
let issuePatchStatus: number;
let issuePatchReply: Record<string, unknown>;
let issueCommentDeleteStatus: number;
let issueCommentDeleteReply: Record<string, unknown>;
let issueDeleteStatus: number;
let issueDeleteReply: Record<string, unknown>;

const rev = (seq: number, root: string, parent: string | null, message: string): Rev => ({
  seq, root_hash: root, parent_hash: parent, message,
});

function seedInstance(key: string, chain: { doc: unknown; message: string }[]): void {
  instances.set(key, { branches: new Map([['main', []]]), access: { writable: true, manageable: true, privileged: true } });
  let parent: string | null = null;
  let seq = 1;
  for (const entry of chain) {
    instances.get(key)!.branches.get('main')!.unshift(rev(seq, parseDocument(entry.doc).rootHash, parent, entry.message));
    parent = parseDocument(entry.doc).rootHash;
    seq += 1;
  }
}

/** 实例全部修订行（from_hash 校验与 force 重建的 historyFrom 用） */
function allRevisions(key: string): Map<string, Rev> {
  const byRoot = new Map<string, Rev>();
  for (const rows of instances.get(key)!.branches.values()) {
    for (const r of rows) if (!byRoot.has(r.root_hash)) byRoot.set(r.root_hash, r);
  }
  return byRoot;
}

/** 从某个根沿 parent 走到根（新的在先），照 rows 现有的 seq */
function historyFrom(key: string, headRoot: string | null): Rev[] {
  const byRoot = allRevisions(key);
  const walk: Rev[] = [];
  for (let cur = headRoot; cur !== null; ) {
    const r = byRoot.get(cur);
    if (r === undefined) break;
    walk.push({ ...r });
    cur = r.parent_hash;
  }
  return walk;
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

/** mock 的 force 端点（照真 hub 的整实例重建，push.test.ts / rewrite.test.ts 同款） */
function rebuild(key: string, targetBranch: string, body: Record<string, unknown>): { status: number; payload: Record<string, unknown> } {
  const state = instances.get(key)!;
  const commits = body.commits as { root_hash: string; parent_hash: string | null; message: string }[];
  if (!Array.isArray(commits) || commits.length === 0) {
    return { status: 400, payload: { code: 'E_SCHEMA', message: 'force push must carry a non-empty `commits` array' } };
  }
  const seen = new Set<string>();
  for (const c of commits) {
    if (seen.has(c.root_hash)) return { status: 400, payload: { code: 'E_SCHEMA', message: 'the same root twice' } };
    seen.add(c.root_hash);
  }
  const rootsInCommits = new Set(commits.map((c) => c.root_hash));
  if (commits.find((c) => c.parent_hash !== null && !rootsInCommits.has(c.parent_hash))) {
    return { status: 400, payload: { code: 'E_SCHEMA', message: 'the chain is broken (a parent is missing from `commits`)' } };
  }
  const sorted = [...commits].sort((a, b) => (a.parent_hash === null ? -1 : b.parent_hash === null ? 1 : 0));
  const placed = new Set<string | null>([null]);
  const ordered: { root_hash: string; parent_hash: string | null; message: string; seq: number }[] = [];
  while (ordered.length < sorted.length) {
    const next = sorted.find((c) => placed.has(c.parent_hash) && !placed.has(c.root_hash));
    if (!next) return { status: 400, payload: { code: 'E_SCHEMA', message: 'the chain is broken' } };
    ordered.push({ ...next, seq: ordered.length + 1 });
    placed.add(next.root_hash);
  }
  const newRoots = new Set(ordered.map((c) => c.root_hash));
  const head = ordered[ordered.length - 1]!.root_hash;
  const pointers = { ...((body.branches ?? {}) as Record<string, string | null>) };
  const dangling = Object.entries(pointers).find(([, r]) => r !== null && !newRoots.has(r));
  if (dangling) return { status: 400, payload: { code: 'E_SCHEMA', message: `branch "${dangling[0]}" dangles` } };
  if (!(targetBranch in pointers)) pointers[targetBranch] = head;
  // 重建后的支链沿**新提交行**的 parent 走（改写换过 parent，旧行不算数）
  const seqByRoot = new Map(ordered.map((c) => [c.root_hash, c.seq]));
  const byRoot = new Map(ordered.map((c) => [c.root_hash, c]));
  const walkFrom = (headRoot: string | null): Rev[] => {
    const walk: Rev[] = [];
    for (let cur = headRoot; cur !== null; ) {
      const c = byRoot.get(cur);
      if (c === undefined) break;
      walk.push(rev(seqByRoot.get(c.root_hash)!, c.root_hash, c.parent_hash, c.message));
      cur = c.parent_hash;
    }
    return walk;
  };
  const next = new Map<string, Rev[]>();
  for (const [b, headRoot] of Object.entries(pointers)) {
    next.set(b, walkFrom(headRoot));
  }
  if (!next.has('main')) {
    // 缺席的默认支挪到新链头（照真 hub）
    const last = ordered[ordered.length - 1]!;
    next.set('main', [rev(seqByRoot.get(last.root_hash)!, last.root_hash, last.parent_hash, last.message)]);
  }
  const oldRoots = new Set<string>();
  for (const rows of state.branches.values()) for (const r of rows) oldRoots.add(r.root_hash);
  state.branches = next;
  const dropped = [...oldRoots].filter((r) => !newRoots.has(r)).length;
  return { status: 200, payload: { ok: true, instance_id: 'inst-ops', head, dropped, commits: ordered.length } };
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

    if (p === '/api/auth/me') {
      respond(res, 200, { username: OWNER });
      return;
    }

    /* ── issues 七条（4.3：list／new／show／comment／PATCH 状态／删回复／DELETE 讨论本体） ── */
    const issuesMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/issues(?:\/(\d+)(\/comments(?:\/([^/]+))?)?)?$/.exec(p);
    if (issuesMatch) {
      issueRequests.push({ method: req.method ?? '', path: p, query: url.search, body: {} });
      // 组：3 编号、4 '/comments…'、5 回复 id
      const num = issuesMatch[3] !== undefined ? Number(issuesMatch[3]) : null;
      const commentsSeg = issuesMatch[4];
      const commentId = issuesMatch[5];
      if (req.method === 'GET' && num === null) {
        respond(res, issuesListStatus, issuesList);
        return;
      }
      if (req.method === 'POST' && num === null) {
        (issueRequests[issueRequests.length - 1]!).body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        respond(res, issueNewStatus, issueNewReply);
        return;
      }
      if (req.method === 'GET' && num !== null && commentsSeg === undefined) {
        respond(res, issueShowStatus, issueShowReply);
        return;
      }
      if (req.method === 'PATCH' && num !== null && commentsSeg === undefined) {
        (issueRequests[issueRequests.length - 1]!).body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        respond(res, issuePatchStatus, issuePatchReply);
        return;
      }
      if (req.method === 'DELETE' && num !== null && commentsSeg === undefined) {
        respond(res, issueDeleteStatus, issueDeleteReply);
        return;
      }
      if (req.method === 'POST' && num !== null && commentsSeg === '/comments') {
        (issueRequests[issueRequests.length - 1]!).body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        respond(res, issueCommentStatus, issueCommentReply);
        return;
      }
      if (req.method === 'DELETE' && num !== null && commentsSeg !== undefined && commentId !== undefined) {
        respond(res, issueCommentDeleteStatus, issueCommentDeleteReply);
        return;
      }
    }

    /* ── 实例视图与分支操作 ── */
    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)(\/branches(\/([^/]+)(\/revisions)?)?)?$/.exec(p);
    if (instMatch) {
      // 组：1 owner、2 name、3 '/branches…'、5 支名、6 '/revisions'
      const [, owner, name, branchSeg, , branchLeaf, revSeg] = instMatch;
      const isRevisions = revSeg === '/revisions';
      const leaf = branchLeaf !== undefined ? `/${branchLeaf}${revSeg ?? ''}` : '';
      const key = `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;
      const state = instances.get(key);
      if (!branchSeg) {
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
        respond(res, 200, {
          name: decodeURIComponent(name),
          description: 'served by the instance-ops mock hub',
          visibility: 'PRIVATE',
          owner: { account: decodeURIComponent(owner) },
          branches: [...state.branches.entries()].map(([b, rows]) => ({ name: b, head_hash: rows[0]?.root_hash ?? null, is_default: b === 'main' })),
          branch: wanted,
          branch_head_hash: chain[0]?.root_hash ?? null,
          revisions: chain,
          fork: null,
          issues_enabled: true,
          writable: state.access.writable,
          manageable: state.access.manageable,
          privileged: state.access.privileged,
        });
        return;
      }
      if (branchSeg === '/branches' && leaf === '' && req.method === 'POST') {
        if (!state) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        branchPosts.push({ key, body });
        const name = typeof body.name === 'string' ? body.name : '';
        if (state.branches.has(name)) {
          respond(res, 409, { code: 'E_DUPLICATE', message: `Branch "${name}" already exists` });
          return;
        }
        let headRoot: string | null = state.branches.get('main')![0]?.root_hash ?? null; // 缺省＝默认支头
        if (body.from_hash !== undefined) {
          const known = allRevisions(key).get(body.from_hash as string);
          if (known === undefined) {
            respond(res, 404, { code: 'E_NOT_FOUND', message: 'from_hash is not a registered revision of this instance' });
            return;
          }
          headRoot = known.root_hash;
        }
        state.branches.set(name, historyFrom(key, headRoot));
        respond(res, 201, { ok: true, instance_id: 'inst-ops', name, head_hash: headRoot });
        return;
      }
      if (branchSeg !== undefined && branchSeg.startsWith('/branches') && leaf !== '' && !isRevisions && req.method === 'DELETE') {
        if (!state) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const target = decodeURIComponent(branchLeaf);
        branchDeletes.push({ key, branch: target });
        const rows = state.branches.get(target);
        if (rows === undefined) {
          respond(res, 404, { code: 'E_BRANCH_NOT_FOUND', message: `Branch "${target}" not found` });
          return;
        }
        if (target === 'main') {
          respond(res, 422, { code: 'E_DEFAULT_BRANCH', message: 'The default branch cannot be deleted' });
          return;
        }
        state.branches.delete(target);
        respond(res, 200, { ok: true, instance_id: 'inst-ops', name: target, head_hash: rows[0]?.root_hash ?? null });
        return;
      }
      if (branchSeg !== undefined && branchSeg.startsWith('/branches') && isRevisions && req.method === 'POST' && url.searchParams.get('force') === '1') {
        if (!state) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        forcePosts.push({ key, branch: decodeURIComponent(branchLeaf), body });
        const out = rebuild(key, decodeURIComponent(branchLeaf), body);
        respond(res, out.status, out.payload);
        return;
      }
    }

    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** mock hub + 已登录凭据的配置家 */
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
      scope: 'practice:read practice:write practice:delete profile:write',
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
  branchPosts = [];
  branchDeletes = [];
  forcePosts = [];
  issueRequests = [];
  issuesList = { results: [{ number: 2, title: 'Water temperature', state: 'OPEN', comments: 1 }] };
  issuesListStatus = 200;
  issueNewStatus = 201;
  issueNewReply = { number: 3, title: 'Fresh discussion', state: 'OPEN', comments: 0 };
  issueShowStatus = 200;
  issueShowReply = { number: 2, title: 'Water temperature', state: 'OPEN', timeline: [{ kind: 'comment', body: '80°C works' }] };
  issueCommentStatus = 201;
  issueCommentReply = { number: 2, comments: 2 };
  issuePatchStatus = 200;
  issuePatchReply = { status: 'CLOSED' };
  issueCommentDeleteStatus = 200;
  issueCommentDeleteReply = { deleted: true };
  issueDeleteStatus = 200;
  issueDeleteReply = { deleted: true, number: 3 };
}

/** 主实例：main [v1, v2, v3] */
function seedTea(): void {
  seedInstance(`${OWNER}/tea`, [
    { doc: DOC1, message: 'first' },
    { doc: DOC2, message: 'second' },
    { doc: DOC3, message: 'third' },
  ]);
}

describe('history：四种操作', () => {
  it('reword：root/parent 不动、只换说明；编号不变就没有 stderr 提示', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const out = await pop(home, ['history', 'reword', `${OWNER}/tea`, '2', '-m', 'fixed message']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branch: 'main',
      action: 'reword',
      dry_run: false,
      dropped: 0,
      commits: [
        { seq: 3, root_hash: r3, message: 'third' },
        { seq: 2, root_hash: r2, message: 'fixed message' },
        { seq: 1, root_hash: r1, message: 'first' },
      ],
    });
    expect(out.stderr).not.toContain('re-assigned');
    expect(forcePosts).toHaveLength(1);
    expect(forcePosts[0]!.body.commits).toEqual([
      { root_hash: r3, parent_hash: r2, message: 'third' },
      { root_hash: r2, parent_hash: r1, message: 'fixed message' },
      { root_hash: r1, parent_hash: null, message: 'first' },
    ]);
    expect(forcePosts[0]!.body.documents).toEqual([]); // 改写只动提交行
    expect(forcePosts[0]!.body.branches).toEqual({ main: r3 });
  });

  it('squash：并进后继（根取后继、父取它的父、说明取它的）；编号重排有 stderr 提示', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const out = await pop(home, ['history', 'squash', `${OWNER}/tea`, '2']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branch: 'main',
      action: 'squash',
      dry_run: false,
      dropped: 1,
      commits: [
        { seq: 2, root_hash: r3, message: 'second' }, // 后继留根、接 v2 的父、用 v2 的说明
        { seq: 1, root_hash: r1, message: 'first' },
      ],
    });
    expect(out.stderr).toContain('version numbers were re-assigned — re-read them with practi log tester/tea');
    expect(forcePosts[0]!.body.commits).toEqual([
      { root_hash: r3, parent_hash: r1, message: 'second' },
      { root_hash: r1, parent_hash: null, message: 'first' },
    ]);
  });

  it('squash -m 换合并后的说明；drop 有后继时把它的 parent 接过来', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const squash = await pop(home, ['history', 'squash', `${OWNER}/tea`, '2', '-m', 'combined']);
    expect(squash.code).toBe(0);
    expect(json(squash.stdout).commits[0]).toEqual({ seq: 2, root_hash: r3, message: 'combined' });

    resetHub();
    seedTea();
    const drop = await pop(home, ['history', 'drop', `${OWNER}/tea`, '2']);
    expect(drop.code, `stdout=${drop.stdout} stderr=${drop.stderr}`).toBe(0);
    expect(json(drop.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branch: 'main',
      action: 'drop',
      dry_run: false,
      dropped: 1,
      commits: [
        { seq: 2, root_hash: r3, message: 'third' }, // v3 的 parent 接到 v1
        { seq: 1, root_hash: r1, message: 'first' },
      ],
    });
    expect(drop.stderr).toContain('version numbers were re-assigned');
  });

  it('reset：支头移到 v<N>，之后的版本不可达（dropped 记数）；编号没变就没有提示', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const out = await pop(home, ['history', 'reset', `${OWNER}/tea`, '2']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branch: 'main',
      action: 'reset',
      dry_run: false,
      dropped: 1,
      commits: [
        { seq: 2, root_hash: r2, message: 'second' },
        { seq: 1, root_hash: r1, message: 'first' },
      ],
    });
    expect(out.stderr).not.toContain('re-assigned'); // 留存版本的编号没变
    expect(forcePosts[0]!.body.branches).toEqual({ main: r2 });
    expect(instances.get(`${OWNER}/tea`)!.branches.get('main')!.map((r) => r.root_hash)).toEqual([r2, r1]);
  });

  it('别的支够得着的版本留下：dev 从 v2 分出，drop v2 之后 dev 原样、dropped 0', async () => {
    resetHub();
    seedTea();
    // dev 支从 main 的 v2 分出（照 mock 建支路由的语义）
    const main = instances.get(`${OWNER}/tea`)!.branches.get('main')!;
    instances.get(`${OWNER}/tea`)!.branches.set('dev', main.slice(1).map((r) => ({ ...r })));
    const home = await hubHome();
    const out = await pop(home, ['history', 'drop', `${OWNER}/tea`, '2']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toMatchObject({ action: 'drop', dropped: 0 });
    // v2 以 dev 的历史留在 commits（新链在前，其余支的历史接后）
    expect(forcePosts[0]!.body.commits).toEqual([
      { root_hash: r3, parent_hash: r1, message: 'third' },
      { root_hash: r1, parent_hash: null, message: 'first' },
      { root_hash: r2, parent_hash: r1, message: 'second' },
    ]);
    expect(forcePosts[0]!.body.branches).toEqual({ main: r3, dev: r2 });
    const state = instances.get(`${OWNER}/tea`)!.branches;
    expect(state.get('main')!.map((r) => r.root_hash)).toEqual([r3, r1]);
    expect(state.get('dev')!.map((r) => r.root_hash)).toEqual([r2, r1]);
  });
});

describe('history：用法错与反例', () => {
  it('10.3 的用法错（64、零写请求）：哈希不是 <ref>、squash 在支头、单链 drop、reset 已是支头', async () => {
    resetHub();
    seedTea();
    seedInstance(`${OWNER}/solo`, [{ doc: DOC1, message: 'only' }]);
    const home = await hubHome();

    const hash = await pop(home, ['history', 'drop', r1, '2']);
    expect(hash.code).toBe(64);
    expect(json(hash.stdout).error.code).toBe('E_USAGE');
    expect(json(hash.stdout).error.message).toMatch(/takes a practice address/);
    expect(forcePosts).toHaveLength(0);

    const squashHead = await pop(home, ['history', 'squash', `${OWNER}/tea`, '3']);
    expect(squashHead.code).toBe(64);
    expect(json(squashHead.stdout).error.message).toBe(`v3 is the head of main — nothing comes after it to squash into (use drop)`);

    const dropSolo = await pop(home, ['history', 'drop', `${OWNER}/solo`, '1']);
    expect(dropSolo.code).toBe(64);
    expect(json(dropSolo.stdout).error.message).toBe('a branch needs at least one version');

    const resetHead = await pop(home, ['history', 'reset', `${OWNER}/tea`, '3']);
    expect(resetHead.code).toBe(64);
    expect(json(resetHead.stdout).error.message).toBe('v3 is already the head of main');

    expect(forcePosts).toHaveLength(0);
    expect(branchPosts).toHaveLength(0);
  });

  it('其余用法错：reword 缺 -m、seq 不是正整数、动作不认、位置参数个数——全部 64 零请求', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const noMsg = await pop(home, ['history', 'reword', `${OWNER}/tea`, '2']);
    expect(noMsg.code).toBe(64);
    expect(json(noMsg.stdout).error.message).toMatch(/reword takes the new message/);

    const zero = await pop(home, ['history', 'drop', `${OWNER}/tea`, '0']);
    expect(zero.code).toBe(64);

    const notNum = await pop(home, ['history', 'drop', `${OWNER}/tea`, 'two']);
    expect(notNum.code).toBe(64);

    const badAction = await pop(home, ['history', 'rebase', `${OWNER}/tea`, '2']);
    expect(badAction.code).toBe(64);
    expect(json(badAction.stdout).error.message).toMatch(/reword, squash, drop or reset/);

    const short = await pop(home, ['history', 'drop', `${OWNER}/tea`]);
    expect(short.code).toBe(64);

    // drop／reset 不收说明（给了不被静默忽略）
    const dropMsg = await pop(home, ['history', 'drop', `${OWNER}/tea`, '2', '-m', 'x']);
    expect(dropMsg.code).toBe(64);
    expect(json(dropMsg.stdout).error.message).toBe('drop takes no -m — only reword and squash take a message');
    const resetMsg = await pop(home, ['history', 'reset', `${OWNER}/tea`, '2', '-m', 'x']);
    expect(resetMsg.code).toBe(64);
    expect(json(resetMsg.stdout).error.message).toBe('reset takes no -m — only reword and squash take a message');
    expect(forcePosts).toHaveLength(0);
  });

  it('v<N> 不在链上 → E_NOT_FOUND（exit 1，hint 指 practi log）；--dry-run 零写请求', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const missing = await pop(home, ['history', 'drop', `${OWNER}/tea`, '9']);
    expect(missing.code).toBe(1);
    const err = json(missing.stdout).error;
    expect(err.code).toBe('E_NOT_FOUND');
    expect(err.message).toBe(`v9 is not in the history of ${OWNER}/tea@main`);
    expect(err.hint).toBe(`practi log ${OWNER}/tea@main`);
    expect(forcePosts).toHaveLength(0);

    const dry = await pop(home, ['history', 'drop', `${OWNER}/tea`, '2', '--dry-run']);
    expect(dry.code, `stdout=${dry.stdout} stderr=${dry.stderr}`).toBe(0);
    expect(json(dry.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branch: 'main',
      action: 'drop',
      dry_run: true,
      dropped: 1, // 本地算的
      commits: [
        { seq: 2, root_hash: r3, message: 'third' },
        { seq: 1, root_hash: r1, message: 'first' },
      ],
    });
    expect(forcePosts).toHaveLength(0); // dry-run 零写请求
    expect(instances.get(`${OWNER}/tea`)!.branches.get('main')!).toHaveLength(3); // hub 原样
  });

  it('editor 协作者（manageable === false）→ 本地 E_FORBIDDEN 退出 3，零写请求', async () => {
    resetHub();
    seedTea();
    instances.get(`${OWNER}/tea`)!.access = { writable: true, manageable: false, privileged: true };
    const home = await hubHome();
    const out = await pop(home, ['history', 'reword', `${OWNER}/tea`, '1', '-m', 'nope']);
    expect(out.code).toBe(3);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_FORBIDDEN');
    expect(err.message).toMatch(/rewriting history needs the owner or an organization admin — collaborators cannot/);
    expect(err.hint).toMatch(/practi fork tester\/tea/);
    expect(forcePosts).toHaveLength(0);
  });
});

describe('branch', () => {
  it('清单：默认支排第一，seq＝支头编号、revisions＝版本数；空支 seq null', async () => {
    resetHub();
    seedTea();
    const main = instances.get(`${OWNER}/tea`)!.branches.get('main')!;
    instances.get(`${OWNER}/tea`)!.branches.set('dev', main.slice(1).map((r) => ({ ...r }))); // [v2, v1]
    instances.get(`${OWNER}/tea`)!.branches.set('fresh', []);
    const home = await hubHome();
    const out = await pop(home, ['branch', `${OWNER}/tea`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      practice: `${OWNER}/tea`,
      branches: [
        { name: 'main', head_hash: r3, is_default: true, seq: 3, revisions: 3 },
        { name: 'dev', head_hash: r2, is_default: false, seq: 2, revisions: 2 },
        { name: 'fresh', head_hash: null, is_default: false, seq: null, revisions: 0 },
      ],
    });
  });

  it('建支：不带 --from 不带 from_hash（落默认支头）；带 --from v1 落那个版本', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const plain = await pop(home, ['branch', `${OWNER}/tea`, 'dev']);
    expect(plain.code, `stdout=${plain.stdout} stderr=${plain.stderr}`).toBe(0);
    expect(branchPosts[0]!.body).toEqual({ name: 'dev' }); // from_hash 键不出现
    expect(json(plain.stdout)).toEqual({ practice: `${OWNER}/tea`, branch: 'dev', head_hash: r3, created: true });

    const fromV = await pop(home, ['branch', `${OWNER}/tea`, 'backport', '--from', 'v1']);
    expect(fromV.code, `stdout=${fromV.stdout} stderr=${fromV.stderr}`).toBe(0);
    expect(branchPosts[1]!.body).toEqual({ name: 'backport', from_hash: r1 }); // vN 在各支历史里找到的根
    expect(json(fromV.stdout)).toMatchObject({ branch: 'backport', head_hash: r1, created: true });
    expect(instances.get(`${OWNER}/tea`)!.branches.get('backport')!.map((r) => r.root_hash)).toEqual([r1]);
  });

  it('ref 带 @branch＝从那一条的支头分出（--from 优先；指默认支与缺省同义；空支／查无不放行）', async () => {
    resetHub();
    seedTea();
    const main = instances.get(`${OWNER}/tea`)!.branches.get('main')!;
    instances.get(`${OWNER}/tea`)!.branches.set('dev', main.slice(1).map((r) => ({ ...r }))); // [v2, v1]
    instances.get(`${OWNER}/tea`)!.branches.set('fresh', []);
    const home = await hubHome();

    const offDev = await pop(home, ['branch', `${OWNER}/tea@dev`, 'exp']);
    expect(offDev.code, `stdout=${offDev.stdout} stderr=${offDev.stderr}`).toBe(0);
    expect(branchPosts[0]!.body).toEqual({ name: 'exp', from_hash: r2 });
    expect(json(offDev.stdout)).toEqual({ practice: `${OWNER}/tea`, branch: 'exp', head_hash: r2, created: true });

    const offMain = await pop(home, ['branch', `${OWNER}/tea@main`, 'exp2']);
    expect(offMain.code).toBe(0);
    expect(branchPosts[1]!.body).toEqual({ name: 'exp2' }); // 指的就是默认支：from_hash 不出现

    const fromWins = await pop(home, ['branch', `${OWNER}/tea@dev`, 'exp3', '--from', 'v1']);
    expect(fromWins.code).toBe(0);
    expect(branchPosts[2]!.body).toEqual({ name: 'exp3', from_hash: r1 });

    const empty = await pop(home, ['branch', `${OWNER}/tea@fresh`, 'exp4']);
    expect(empty.code).toBe(1);
    const emptyErr = json(empty.stdout).error;
    expect(emptyErr.code).toBe('E_NOT_FOUND');
    expect(emptyErr.message).toBe(`branch "fresh" of ${OWNER}/tea has no versions yet — a new branch starts from an existing version`);
    expect(emptyErr.hint).toMatch(/--from/);

    const unknown = await pop(home, ['branch', `${OWNER}/tea@nope`, 'exp5']);
    expect(unknown.code).toBe(1);
    expect(json(unknown.stdout).error.code).toBe('E_BRANCH_NOT_FOUND');
    expect(branchPosts).toHaveLength(3); // 后两次都没发建支请求
  });

  it('--from v99 找不到 → E_NOT_FOUND（exit 1，零建支请求）；重名 → 409 E_DUPLICATE 的 hint 指清单', async () => {
    resetHub();
    seedTea();
    instances.get(`${OWNER}/tea`)!.branches.set('dev', []);
    const home = await hubHome();

    const missing = await pop(home, ['branch', `${OWNER}/tea`, 'dev3', '--from', 'v99']);
    expect(missing.code).toBe(1);
    const err = json(missing.stdout).error;
    expect(err.code).toBe('E_NOT_FOUND');
    expect(err.message).toBe(`v99 is not in the history of ${OWNER}/tea (any branch)`);
    expect(branchPosts).toHaveLength(0);

    const dup = await pop(home, ['branch', `${OWNER}/tea`, 'dev']);
    expect(dup.code).toBe(1);
    expect(json(dup.stdout).error.code).toBe('E_DUPLICATE');
    expect(json(dup.stdout).error.hint).toBe(`list them with practi branch ${OWNER}/tea`);
    expect(branchPosts).toHaveLength(1); // 只有 missing 之后这一次真的发出
  });

  it('删支：deleted true、支真的没了；默认支 → 422 E_DEFAULT_BRANCH 的 hint 指 practi history reset', async () => {
    resetHub();
    seedTea();
    const main = instances.get(`${OWNER}/tea`)!.branches.get('main')!;
    instances.get(`${OWNER}/tea`)!.branches.set('dev', main.slice(1).map((r) => ({ ...r })));
    const home = await hubHome();

    const del = await pop(home, ['branch', '-d', `${OWNER}/tea`, 'dev']);
    expect(del.code, `stdout=${del.stdout} stderr=${del.stderr}`).toBe(0);
    expect(json(del.stdout)).toEqual({ practice: `${OWNER}/tea`, branch: 'dev', deleted: true });
    expect(branchDeletes).toEqual([{ key: `${OWNER}/tea`, branch: 'dev' }]);
    expect(instances.get(`${OWNER}/tea`)!.branches.has('dev')).toBe(false);

    const def = await pop(home, ['branch', '-d', `${OWNER}/tea`, 'main']);
    expect(def.code).toBe(1);
    const err = json(def.stdout).error;
    expect(err.code).toBe('E_DEFAULT_BRANCH');
    expect(err.hint).toBe('the default branch stays — move the practice to another head with practi history reset');
    expect(instances.get(`${OWNER}/tea`)!.branches.has('main')).toBe(true);
  });

  it('非主人（writable === false）建支 → 本地 E_FORBIDDEN 退出 3，零写请求', async () => {
    resetHub();
    seedTea();
    instances.get(`${OWNER}/tea`)!.access = { writable: false, manageable: false, privileged: true };
    const home = await hubHome();
    const out = await pop(home, ['branch', `${OWNER}/tea`, 'dev']);
    expect(out.code).toBe(3);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_FORBIDDEN');
    expect(err.message).toMatch(/creating or deleting branches needs write access — tester\/tea is not yours to write/);
    expect(err.hint).toMatch(/practi fork tester\/tea/);
    expect(branchPosts).toHaveLength(0);
    expect(branchDeletes).toHaveLength(0);
  });
});

describe('issue：讨论区七条', () => {
  it('list：应答体原样输出；--state closed 进查询串', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const open = await pop(home, ['issue', 'list', `${OWNER}/tea`]);
    expect(open.code, `stdout=${open.stdout} stderr=${open.stderr}`).toBe(0);
    expect(json(open.stdout)).toEqual(issuesList); // hub 应答原样
    expect(issueRequests[0]).toMatchObject({ method: 'GET', query: '' });

    const closed = await pop(home, ['issue', 'list', `${OWNER}/tea`, '--state', 'closed']);
    expect(closed.code).toBe(0);
    expect(issueRequests[1]!.query).toContain('state=closed');

    const bad = await pop(home, ['issue', 'list', `${OWNER}/tea`, '--state', 'moot']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.message).toMatch(/--state expects open or closed/);
  });

  it('new：POST { title, body }、应答原样；缺 --title／空标题 → 64 不发请求', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const ok = await pop(home, ['issue', 'new', `${OWNER}/tea`, '--title', 'Steep time', '--body', 'How long for gyokuro?']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(json(ok.stdout)).toEqual(issueNewReply);
    expect(issueRequests[0]).toMatchObject({ method: 'POST', body: { title: 'Steep time', body: 'How long for gyokuro?' } });

    const noTitle = await pop(home, ['issue', 'new', `${OWNER}/tea`]);
    expect(noTitle.code).toBe(64);
    expect(json(noTitle.stdout).error.message).toMatch(/needs a title/);
    const blank = await pop(home, ['issue', 'new', `${OWNER}/tea`, '--title', '   ']);
    expect(blank.code).toBe(64);
    expect(issueRequests).toHaveLength(1); // 两次用法错都没发请求
  });

  it('show：按编号取详情、应答原样；编号不是正整数 → 64', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const ok = await pop(home, ['issue', 'show', `${OWNER}/tea`, '2']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(json(ok.stdout)).toEqual(issueShowReply);
    expect(issueRequests[0]).toMatchObject({ method: 'GET', path: `/api/v1/instances/${OWNER}/tea/issues/2` });

    const bad = await pop(home, ['issue', 'show', `${OWNER}/tea`, 'two']);
    expect(bad.code).toBe(64);
    expect(issueRequests).toHaveLength(1);
  });

  it('comment：POST { body }、应答原样；缺 -m → 64 不发请求；hub 404 走统一错误出口（exit 1）', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const ok = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2', '-m', 'I use 80 degrees.']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(json(ok.stdout)).toEqual(issueCommentReply);
    expect(issueRequests[0]).toMatchObject({ method: 'POST', body: { body: 'I use 80 degrees.' } });

    const noMsg = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2']);
    expect(noMsg.code).toBe(64);
    expect(json(noMsg.stdout).error.message).toMatch(/needs a body/);

    issueShowStatus = 404;
    issueShowReply = { code: 'E_NOT_FOUND', message: 'Issue not found' };
    const missing = await pop(home, ['issue', 'show', `${OWNER}/tea`, '99']);
    expect(missing.code).toBe(1);
    const err = json(missing.stdout).error;
    expect(err.code).toBe('E_NOT_FOUND');
    expect(err.message).toContain('hub returned HTTP 404');
    expect(err.message).toContain('Issue not found');
    expect(issueRequests).toHaveLength(2);
  });

  it('裸 <name>＝我自己的实例（owner 由登录账号补全）', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();
    const out = await pop(home, ['issue', 'list', 'tea']);
    expect(out.code).toBe(0);
    expect(issueRequests[0]!.path).toBe(`/api/v1/instances/${OWNER}/tea/issues`);
  });

  it('close／reopen：PATCH { status }、应答原样；编号不是正整数 → 64；hub 403 → 退出 3', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const closed = await pop(home, ['issue', 'close', `${OWNER}/tea`, '2']);
    expect(closed.code, `stdout=${closed.stdout} stderr=${closed.stderr}`).toBe(0);
    expect(json(closed.stdout)).toEqual({ status: 'CLOSED' });
    expect(issueRequests[0]).toMatchObject({ method: 'PATCH', path: `/api/v1/instances/${OWNER}/tea/issues/2`, body: { status: 'CLOSED' } });

    issuePatchReply = { status: 'OPEN' };
    const reopened = await pop(home, ['issue', 'reopen', 'tea', '2']);
    expect(reopened.code).toBe(0);
    expect(json(reopened.stdout)).toEqual({ status: 'OPEN' });
    expect(issueRequests[1]!.body).toEqual({ status: 'OPEN' });

    const bad = await pop(home, ['issue', 'close', 'tea', 'two']);
    expect(bad.code).toBe(64);
    expect(issueRequests).toHaveLength(2);

    issuePatchStatus = 403;
    issuePatchReply = { code: 'E_FORBIDDEN', message: 'Only the instance owner or issue author can change status' };
    const forbidden = await pop(home, ['issue', 'close', 'tea', '2']);
    expect(forbidden.code).toBe(3);
    expect(json(forbidden.stdout).error.code).toBe('E_FORBIDDEN');
  });

  it('comment --delete <id>：DELETE …/comments/<id>、应答原样；与 -m 互斥、都不给、空 id → 64 不发请求', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const del = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2', '--delete', 'cmt_1']);
    expect(del.code, `stdout=${del.stdout} stderr=${del.stderr}`).toBe(0);
    expect(json(del.stdout)).toEqual({ deleted: true });
    expect(issueRequests[0]).toMatchObject({ method: 'DELETE', path: `/api/v1/instances/${OWNER}/tea/issues/2/comments/cmt_1`, body: {} });

    const both = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2', '-m', 'x', '--delete', 'cmt_1']);
    expect(both.code).toBe(64);
    expect(json(both.stdout).error.message).toMatch(/not both/);
    expect(json(both.stdout).error.usage).toContain('--delete <comment-id>'); // 用法行带两个形态

    const neither = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2']);
    expect(neither.code).toBe(64);
    expect(json(neither.stdout).error.message).toMatch(/needs a body/);

    const blank = await pop(home, ['issue', 'comment', `${OWNER}/tea`, '2', '--delete', '  ']);
    expect(blank.code).toBe(64);
    expect(json(blank.stdout).error.message).toMatch(/--delete takes the comment id/);
    expect(issueRequests).toHaveLength(1); // 三次用法错都没发请求

    issueCommentDeleteStatus = 404;
    issueCommentDeleteReply = { code: 'E_NOT_FOUND', message: 'Comment not found' };
    const missing = await pop(home, ['issue', 'comment', 'tea', '2', '--delete', 'cmt_nope']);
    expect(missing.code).toBe(1);
    expect(json(missing.stdout).error.code).toBe('E_NOT_FOUND');
  });

  it('delete：--yes 缺失 → 64 零请求；带 --yes DELETE、应答原样；hub 403／404 与 close／show 同出口；编号不是正整数 → 64', async () => {
    resetHub();
    seedTea();
    const home = await hubHome();

    const noYes = await pop(home, ['issue', 'delete', `${OWNER}/tea`, '3']);
    expect(noYes.code).toBe(64);
    const usageErr = json(noYes.stdout).error;
    expect(usageErr.code).toBe('E_USAGE');
    expect(usageErr.message).toMatch(/permanently deletes/);
    expect(usageErr.message).toMatch(/replies/);
    expect(usageErr.message).toMatch(/re-run with --yes/);
    expect(usageErr.usage).toBe('practi issue delete <ref> <number> --yes');
    expect(issueRequests).toHaveLength(0); // 用法错不发请求

    const ok = await pop(home, ['issue', 'delete', `${OWNER}/tea`, '3', '--yes']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(json(ok.stdout)).toEqual({ deleted: true, number: 3 }); // hub 应答原样
    expect(issueRequests[0]).toMatchObject({ method: 'DELETE', path: `/api/v1/instances/${OWNER}/tea/issues/3` });

    // hub 403（作者是普通人，只有主人能删）→ 与 issue close 被 403 时同一错误对象（同一 hubFailure 出口）
    issuePatchStatus = 403;
    issuePatchReply = { code: 'E_FORBIDDEN', message: 'only the practice owner can delete a discussion' };
    const closeForbidden = await pop(home, ['issue', 'close', `${OWNER}/tea`, '3']);
    expect(closeForbidden.code).toBe(3);
    issueDeleteStatus = 403;
    issueDeleteReply = { code: 'E_FORBIDDEN', message: 'only the practice owner can delete a discussion' };
    const deleteForbidden = await pop(home, ['issue', 'delete', `${OWNER}/tea`, '3', '--yes']);
    expect(deleteForbidden.code).toBe(3);
    expect(json(deleteForbidden.stdout).error.code).toBe('E_FORBIDDEN');
    expect(json(deleteForbidden.stdout).error).toEqual(json(closeForbidden.stdout).error);

    // hub 404（编号不存在或已删）→ 与 issue show 查不到时一致（exit 1、message 带 hub 原话）
    issueShowStatus = 404;
    issueShowReply = { code: 'E_NOT_FOUND', message: 'Issue not found' };
    const showMissing = await pop(home, ['issue', 'show', `${OWNER}/tea`, '99']);
    expect(showMissing.code).toBe(1);
    issueDeleteStatus = 404;
    issueDeleteReply = { code: 'E_NOT_FOUND', message: 'Issue not found' };
    const deleteMissing = await pop(home, ['issue', 'delete', `${OWNER}/tea`, '99', '--yes']);
    expect(deleteMissing.code).toBe(1);
    expect(json(deleteMissing.stdout).error.code).toBe('E_NOT_FOUND');
    expect(json(deleteMissing.stdout).error).toEqual(json(showMissing.stdout).error);
    expect(json(deleteMissing.stdout).error.message).toContain('hub returned HTTP 404');
    expect(json(deleteMissing.stdout).error.message).toContain('Issue not found');

    const bad = await pop(home, ['issue', 'delete', `${OWNER}/tea`, 'two']);
    expect(bad.code).toBe(64);
    expect(issueRequests).toHaveLength(5); // ok + close 403 + delete 403 + show 404 + delete 404；末尾用法错零请求
  });
});
