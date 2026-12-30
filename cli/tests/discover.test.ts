import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi 的 hub 发现面（2026-11-25 立；practi 1.0 第 2 步起 `ls <owner>`／`search` 是唯一语法，
 * --remote 旗标与 clone 随本地实例模式退役）：`ls me`（我的实例）、`ls <owner>`（某账号的
 * 公开实践）、`search`（公开浏览/检索 + 我的）、`search --node`（节点检索）。
 * 本地 mock hub 打桩四个端点（GET /api/v1/instances、GET /api/v1/users/:username、
 * GET /api/v1/search/instances、GET /api/auth/me）与实例视图，凭据直写配置家——
 * 与其他 hub 桥集成测试同构。stdout 只有一个 JSON 值，给人看的提示走 stderr。
 */

const ME = 'tester';

type Row = Record<string, unknown>;

let server: http.Server;
let baseUrl: string;
let myRows: Row[];
let publicRows: Row[];
/** false = 旧版 hub：发现端点还不存在（404） */
let searchSupported: boolean;
/** 发现端点收到的查询串（按调用顺序） */
let searchQueries: string[];
/** 发现端点的每次调用是否带了 Authorization（公开浏览/检索必须匿名） */
let searchAuthed: boolean[];
/** GET /api/v1/users/:username：某账号的公开实践行与账号存在开关 */
let accountRows: Row[];
let accountKnown: boolean;
/** users 端点收到的路径与每次调用是否带了 Authorization（公开面必须匿名） */
let usersRequested: string[];
let usersAuthed: boolean[];
/** 节点检索（GET /api/v1/pop/search?scope=nodes）的行与开关：false = 旧版 hub（400 E_SCHEMA——
 *  不认识 scope=nodes，按 hub 的 schema 校验口径回） */
let nodeRows: Row[];
let nodeSupported: boolean;
/** 节点端点收到的查询串（按调用顺序） */
let nodeQueries: string[];
/** 节点端点的每次调用是否带了 Authorization（公开面必须匿名） */
let nodeAuthed: boolean[];
/** node() 行工厂的序号：node_hash 用它生成一个可分辨的 64 位 hex */
let nodeSeq: number;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function mine(name: string, visibility: string, extra: Row = {}): Row {
  return {
    id: `id-${name}`,
    name,
    owner_account: ME,
    description: null,
    visibility,
    head_hash: null,
    head_name: null,
    head_content: null,
    head_status: null,
    revision_count: 1,
    updated_at: '2026-11-20T03:00:00.000Z',
    // hub 的 owner 视角（GET /api/v1/instances）恒给 fork 三键
    is_fork: false,
    forked_from: null,
    mirror_on: false,
    ...extra,
  };
}

function pub(owner: string, name: string, title: string, extra: Row = {}): Row {
  return {
    owner,
    name,
    description: null,
    head_name: title,
    head_content: null,
    updated_at: '2026-11-21T03:00:00.000Z',
    revision_count: 2,
    ...extra,
  };
}

/** hub 节点检索的一行（NodeRow）：node_hash 按序号生成 64 位 hex（序号 <16 时是单个 hex 字符
 *  重复 64 次），其余键照 hub 应答的缺省形。outcomes＝照做结果两个数（契约第 4 节，新 hub 恒在；
 *  旧 hub 用例用 outcomes: undefined 覆盖——JSON 序列化丢掉 undefined 键） */
function node(name: string, extra: Row = {}): Row {
  nodeSeq += 1;
  return {
    node_hash: `sha256:${nodeSeq.toString(16).repeat(64)}`,
    type: 'action',
    name,
    description: null,
    review_result: 'APPROVED',
    ref_count: 1,
    author_ref_count: 1,
    origin_count: 0,
    outcomes: { useful: 0, not_useful: 1 },
    created_at: '2026-12-12T10:00:00.000Z',
    root_hash: 'sha256:' + 'f'.repeat(64),
    source: { owner: 'alice', name: 'build-pc', ref: 'alice/build-pc', published_at: '2026-12-12T09:00:00.000Z' },
    ...extra,
  };
}

beforeAll(async () => {
  const port = await freePort();
  myRows = [];
  publicRows = [];
  searchSupported = true;
  searchQueries = [];
  searchAuthed = [];
  accountRows = [];
  accountKnown = true;
  usersRequested = [];
  usersAuthed = [];
  nodeRows = [];
  nodeSupported = true;
  nodeQueries = [];
  nodeAuthed = [];
  nodeSeq = 0;
  server = http.createServer((req, res) => {
    const authed = (req.headers.authorization ?? '').startsWith('Bearer mock-');
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = u.pathname;
    if (p === '/api/v1/search/instances') {
      searchQueries.push(u.search);
      searchAuthed.push(authed);
      if (!searchSupported) {
        respond(res, 404, { error: 'Not found', code: 'E_NOT_FOUND' });
        return;
      }
      // 与 hub 同款：整串子串匹配（大小写不敏感）；q 为空 = 全量浏览
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const results = publicRows.filter((r) => q === '' || `${String(r.name)} ${String(r.head_name)}`.toLowerCase().includes(q));
      respond(res, 200, { results, total: results.length });
      return;
    }
    if (p === '/api/v1/pop/search') {
      nodeQueries.push(u.search);
      nodeAuthed.push(authed);
      if (!nodeSupported) {
        // 旧版 hub：不认识 scope=nodes，按 schema 校验口径回 400 E_SCHEMA
        respond(res, 400, { error: 'Invalid query', code: 'E_SCHEMA', issues: [] });
        return;
      }
      // 与 hub 同款：按 q 整串子串匹配 name + description（大小写不敏感）
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const results = nodeRows.filter((r) => `${String(r.name)} ${String(r.description ?? '')}`.toLowerCase().includes(q));
      respond(res, 200, { results, total: results.length, page: 1, limit: 50 });
      return;
    }
    const userMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(p);
    if (userMatch && req.method === 'GET') {
      // GET /api/v1/users/:username：某账号的公开实践（匿名可读——放在 401 拦截之前）
      usersRequested.push(p);
      usersAuthed.push(authed);
      if (!accountKnown) {
        respond(res, 404, { error: 'User not found' });
        return;
      }
      respond(res, 200, {
        account: decodeURIComponent(userMatch[1]!),
        displayName: null,
        avatarUrl: null,
        bio: null,
        docs: [],
        instances: accountRows,
      });
      return;
    }
    const orgListMatch = /^\/api\/v1\/orgs\/([^/]+)\/instances$/.exec(p);
    if (orgListMatch && req.method === 'GET') {
      // GET /api/v1/orgs/<org>/instances（2026-12-16 组织席位）：账号查无后 CLI 回落问组织；
      // 这个 mock 只按现役 hub 的口径回「查无」（E_ORG_NOT_FOUND），不实现组织实例行
      respond(res, 404, { error: 'Organization not found', code: 'E_ORG_NOT_FOUND' });
      return;
    }
    if (!authed) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me') {
      respond(res, 200, { username: ME });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'GET') {
      respond(res, 200, { results: myRows });
      return;
    }
    const view = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (view && req.method === 'GET') {
      const row = myRows.find((r) => r.name === view[2]);
      if (!row || view[1] !== ME) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name: row.name,
        visibility: row.visibility,
        branch: 'main',
        branch_head_hash: null,
        revisions: [],
      });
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

/** mock hub + 已登录凭据的配置家；anonymous=true 时只配 remote 不写凭据 */
async function hubHome(anonymous = false): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  if (!anonymous) {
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
  }
  return dir;
}

describe('practi ls me：我在 hub 上的实践', () => {
  it('每行带 owner/name/ref/visibility/title/revisions/updated；--json 传不传都一样', async () => {
    const home = await hubHome();
    myRows = [
      mine('deploy-next', 'PUBLIC', { head_name: 'Deploy Next.js', revision_count: 12 }),
      mine('training-plan', 'PRIVATE', { head_name: '按周训练', revision_count: 3 }),
      mine('long-title', 'PRIVATE', { head_name: `t${'x'.repeat(100)}`, revision_count: 1 }),
      mine('empty-one', 'PRIVATE', { revision_count: 0 }),
    ];
    const r = await pop(home, ['ls', 'me']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = json(r.stdout) as { owner: string; name: string; ref: string; visibility: string; title: string | null; revisions: number; updated: string }[];
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ owner: ME, name: 'deploy-next', ref: 'tester/deploy-next', visibility: 'PUBLIC', title: 'Deploy Next.js', revisions: 12 });
    expect(rows[1]).toMatchObject({ name: 'training-plan', visibility: 'PRIVATE', title: '按周训练', revisions: 3 });
    expect(rows[2]).toMatchObject({ name: 'long-title', title: `t${'x'.repeat(100)}` }); // JSON 里标题不截断
    expect(rows[3]).toMatchObject({ name: 'empty-one', revisions: 0, title: null });

    const flagged = await pop(home, ['ls', 'me', '--json']);
    expect(flagged.code).toBe(0);
    expect(json(flagged.stdout)).toEqual(rows); // --json 开关不再改变输出
  });

  it('--json 形状逐字段（description 取实例描述）', async () => {
    const home = await hubHome();
    myRows = [mine('deploy-next', 'PUBLIC', { head_name: 'Deploy Next.js', description: '部署到阿里云', revision_count: 12 })];
    const r = await pop(home, ['ls', 'me', '--json']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      {
        owner: ME,
        name: 'deploy-next',
        ref: 'tester/deploy-next',
        visibility: 'PUBLIC',
        title: 'Deploy Next.js',
        description: '部署到阿里云',
        revisions: 12,
        fork: false,
        forked_from: null,
        mirror: false,
        updated: '2026-11-20T03:00:00.000Z',
      },
    ]);
  });

  it('fork 三字段：我的实例列表给得出（非 fork 行 false/null/false）', async () => {
    const home = await hubHome();
    myRows = [
      mine('plain-app', 'PUBLIC', { head_name: 'Plain app' }),
      mine('fork-app', 'PUBLIC', { head_name: 'Fork app', is_fork: true, forked_from: { owner: 'alice', name: 'deploy' }, mirror_on: false }),
      mine('mirror-app', 'PUBLIC', { head_name: 'Mirror app', is_fork: true, forked_from: { owner: 'alice', name: 'deploy' }, mirror_on: true }),
      mine('lost-app', 'PRIVATE', { is_fork: true, forked_from: null, mirror_on: false }),
    ];
    const r = await pop(home, ['ls', 'me']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const byName = new Map(
      (json(r.stdout) as { name: string; fork: boolean; forked_from: { owner: string; name: string } | null; mirror: boolean }[]).map((row) => [row.name, row])
    );
    expect(byName.get('plain-app')).toMatchObject({ fork: false, forked_from: null, mirror: false });
    expect(byName.get('fork-app')).toMatchObject({ fork: true, forked_from: { owner: 'alice', name: 'deploy' }, mirror: false });
    expect(byName.get('mirror-app')).toMatchObject({ fork: true, forked_from: { owner: 'alice', name: 'deploy' }, mirror: true });
    expect(byName.get('lost-app')).toMatchObject({ fork: true, forked_from: null, mirror: false });
  });

  it('空列表：stdout 是 []，空态提示走 stderr；未登录 → 2；未配置 remote 也先被未登录拦下（默认 practihub.com，不联网）', async () => {
    const home = await hubHome();
    myRows = [];
    const empty = await pop(home, ['ls', 'me']);
    expect(empty.code).toBe(0);
    expect(json(empty.stdout)).toEqual([]);
    expect(empty.stderr).toMatch(/no practices on the hub yet/);

    const anon = await hubHome(true);
    const noLogin = await pop(anon, ['ls', 'me']);
    expect(noLogin.code).toBe(2);
    expect(json(noLogin.stdout).error.code).toBe('E_NOT_LOGGED_IN');

    // 2026-12-06 起未登录是 NotLoggedInError（JSON 错误、退出码 2）：身份解析在联网之前，
    // 裸配置家 + 无凭据在这里就被拦下，绝不真的去连 practihub.com
    const bare = tempDataDir();
    await init(bare);
    const noRemote = await pop(bare, ['ls', 'me']);
    expect(noRemote.code).toBe(2);
    expect(json(noRemote.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });

  it('匿名实例：行带三段匿名 ref 与 ANONYMOUS 可见性', async () => {
    const home = await hubHome();
    myRows = [
      mine('deploy-next', 'PUBLIC', { head_name: 'Deploy Next.js' }),
      { ...mine('make-tea', 'ANONYMOUS', { head_name: 'Make tea', ref: 'anonymous/make-tea/3' }), owner_account: 'anonymous' },
    ];
    const r = await pop(home, ['ls', 'me']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = json(r.stdout) as { ref: string; owner: string; visibility: string; name: string }[];
    expect(rows.find((x) => x.name === 'make-tea')).toMatchObject({ owner: 'anonymous', ref: 'anonymous/make-tea/3', visibility: 'ANONYMOUS' });
    expect(rows.find((x) => x.name === 'deploy-next')).toMatchObject({ ref: 'tester/deploy-next' });
  });

  it('forked_from.ref 用 ref（匿名上游三段形）', async () => {
    const home = await hubHome();
    myRows = [
      mine('fork-app', 'PUBLIC', { head_name: 'Fork app', is_fork: true, forked_from: { owner: 'alice', name: 'deploy', ref: 'alice/deploy' } }),
      mine('anon-fork', 'PUBLIC', { head_name: 'Anon fork', is_fork: true, forked_from: { owner: 'anonymous', name: 'origin', ref: 'anonymous/origin/2' } }),
    ];
    const r = await pop(home, ['ls', 'me']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = json(r.stdout) as { forked_from: { ref?: string } | null }[];
    expect(rows.find((x) => x.forked_from !== null && x.forked_from.ref === 'anonymous/origin/2')).toBeDefined();
  });

  it('open_issues（2026-12-30）：owner 视角行 hub 给了才带，没给的行不带这个键', async () => {
    const home = await hubHome();
    myRows = [
      mine('has-issues', 'PUBLIC', { head_name: 'Has open discussions', open_issues: 2 }),
      mine('quiet-one', 'PRIVATE', { head_name: 'Quiet practice' }),
    ];
    const r = await pop(home, ['ls', 'me']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = json(r.stdout) as Record<string, unknown>[];
    expect(rows.find((x) => x.name === 'has-issues')).toMatchObject({ open_issues: 2 });
    expect(rows.find((x) => x.name === 'quiet-one')).not.toHaveProperty('open_issues');
  });
});

describe('practi ls <owner>：某个账号的公开实践', () => {
  it('每行 owner/name/title/description/updated；匿名请求 /api/v1/users/alice', async () => {
    const home = await hubHome(); // 已登录也必须匿名——公开面不依赖登录态
    accountRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app'), pub('alice', 'ci-checklist', 'CI deploy checklist')];
    usersRequested = [];
    usersAuthed = [];
    const r = await pop(home, ['ls', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(usersRequested).toEqual(['/api/v1/users/alice']);
    expect(usersAuthed).toEqual([false]);
    expect(JSON.parse(r.stdout)).toEqual([
      { owner: 'alice', name: 'deploy-ssr', title: 'Deploy an SSR app', description: null, updated: '2026-11-21T03:00:00.000Z', owner_kind: 'profile' },
      { owner: 'alice', name: 'ci-checklist', title: 'CI deploy checklist', description: null, updated: '2026-11-21T03:00:00.000Z', owner_kind: 'profile' },
    ]);
  });

  it('--json 同形（描述缺省回落头文档内容）', async () => {
    const home = await hubHome(); // 已登录也必须匿名——公开面不依赖登录态
    accountRows = [
      pub('alice', 'deploy-ssr', 'Deploy an SSR app', { description: 'Deploy an SSR app to the cloud' }),
      pub('alice', 'no-desc', 'No description', { description: null, head_content: 'fallback from the head doc' }),
    ];
    const r = await pop(home, ['ls', 'alice', '--json']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { owner: 'alice', name: 'deploy-ssr', title: 'Deploy an SSR app', description: 'Deploy an SSR app to the cloud', updated: '2026-11-21T03:00:00.000Z', owner_kind: 'profile' },
      { owner: 'alice', name: 'no-desc', title: 'No description', description: 'fallback from the head doc', updated: '2026-11-21T03:00:00.000Z', owner_kind: 'profile' },
    ]);
  });

  it('新 hub 非 fork 行带 fork:false（hub 给了 false 就照写，不省略）', async () => {
    const home = await hubHome();
    accountRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app', { is_fork: false, forked_from: null, mirror_on: false })];
    const r = await pop(home, ['ls', 'alice']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { owner: 'alice', name: 'deploy-ssr', title: 'Deploy an SSR app', description: null, updated: '2026-11-21T03:00:00.000Z', fork: false, forked_from: null, mirror: false, owner_kind: 'profile' },
    ]);
  });

  it('fork 行来源不可用时 forked_from:null（hub 不区分删了还是转私密，CLI 不猜）', async () => {
    const home = await hubHome();
    accountRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app', { is_fork: true, forked_from: null, mirror_on: false })];
    const r = await pop(home, ['ls', 'alice']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject([{ fork: true, forked_from: null, mirror: false }]);
  });

  it('fork 行来源可见带 ref、镜像 mirror:true（三键原样透传，ref 不被改写）', async () => {
    const home = await hubHome();
    accountRows = [
      pub('alice', 'deploy-ssr', 'Deploy an SSR app', { is_fork: true, forked_from: { owner: 'alice', name: 'deploy', ref: 'alice/deploy' }, mirror_on: true }),
    ];
    const r = await pop(home, ['ls', 'alice']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject([{ fork: true, forked_from: { owner: 'alice', name: 'deploy', ref: 'alice/deploy' }, mirror: true }]);
  });

  it('该账号没有公开实践：stdout 是 []，空态提示走 stderr', async () => {
    const home = await hubHome();
    accountRows = [];
    const r = await pop(home, ['ls', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual([]);
    expect(r.stderr).toContain('alice has no public practices on the hub');
  });

  it('账号不存在 → 退出 1，error.code 是 E_NOT_FOUND（4b-3 用例）', async () => {
    const home = await hubHome();
    accountKnown = false;
    const r = await pop(home, ['ls', 'ghost']);
    accountKnown = true;
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NOT_FOUND');
    expect(body.message).toBe('no account or organization named "ghost" on the hub');
  });

  it('未登录（匿名配置家）也能用', async () => {
    const anon = await hubHome(true);
    accountRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app')];
    usersRequested = [];
    usersAuthed = [];
    const r = await pop(anon, ['ls', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(usersAuthed).toEqual([false]);
    expect(json(r.stdout)).toMatchObject([{ owner: 'alice', name: 'deploy-ssr', title: 'Deploy an SSR app' }]);
  });

  it('practi ls --remote（退役旗标）→ 64 E_USAGE（未知选项）；`ls alice` 本身就是 hub 视角（上文已测）', async () => {
    const home = await hubHome();
    usersRequested = [];
    const r = await pop(home, ['ls', '--remote', 'alice']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
    expect(usersRequested).toEqual([]);
  });
});

describe('practi search：公开实践浏览/检索 + 我的', () => {
  it('不带词 = 浏览最近更新的公开实践：匿名请求（不带 q），段头与页脚走 stderr', async () => {
    const home = await hubHome(); // 已登录也必须匿名——公开面不依赖登录态
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app'), pub('bob', 'ci-checklist', 'CI deploy checklist')];
    searchQueries = [];
    searchAuthed = [];
    const r = await pop(home, ['search', '--limit', '5']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(searchQueries).toHaveLength(1);
    const q = new URLSearchParams(searchQueries[0]!);
    expect(q.has('q')).toBe(false);
    expect(q.get('limit')).toBe('5');
    expect(searchAuthed).toEqual([false]);
    const parsed = json(r.stdout) as { query: string; mode: string; results: { ref: string; mine: boolean }[]; public_total: number };
    expect(parsed.mode).toBe('browse');
    expect(parsed.results.map((x) => `${x.ref}:${x.mine}`)).toEqual(['alice/deploy-ssr:false', 'bob/ci-checklist:false']);
    expect(parsed.public_total).toBe(2);
    expect(r.stderr).toContain('public practices on the hub, newest first');
    expect(r.stderr).toMatch(/2 shown — .*`practi pull <owner>\/<name>`; your own: `practi ls me`/);
  });

  it('未登录：只列公开命中，stderr 提示登录可并入自己的；零命中时同样提示', async () => {
    const home = await hubHome(true);
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy-ssr guide', { description: 'Deploy an SSR app' })];
    searchQueries = [];
    const hit = await pop(home, ['search', 'deploy']);
    expect(hit.code, `stderr=${hit.stderr}`).toBe(0);
    expect(new URLSearchParams(searchQueries[0]!).get('q')).toBe('deploy');
    const parsed = json(hit.stdout) as { results: { ref: string; mine: boolean; description: string | null }[]; public_total: number };
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]).toMatchObject({ ref: 'alice/deploy-ssr', mine: false, description: 'Deploy an SSR app' });
    expect(hit.stderr).toMatch(/1 matched — /);
    expect(hit.stderr).toMatch(/log in with `practi login` to include your own practices/);

    const miss = await pop(home, ['search', 'nothing-matches-this']);
    expect(miss.code).toBe(0);
    expect((json(miss.stdout) as { results: unknown[] }).results).toHaveLength(0);
    // 单词空结果没有逐词命中数可言：不带 term_hits 键，stderr 也不给 hits per word
    expect(json(miss.stdout)).not.toHaveProperty('term_hits');
    expect(miss.stderr).toMatch(/no practices on the hub match "nothing-matches-this"/);
    expect(miss.stderr).not.toContain('hits per word');
    expect(miss.stderr).toMatch(/log in with `practi login`/);
  });

  it('已登录：我的排前面（mine:true 带可见性），公开在后；两边都命中的只列一次', async () => {
    const home = await hubHome();
    myRows = [
      mine('deploy-next', 'PRIVATE', { head_name: 'Deploy Next.js' }),
      mine('shared-deploy', 'PUBLIC', { head_name: 'Shared deploy guide' }),
      mine('training-plan', 'PRIVATE', { description: '部署后的训练安排' }),
    ];
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy SSR guide'), pub(ME, 'shared-deploy', 'Shared deploy guide')];
    const r = await pop(home, ['search', 'deploy']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { results: { ref: string; mine: boolean; visibility: string; title: string | null }[] };
    expect(parsed.results.map((x) => `${x.ref}:${x.mine}`)).toEqual([
      'tester/deploy-next:true',
      'tester/shared-deploy:true',
      'alice/deploy-ssr:false',
    ]);
    expect(parsed.results[0]).toMatchObject({ visibility: 'PRIVATE' });
    // 「我的」按名字/标题/描述匹配：training-plan 的描述不含 deploy，不应出现
    expect(parsed.results.some((x) => x.ref === 'tester/training-plan')).toBe(false);
    expect(r.stderr).toMatch(/3 matched — /);
    expect(r.stderr).not.toMatch(/log in with/);
  });

  it('多词 = AND：拆词各查一次再取交集（hub 按整串匹配，连着写会漏）', async () => {
    const home = await hubHome(true);
    publicRows = [pub('bob', 'ci-checklist', 'CI deploy checklist'), pub('alice', 'deploy-ssr', 'Deploy SSR guide')];
    searchQueries = [];
    const r = await pop(home, ['search', 'checklist', 'deploy']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(searchQueries.map((s) => new URLSearchParams(s).get('q'))).toEqual(['checklist', 'deploy']);
    const parsed = json(r.stdout) as { results: { ref: string }[] };
    expect(parsed.results.map((x) => x.ref)).toEqual(['bob/ci-checklist']);
    expect(r.stderr).toMatch(/1 matched/);
  });

  it('--limit 截断时 stderr 报总命中数并明说显示了几条（4 matched, 2 shown），JSON 形状不变', async () => {
    const home = await hubHome(true);
    publicRows = [
      pub('alice', 'backup-a', 'Backup guide one'),
      pub('bob', 'backup-b', 'Backup guide two'),
      pub('carol', 'backup-c', 'Backup guide three'),
      pub('dave', 'backup-d', 'Backup guide four'),
    ];
    searchQueries = [];
    const r = await pop(home, ['search', 'backup', '--limit', '2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('4 matched, 2 shown — raise --limit to list the rest');
    const parsed = json(r.stdout) as { results: unknown[]; public_total: number };
    expect(parsed.results).toHaveLength(2);
    expect(parsed.public_total).toBe(4);
  });

  it('命中数不超过 --limit 时措辞不变：仍是「N matched — 」，不含 shown', async () => {
    const home = await hubHome(true);
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy SSR guide'), pub('bob', 'deploy-ci', 'Deploy CI guide')];
    searchQueries = [];
    const r = await pop(home, ['search', 'deploy', '--limit', '5']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toMatch(/2 matched — /);
    expect(r.stderr).not.toContain('shown');
  });

  it('多词空结果：term_hits 给逐词命中数，stderr 在换词建议之后、登录提示之前指出哪个词拖了后腿', async () => {
    const home = await hubHome(true);
    publicRows = [pub('alice', 'backup-restore', 'Backup and restore guide')];
    searchQueries = [];
    const r = await pop(home, ['search', 'backup', 'nothing-matches']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { results: unknown[]; term_hits: { term: string; total: number }[] };
    expect(parsed.results).toEqual([]);
    expect(parsed.term_hits).toEqual([{ term: 'backup', total: 1 }, { term: 'nothing-matches', total: 0 }]);
    expect(r.stderr).toContain('hits per word');
    expect(r.stderr).toContain('"backup" 1'); // 实践面的 total 是精确数，不封顶
    expect(r.stderr).toContain('"nothing-matches" 0');
    expect(r.stderr).toMatch(/try fewer or different words\n  hits per word/);
    expect(r.stderr).toMatch(/hits per word[\s\S]*log in with `practi login`/);
  });

  it('--json：query/mode/results（mine 旗标）/public_total', async () => {
    const home = await hubHome();
    myRows = [mine('deploy-next', 'PRIVATE', { head_name: 'Deploy Next.js' })];
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy SSR guide')];
    const r = await pop(home, ['search', 'deploy', '--json']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as {
      query: string;
      mode: string;
      results: { owner: string; name: string; mine: boolean; visibility: string }[];
      public_total: number;
    };
    expect(parsed.query).toBe('deploy');
    expect(parsed.mode).toBe('search');
    expect(parsed.results.map((x) => `${x.owner}/${x.name}:${x.mine}`)).toEqual(['tester/deploy-next:true', 'alice/deploy-ssr:false']);
    expect(parsed.results[0]!.visibility).toBe('PRIVATE');
    expect(parsed.public_total).toBe(1);

    const browse = json((await pop(home, ['search', '--json'])).stdout) as {
      query: string;
      mode: string;
      results: unknown[];
      public_total: number;
    };
    expect(browse).toMatchObject({ query: '', mode: 'browse', public_total: 1 });
    expect(browse.results).toHaveLength(1);
  });

  it('search：公开行按 hub 给的三键写、旧 hub 不写（mine 行恒带三键）', async () => {
    const home = await hubHome();
    myRows = [mine('deploy-next', 'PRIVATE', { head_name: 'Deploy Next.js', is_fork: true, forked_from: { owner: 'alice', name: 'deploy' } })];
    publicRows = [
      pub('alice', 'fork-deploy', 'Forked deploy guide', { is_fork: true, forked_from: null, mirror_on: false }),
      pub('bob', 'plain-deploy', 'Plain deploy guide', { is_fork: false, forked_from: null, mirror_on: false }),
      pub('carol', 'old-deploy', 'Old-hub deploy guide'),
    ];
    const r = await pop(home, ['search', 'deploy', '--json']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = (json(r.stdout) as { results: Record<string, unknown>[] }).results;
    const mineRow = rows.find((x) => x.name === 'deploy-next')!;
    const forkRow = rows.find((x) => x.name === 'fork-deploy')!;
    const plainRow = rows.find((x) => x.name === 'plain-deploy')!;
    const oldRow = rows.find((x) => x.name === 'old-deploy')!;
    expect(mineRow).toMatchObject({ mine: true, fork: true, forked_from: { owner: 'alice', name: 'deploy' }, mirror: false });
    expect(forkRow).toMatchObject({ mine: false, fork: true, forked_from: null, mirror: false });
    expect(plainRow).toMatchObject({ mine: false, fork: false, forked_from: null, mirror: false });
    expect(oldRow.mine).toBe(false);
    expect(oldRow).not.toHaveProperty('fork');
    expect(oldRow).not.toHaveProperty('forked_from');
    expect(oldRow).not.toHaveProperty('mirror');
  });

  it('search：浏览态公开行同样带三键', async () => {
    const home = await hubHome();
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app', { is_fork: false, forked_from: null, mirror_on: false })];
    const r = await pop(home, ['search', '--limit', '5']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const rows = (json(r.stdout) as { results: Record<string, unknown>[] }).results;
    expect(rows).toMatchObject([{ fork: false, forked_from: null, mirror: false }]);
  });

  it('旧版 hub（发现端点 404）→ E_HUB_UNSUPPORTED 退出 1，message 说明需要的 hub 版本', async () => {
    const home = await hubHome(true);
    searchSupported = false;
    const r = await pop(home, ['search', 'deploy']);
    searchSupported = true;
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toMatch(/cannot list or search its practices yet — it needs practihub v0\.2\.22/);
  });

  it('公开命中的匿名实践：结果行带三段 ref（可直接 pull）', async () => {
    const home = await hubHome(true);
    publicRows = [pub('anonymous', 'make-tea', 'Make tea', { ref: 'anonymous/make-tea/3', visibility: 'ANONYMOUS' })];
    searchQueries = [];
    const r = await pop(home, ['search', '--limit', '5']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { results: { ref: string; owner: string }[] };
    expect(parsed.results[0]).toMatchObject({ owner: 'anonymous', ref: 'anonymous/make-tea/3' });
  });
});

describe('practi search --node：节点检索', () => {
  it('不带查询词 → 64 E_USAGE（usage 指路 --node <query...>），零请求（节点面只搜索不浏览）', async () => {
    const home = await hubHome();
    nodeQueries = [];
    const r = await pop(home, ['search', '--node']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.usage).toContain('--node <query...>');
    expect(nodeQueries).toEqual([]);
  });

  it('--node 带词（1.0 起不再要求 --remote）照常检索', async () => {
    const anon = await hubHome(true);
    nodeRows = [node('Install CPU')];
    nodeQueries = [];
    const r = await pop(anon, ['search', 'cpu', '--node']);
    expect(r.code).toBe(0);
    expect(nodeQueries.map((x) => new URLSearchParams(x).get('q'))).toEqual(['cpu']);
    nodeSeq = 0; // node() 工厂按序号编 hash——归零，别污染后续用例的既定序号
  });

  it('命中：已登录配置家也走匿名请求；stdout 与另两种模式同一组键，节点行形状与顺序照 hub', async () => {
    const home = await hubHome(); // 已登录也必须匿名——公开面不依赖登录态
    nodeRows = [node('安装 CPU'), node('清洁 CPU 风扇')];
    nodeQueries = [];
    nodeAuthed = [];
    const r = await pop(home, ['search', '--node', 'cpu']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(nodeQueries).toHaveLength(1);
    const q = new URLSearchParams(nodeQueries[0]!);
    expect(q.get('q')).toBe('cpu');
    expect(q.get('scope')).toBe('nodes');
    expect(q.get('limit')).toBe('50');
    expect(nodeAuthed).toEqual([false]);
    const parsed = json(r.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['query', 'mode', 'results', 'public_total', 'node_results', 'total']);
    expect(parsed.mode).toBe('nodes');
    expect(parsed.results).toEqual([]);
    expect(parsed.public_total).toBe(0);
    const rows = parsed.node_results as Record<string, unknown>[];
    expect(rows.map((x) => x.name)).toEqual(['安装 CPU', '清洁 CPU 风扇']); // 顺序照 mock 返回，客户端不重排
    // 键序照 docs/output-contract.md 第四节：outcomes 排在 origin_count 之后
    expect(Object.keys(rows[0]!)).toEqual(['node_hash', 'type', 'name', 'description', 'review_result', 'ref_count', 'author_ref_count', 'origin_count', 'outcomes', 'root_hash', 'source', 'created']);
    expect(Object.keys(rows[0]!.source as Record<string, unknown>)).toEqual(['owner', 'name', 'ref', 'published_at']);
    expect(rows[0]).toMatchObject({
      node_hash: `sha256:${'1'.repeat(64)}`,
      type: 'action',
      description: null,
      review_result: 'APPROVED',
      ref_count: 1,
      author_ref_count: 1,
      origin_count: 0,
      outcomes: { useful: 0, not_useful: 1 }, // 两个数原样带出（没有 mine）
      root_hash: `sha256:${'f'.repeat(64)}`,
      source: { owner: 'alice', name: 'build-pc', ref: 'alice/build-pc', published_at: '2026-12-12T09:00:00.000Z' },
      created: '2026-12-12T10:00:00.000Z',
    });
    expect(r.stderr).toContain('2 matched (steps on the hub)');
    expect(r.stderr).toContain('`practi api GET /api/v1/pop/<node_hash>`');
  });

  it('旧版 hub 的行没有 outcomes → 行里无此键（不补零），其余键照旧', async () => {
    const home = await hubHome(true);
    nodeRows = [node('CPU old hub', { outcomes: undefined })]; // undefined 键 JSON 序列化后不存在
    const r = await pop(home, ['search', '--node', 'cpu']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const rows = (json(r.stdout) as { node_results: Record<string, unknown>[] }).node_results;
    expect(rows[0]).not.toHaveProperty('outcomes');
    expect(Object.keys(rows[0]!)).toEqual(['node_hash', 'type', 'name', 'description', 'review_result', 'ref_count', 'author_ref_count', 'origin_count', 'root_hash', 'source', 'created']);
    nodeSeq = 0; // node() 工厂按序号编 hash——归零，别污染后续用例的既定序号
  });

  it('多词 = AND：拆词各查一次再按 nodeHash 取交集，顺序按首词的返回序', async () => {
    const home = await hubHome(true);
    nodeRows = [
      node('Install CPU', { description: 'how to install a cpu' }), // 两词都含
      node('CPU setup', { description: 'install steps for a cpu' }), // 两词都含
      node('Install RAM', { description: 'memory install only' }), // 只含 install
    ];
    nodeQueries = [];
    const r = await pop(home, ['search', '--node', 'install', 'cpu']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(nodeQueries.map((s) => new URLSearchParams(s).get('q'))).toEqual(['install', 'cpu']);
    const parsed = json(r.stdout) as { node_results: { name: string }[]; total: number };
    expect(parsed.node_results.map((x) => x.name)).toEqual(['Install CPU', 'CPU setup']);
    expect(parsed.total).toBe(2);
    expect(parsed).not.toHaveProperty('term_hits'); // 有命中：不带逐词命中数
  });

  it('--limit 1：三行命中只出第一行，total 仍是命中数', async () => {
    const home = await hubHome(true);
    nodeRows = [node('CPU one'), node('CPU two'), node('CPU three')];
    const r = await pop(home, ['search', '--node', 'cpu', '--limit', '1']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { node_results: { name: string }[]; total: number };
    expect(parsed.node_results.map((x) => x.name)).toEqual(['CPU one']);
    expect(parsed.total).toBe(3);
  });

  it('--limit 截断时 stderr 报总命中数并明说显示了几条：3 matched, 2 shown … (steps on the hub)', async () => {
    const home = await hubHome(true);
    nodeRows = [node('CPU one'), node('CPU two'), node('CPU three')];
    const r = await pop(home, ['search', '--node', 'cpu', '--limit', '2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('3 matched, 2 shown — raise --limit to list the rest (steps on the hub)');
    const parsed = json(r.stdout) as { node_results: { name: string }[]; total: number };
    expect(parsed.node_results.map((x) => x.name)).toEqual(['CPU one', 'CPU two']);
    expect(parsed.total).toBe(3);
    nodeSeq = 0; // node() 工厂按序号编 hash——归零，别污染后续用例的既定序号
  });

  it('未截断时节点面措辞一个字节不变：N matched (steps on the hub) — read one at …', async () => {
    const home = await hubHome(true);
    nodeRows = [node('CPU one'), node('CPU two')];
    const r = await pop(home, ['search', '--node', 'cpu', '--limit', '5']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('2 matched (steps on the hub) — read one at GET /api/v1/pop/<node_hash>');
    expect(r.stderr).not.toContain('shown');
    nodeSeq = 0; // node() 工厂按序号编 hash——归零，别污染后续用例的既定序号
  });

  it('旧版 hub（scope=nodes 回 400 E_SCHEMA）→ 1 E_HUB_UNSUPPORTED，message 说明需要的 hub 版本', async () => {
    const home = await hubHome(true);
    nodeSupported = false;
    const r = await pop(home, ['search', '--node', 'cpu']);
    nodeSupported = true;
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toMatch(/cannot search its steps yet — it needs practihub v0\.2\.61/);
  });

  it('零命中 → 0，node_results 是空数组、total 0，stderr 给换词建议', async () => {
    const home = await hubHome(true);
    nodeRows = [node('安装 CPU')];
    const r = await pop(home, ['search', '--node', 'nothing-matches-this']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { node_results: unknown[]; total: number };
    expect(parsed.node_results).toEqual([]);
    expect(parsed.total).toBe(0);
    // 单词空结果没有逐词命中数可言：不带 term_hits 键，stderr 也不给 hits per word
    expect(parsed).not.toHaveProperty('term_hits');
    expect(r.stderr).toContain('no steps on the hub match');
    expect(r.stderr).toContain('try fewer or different words');
    expect(r.stderr).not.toContain('hits per word');
  });

  it('多词空结果：term_hits 给逐词命中数（JSON 里在 total 之后），stderr 指出哪个词自己就零命中', async () => {
    const home = await hubHome(true);
    nodeRows = [node('安装 CPU'), node('安装风扇')];
    const r = await pop(home, ['search', '--node', '安装', 'nothing-matches']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { node_results: unknown[]; total: number; term_hits: { term: string; total: number }[] };
    expect(parsed.node_results).toEqual([]);
    expect(parsed.total).toBe(0);
    expect(Object.keys(parsed)).toEqual(['query', 'mode', 'results', 'public_total', 'node_results', 'total', 'term_hits']);
    expect(parsed.term_hits).toEqual([{ term: '安装', total: 2 }, { term: 'nothing-matches', total: 0 }]);
    expect(r.stderr).toContain('no steps on the hub match');
    expect(r.stderr).toContain('try fewer or different words');
    expect(r.stderr).toContain('hits per word');
    expect(r.stderr).toContain('"安装" 2');
    expect(r.stderr).toContain('"nothing-matches" 0');
  });

  it('封顶显示：节点面某词 total >= 50 时 stderr 显示 50+，JSON 里仍是 hub 给的原数', async () => {
    const home = await hubHome(true);
    // mock 的 total = results.length（不被 hub 封顶），造 51 行全中让该词 total 过 50——
    // 直接断言显示规则：total >= 50 显示 50+（真 hub 封顶在 50，原数不会超过 50，其余同）
    nodeRows = Array.from({ length: 51 }, () => node('bulk keyword'));
    const r = await pop(home, ['search', '--node', 'bulk', 'nothing-matches']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const parsed = json(r.stdout) as { term_hits: { term: string; total: number }[] };
    expect(parsed.term_hits[0]).toEqual({ term: 'bulk', total: 51 });
    expect(r.stderr).toContain('"bulk" 50+');
    expect(r.stderr).toContain('"nothing-matches" 0');
    nodeSeq = 0; // node() 工厂按序号编 hash——归零，别污染后续用例的既定序号
  });

  it('文档面不受影响：search（不带 --node）照常工作，且不向 /api/v1/pop/search 发请求', async () => {
    const home = await hubHome(true);
    publicRows = [pub('alice', 'deploy-ssr', 'Deploy an SSR app')];
    searchQueries = [];
    nodeQueries = [];
    const r = await pop(home, ['search', 'deploy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect((json(r.stdout) as { results: unknown[] }).results).toHaveLength(1);
    expect(searchQueries).toHaveLength(1);
    expect(nodeQueries).toEqual([]);
  });
});
