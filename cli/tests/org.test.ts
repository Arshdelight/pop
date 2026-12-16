import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { chainOf, freePort, init, json, pop, runIn, tempDataDir, useHubUrl, restoreHubUrl, writeDoc } from './helpers.js';
import { KNOWN_SCOPES, DEFAULT_LOGIN_SCOPES } from '../src/cli/scopes.js';

/**
 * 组织席位（2026-12-16）：`--org` 落点（push 首推 / new --file / fork / collection new）、
 * `ls --remote <组织>`（账号查无回落组织接口）、`ls --shared`（/api/auth/me 的 collaborations）、
 * search 行的 owner_kind 透传、scope 表的 org:manage。本地 mock hub 打桩，凭据直写配置家——
 * 与 fork.test.ts / discover.test.ts 同构；互斥预检（--org 与别名署名）断言零请求。
 */

const ME = 'tester';
const ORG = 'acme';

type Row = Record<string, unknown>;

const DOC = { name: 'Org practice', content: 'Content that lands under an organization.' };

interface MockState {
  /** 视图在架的实例（owner/name → 视图应答的 owner.account）；GET 视图按它在不在判 200/404 */
  views: Map<string, string>;
  /** POST /api/v1/instances 的创建请求体（按序） */
  createdInstances: Row[];
  /** POST forks 的请求体（按序） */
  forkPosts: { owner: string; name: string; body: Row }[];
  /** POST /api/v1/collections 的请求体（按序） */
  collectionCreates: Row[];
  /** 全部请求（方法、路径、body、是否带 Bearer）——「零请求」断言用 */
  requests: { method: string; path: string; body?: unknown; authed: boolean }[];
  /** GET /api/v1/users/:username：账号存在开关与公开实践行 */
  accountKnown: boolean;
  accountRows: Row[];
  /** GET /api/v1/orgs/<org>/instances 的姿态：ok / notfound（404 E_ORG_NOT_FOUND）/
   *  oldhub（404 无码） / schema（400 E_SCHEMA） */
  orgMode: 'ok' | 'notfound' | 'oldhub' | 'schema';
  orgRows: Row[];
  /** /api/auth/me 的 collaborations（null＝旧 hub：键不给） */
  collaborations: Row[] | null;
  searchRows: Row[];
}

let server: http.Server;
let baseUrl: string;
let mock: MockState;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function resetHub(): void {
  mock = {
    views: new Map(),
    createdInstances: [],
    forkPosts: [],
    collectionCreates: [],
    requests: [],
    accountKnown: false,
    accountRows: [],
    orgMode: 'ok',
    orgRows: [],
    collaborations: [],
    searchRows: [],
  };
}

/** 组织实例列表的一行（富行：hub 的头文档与 fork 键都给） */
function orgRow(name: string, extra: Row = {}): Row {
  return {
    name,
    description: null,
    visibility: 'PUBLIC',
    head_hash: null,
    head_name: name,
    head_content: null,
    revision_count: 3,
    updated_at: '2026-12-16T00:00:00.000Z',
    owner_kind: 'org',
    ...extra,
  };
}

beforeAll(async () => {
  resetHub();
  const port = await freePort();
  server = http.createServer(async (req, res) => {
    const authed = (req.headers.authorization ?? '').startsWith('Bearer mock-');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    let body: Row = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      try {
        body = JSON.parse(await readBody(req)) as Row;
      } catch {
        body = {};
      }
    }
    mock.requests.push({ method: req.method ?? '', path: p, body, authed });
    // 公开面（账号公开实践、检索）在 401 拦截之前
    const userMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(p);
    if (userMatch && req.method === 'GET') {
      if (!mock.accountKnown) {
        respond(res, 404, { error: 'User not found' });
        return;
      }
      respond(res, 200, { account: decodeURIComponent(userMatch[1]!), instances: mock.accountRows });
      return;
    }
    if (p === '/api/v1/search/instances' && req.method === 'GET') {
      respond(res, 200, { results: mock.searchRows, total: mock.searchRows.length });
      return;
    }
    const orgMatch = /^\/api\/v1\/orgs\/([^/]+)\/instances$/.exec(p);
    if (orgMatch && req.method === 'GET') {
      if (mock.orgMode === 'notfound') {
        respond(res, 404, { error: 'Organization not found', code: 'E_ORG_NOT_FOUND' });
        return;
      }
      if (mock.orgMode === 'oldhub') {
        respond(res, 404, { error: 'Not found' }); // 旧 hub：路由不存在，应答无 code
        return;
      }
      if (mock.orgMode === 'schema') {
        respond(res, 400, { error: 'Invalid request', code: 'E_SCHEMA', issues: [] });
        return;
      }
      respond(res, 200, { results: mock.orgRows });
      return;
    }
    if (!authed) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me' && req.method === 'GET') {
      respond(res, 200, mock.collaborations === null ? { username: ME } : { username: ME, collaborations: mock.collaborations });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'POST') {
      mock.createdInstances.push(body);
      mock.views.set(`${ORG}/${String(body.name)}`, ORG); // 创建成功即在架（视图 200）
      respond(res, 201, { id: `inst-${body.name}`, name: body.name, visibility: body.visibility ?? 'PRIVATE', owner: ORG, owner_kind: 'org' });
      return;
    }
    if (p === '/api/v1/collections' && req.method === 'POST') {
      mock.collectionCreates.push(body);
      respond(res, 201, { id: `col-${body.name}`, name: body.name, visibility: body.visibility ?? 'PRIVATE', owner: ORG, owner_kind: 'org' });
      return;
    }
    const forkMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/forks$/.exec(p);
    if (forkMatch && req.method === 'POST') {
      const owner = decodeURIComponent(forkMatch[1]!);
      const name = decodeURIComponent(forkMatch[2]!);
      mock.forkPosts.push({ owner, name, body });
      if (`${owner}/${name}` !== 'alice/deploy') {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const createdName = typeof body.name === 'string' && body.name !== '' ? body.name : name;
      mock.views.set(`${ORG}/${createdName}`, ORG);
      respond(res, 201, {
        id: `fork-${createdName}`,
        name: createdName,
        visibility: 'PUBLIC',
        owner: ORG,
        owner_kind: 'org',
        forked_from: { owner, name, ref: `${owner}/${name}` },
        mirror: false,
      });
      return;
    }
    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/branches\/([^/]+)\/revisions$/.exec(p);
    if (revMatch && req.method === 'POST') {
      const root = parseDocument(body.document).rootHash;
      respond(res, 201, { root_hash: root, seq: 1, status: 'PRIVATE' });
      return;
    }
    const viewMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (viewMatch && req.method === 'GET') {
      const owner = decodeURIComponent(viewMatch[1]!);
      const name = decodeURIComponent(viewMatch[2]!);
      const account = mock.views.get(`${owner}/${name}`);
      if (account === undefined) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name,
        description: null,
        visibility: 'PRIVATE',
        refines: null,
        owner: { account },
        branches: [{ name: 'main', head_hash: null, is_default: true }],
        branch: 'main',
        branch_head_hash: null,
        revisions: [],
        fork: null,
        issues_enabled: true,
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

/** mock hub + 已登录凭据（身份文件 accounts/tester.json）的配置家；anonymous=true 时只配 remote */
async function hubHome(anonymous = false): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  if (!anonymous) {
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', `${ME}.json`),
      `${JSON.stringify(
        {
          schema: 1,
          kind: 'oauth',
          username: ME,
          hub: baseUrl,
          client_id: 'mock-client',
          resource: `${baseUrl}/cli`,
          scope: 'practice:read practice:write profile:write org:manage',
          client_name: 'practi cli',
          access_token: 'mock-access',
          refresh_token: 'mock-refresh',
          expires_at: Date.now() + 3_600_000,
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: ME }, null, 2)}\n`);
  }
  return dir;
}

/** 带一篇首版修订的实例文件夹（push 用） */
async function practiceWithCommit(home: string, name = 'p'): Promise<string> {
  const parent = tempDataDir();
  const file = writeDoc(parent, 'seed-doc.json', DOC);
  const created = await runIn(parent, home, ['new', name, '--base', file]);
  if (created.code !== 0) throw new Error(`new failed: ${created.stdout}\n${created.stderr}`);
  return path.join(parent, name);
}

describe('创建到组织：--org 的请求体与成功输出', () => {
  it('push --org（首推）：创建请求带 org、不带 alias 键；owner/owner_kind 回填输出与链文件', async () => {
    const home = await hubHome();
    const repo = await practiceWithCommit(home);
    const r = await runIn(repo, home, ['push', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.createdInstances).toEqual([{ name: 'p', visibility: 'PRIVATE', org: ORG }]);
    const out = json(r.stdout) as Record<string, unknown>;
    expect(out).toMatchObject({ practice: `${ORG}/p`, branch: 'main', created: true, action: 'pushed', owner_kind: 'org' });
    expect(chainOf(repo).owner).toBe(ORG);
    expect(r.stderr).toContain(`practi visibility ${ORG}/p public`);
  });

  it('push --org --alias ""（显式主名）：允许，请求仍是 org 不带 alias', async () => {
    const home = await hubHome();
    const repo = await practiceWithCommit(home, 'main-signed');
    const r = await runIn(repo, home, ['push', '--org', ORG, '--alias', '']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.createdInstances).toEqual([{ name: 'main-signed', visibility: 'PRIVATE', org: ORG }]);
    expect(json(r.stdout)).toMatchObject({ practice: `${ORG}/main-signed`, owner_kind: 'org' });
  });

  it('new --file --org：创建请求带 org、不带 alias；成功输出带 owner_kind 与 instance', async () => {
    const home = await hubHome();
    const file = writeDoc(tempDataDir(), 'hub-only.json', DOC);
    const r = await pop(home, ['new', 'hub-only', '--file', file, '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.createdInstances).toEqual([{ name: 'hub-only', visibility: 'PRIVATE', org: ORG }]);
    const out = json(r.stdout) as { practice: string; revision: { seq: number }; instance: Row; owner_kind?: string };
    expect(out.practice).toBe('hub-only');
    expect(out.revision.seq).toBe(1);
    expect(out.instance).toMatchObject({ owner: ORG, owner_kind: 'org' });
    expect(out.owner_kind).toBe('org');
  });

  it('fork --org：请求体恰为 { org }；输出 hub 应答原样（owner=组织、owner_kind=org）', async () => {
    const home = await hubHome();
    mock.views.set('alice/deploy', 'alice');
    const r = await pop(home, ['fork', 'alice/deploy', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.forkPosts).toEqual([{ owner: 'alice', name: 'deploy', body: { org: ORG } }]);
    const out = json(r.stdout) as Row;
    expect(out).toMatchObject({ owner: ORG, owner_kind: 'org', name: 'deploy', forked_from: { owner: 'alice', name: 'deploy' } });
    expect(r.stderr).toContain('`practi clone deploy`');
  });

  it('collection new --org：请求体恰为 { name, org }；输出 owner_kind 原样', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collection', 'new', 'team-list', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.collectionCreates).toEqual([{ name: 'team-list', org: ORG }]);
    expect(json(r.stdout)).toMatchObject({ name: 'team-list', owner: ORG, owner_kind: 'org' });
  });

  it('组织名下的实例在 hub 404（被删）：原样报错，链文件的 owner 不被当成账号改名改写', async () => {
    const home = await hubHome();
    const repo = await practiceWithCommit(home, 'gone');
    const first = await runIn(repo, home, ['push', '--org', ORG]);
    expect(first.code).toBe(0);
    expect(chainOf(repo).owner).toBe(ORG);
    mock.views.delete(`${ORG}/gone`); // 实例从 hub 上消失
    const r = await runIn(repo, home, ['push']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(body.hint).toContain('this address no longer resolves');
    expect(chainOf(repo).owner).toBe(ORG); // 链文件原样
  });
});

describe('--org 的本地预检：E_USAGE、退出 64、零请求', () => {
  it('push --org 与显式 --alias 同给 → 64；PRACTI_ALIAS 同给 → 64；本机 alias use 记录同给 → 64', async () => {
    const home = await hubHome();
    const flagged = await pop(home, ['push', '--org', ORG, '--alias', 'bot']);
    expect(flagged.code).toBe(64);
    const flaggedBody = json(flagged.stdout).error;
    expect(flaggedBody.code).toBe('E_USAGE');
    expect(flaggedBody.message).toContain('no alias signature');
    expect(flaggedBody.message).toContain('bot');
    expect(flaggedBody.usage).toBe('practi push [--force] [--alias <name>] [--org <org>]');

    const env = await pop(home, ['push', '--org', ORG], { env: { PRACTI_ALIAS: 'bot' } });
    expect(env.code).toBe(64);
    expect(json(env.stdout).error.code).toBe('E_USAGE');
    expect(json(env.stdout).error.message).toContain('bot');

    // 本机记录那档：alias use bot（纯本地）之后，不带 --alias 也拦
    const used = await pop(home, ['alias', 'use', 'bot']);
    expect(used.code).toBe(0);
    const stored = await pop(home, ['push', '--org', ORG]);
    expect(stored.code).toBe(64);
    expect(json(stored.stdout).error.message).toContain('bot');

    expect(mock.requests).toEqual([]);
  });

  it('new：--org 不带 --file → 64（同 --alias 的处理）；--file 与 --alias 同给 → 64', async () => {
    const home = await hubHome();
    const noFile = await pop(home, ['new', 'x', '--org', ORG]);
    expect(noFile.code).toBe(64);
    expect(json(noFile.stdout).error.code).toBe('E_USAGE');
    expect(json(noFile.stdout).error.message).toContain('--org only applies with --file');

    const file = writeDoc(tempDataDir(), 'hub-only.json', DOC);
    const conflict = await pop(home, ['new', 'hub-only', '--file', file, '--org', ORG, '--alias', 'bot']);
    expect(conflict.code).toBe(64);
    expect(json(conflict.stdout).error.message).toContain('no alias signature');
    expect(mock.requests).toEqual([]);
  });

  it('fork / collection new：--org 与 --alias 同给 → 64，零请求', async () => {
    const home = await hubHome();
    const fork = await pop(home, ['fork', 'alice/deploy', '--org', ORG, '--alias', 'bot']);
    expect(fork.code).toBe(64);
    expect(json(fork.stdout).error.code).toBe('E_USAGE');
    expect(json(fork.stdout).error.usage).toBe('practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>] [--clone [--dir <path>]]');

    const col = await pop(home, ['collection', 'new', 'team-list', '--org', ORG, '--alias', 'bot']);
    expect(col.code).toBe(64);
    expect(json(col.stdout).error.code).toBe('E_USAGE');

    expect(mock.requests).toEqual([]);
  });

  it('collection 的其它子命令带 --org → 64（选项袋共用，静默忽略会让 agent 以为落点生效了），零请求', async () => {
    const home = await hubHome();
    for (const args of [
      ['collection', 'set', 'team-list', '--org', ORG],
      ['collection', 'add', 'team-list', 'alice/deploy', '--org', ORG],
    ]) {
      const r = await pop(home, args);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_USAGE');
      expect(body.message).toContain('--org only applies to collection new');
    }
    expect(mock.requests).toEqual([]);
  });

  it('--org 空串 → 64；push 非首推带 --org → 64（落点首推已定）', async () => {
    const home = await hubHome();
    const empty = await pop(home, ['push', '--org', '']);
    expect(empty.code).toBe(64);
    expect(json(empty.stdout).error.message).toContain('--org expects an organization name');

    const repo = await practiceWithCommit(home, 'twice');
    const first = await runIn(repo, home, ['push', '--org', ORG]);
    expect(first.code).toBe(0);
    const before = mock.requests.length;
    const second = await runIn(repo, home, ['push', '--org', ORG]);
    expect(second.code).toBe(64);
    const body = json(second.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain('--org applies to the first push only');
    expect(mock.requests.length).toBe(before); // 不发请求
  });
});

describe('ls --remote <组织>：账号查无回落组织接口', () => {
  it('账号 404 → 组织接口（带 Bearer）：行与“我的”同形状，owner_kind=org，缺的字段不出键', async () => {
    const home = await hubHome();
    mock.orgRows = [
      orgRow('team-deploy', {
        head_name: 'Team deploy guide',
        head_content: 'deploy it as a team',
        revision_count: 7,
        is_fork: true,
        forked_from: { owner: 'alice', name: 'deploy' },
        mirror_on: false,
      }),
      orgRow('bare', { head_name: null, head_content: null, revision_count: undefined, updated_at: null }),
    ];
    const r = await pop(home, ['ls', '--remote', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const orgReqs = mock.requests.filter((q) => q.path === `/api/v1/orgs/${ORG}/instances`);
    expect(orgReqs).toHaveLength(1);
    expect(orgReqs[0]!.authed).toBe(true);
    expect(JSON.parse(r.stdout)).toEqual([
      {
        owner: ORG,
        name: 'team-deploy',
        ref: `${ORG}/team-deploy`,
        visibility: 'PUBLIC',
        title: 'Team deploy guide',
        description: 'deploy it as a team',
        revisions: 7,
        fork: true,
        forked_from: { owner: 'alice', name: 'deploy', ref: 'alice/deploy' },
        mirror: false,
        updated: '2026-12-16T00:00:00.000Z',
        owner_kind: 'org',
      },
      {
        owner: ORG,
        name: 'bare',
        ref: `${ORG}/bare`,
        visibility: 'PUBLIC',
        title: 'bare',
        description: null,
        updated: null,
        owner_kind: 'org',
      },
    ]);
  });

  it('账号存在：只打账号接口（匿名），行带 owner_kind=profile，不碰组织接口', async () => {
    const home = await hubHome();
    mock.accountKnown = true;
    mock.accountRows = [{ owner: 'alice', name: 'deploy-ssr', head_name: 'Deploy an SSR app', updated_at: '2026-11-21T03:00:00.000Z' }];
    const r = await pop(home, ['ls', '--remote', 'alice']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { owner: 'alice', name: 'deploy-ssr', title: 'Deploy an SSR app', description: null, updated: '2026-11-21T03:00:00.000Z', owner_kind: 'profile' },
    ]);
    expect(mock.requests.some((q) => q.path.startsWith('/api/v1/orgs/'))).toBe(false);
  });

  it('两条都查无（组织 404 E_ORG_NOT_FOUND）→ E_NOT_FOUND「no account or organization named」；未登录 → 同码，hint 点明组织要登录', async () => {
    const home = await hubHome();
    mock.orgMode = 'notfound';
    const both = await pop(home, ['ls', '--remote', 'ghost']);
    expect(both.code).toBe(1);
    const body = json(both.stdout).error;
    expect(body.code).toBe('E_NOT_FOUND');
    expect(body.message).toBe('no account or organization named "ghost" on the hub');
    expect(body.hint).toBeUndefined();

    const anon = await hubHome(true);
    mock.orgMode = 'notfound';
    const out = await pop(anon, ['ls', '--remote', 'ghost']);
    expect(out.code).toBe(1);
    const anonBody = json(out.stdout).error;
    expect(anonBody.code).toBe('E_NOT_FOUND');
    expect(anonBody.message).toBe('no account or organization named "ghost" on the hub');
    expect(anonBody.hint).toContain('is an organization');
    expect(anonBody.hint).toContain('`practi login`');
  });

  it('老 hub（组织路由 404 无码）→ E_HUB_UNSUPPORTED 不写版本号；org 回 400 E_SCHEMA 同码', async () => {
    const home = await hubHome();
    mock.orgMode = 'oldhub';
    const old = await pop(home, ['ls', '--remote', ORG]);
    expect(old.code).toBe(1);
    const oldBody = json(old.stdout).error;
    expect(oldBody.code).toBe('E_HUB_UNSUPPORTED');
    expect(oldBody.message).toContain('does not support organizations');
    expect(oldBody.message).not.toMatch(/v0\.\d/);

    mock.orgMode = 'schema';
    const schema = await pop(home, ['ls', '--remote', ORG]);
    expect(schema.code).toBe(1);
    expect(json(schema.stdout).error.code).toBe('E_HUB_UNSUPPORTED');
    expect(json(schema.stdout).error.message).toContain('does not support organizations');
  });
});

describe('ls --shared：我协作的实例', () => {
  it('collaborations 行按 ref 排序，形状 { ref, owner, name, role, owner_kind }', async () => {
    const home = await hubHome();
    mock.collaborations = [
      { owner: 'alice', name: 'deploy', ref: 'alice/deploy', role: 'editor', owner_kind: 'profile' },
      { owner: ORG, name: 'zeta', ref: `${ORG}/zeta`, role: 'member', owner_kind: 'org' },
    ];
    const r = await pop(home, ['ls', '--shared']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      results: [
        { ref: `${ORG}/zeta`, owner: ORG, name: 'zeta', role: 'member', owner_kind: 'org' },
        { ref: 'alice/deploy', owner: 'alice', name: 'deploy', role: 'editor', owner_kind: 'profile' },
      ],
    });
  });

  it('旧 hub 的 me 没有 collaborations 键 → { results: [] }', async () => {
    const home = await hubHome();
    mock.collaborations = null;
    const r = await pop(home, ['ls', '--shared']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ results: [] });
    expect(r.stderr).toContain('no collaborations');
  });

  it('--shared 与 --remote 同给 → 64；--shared 带账号 → 64；未登录 → 退出 2', async () => {
    const home = await hubHome();
    const both = await pop(home, ['ls', '--shared', '--remote']);
    expect(both.code).toBe(64);
    expect(json(both.stdout).error.code).toBe('E_USAGE');
    expect(json(both.stdout).error.message).toContain('mutually exclusive');

    const withOwner = await pop(home, ['ls', '--shared', 'alice']);
    expect(withOwner.code).toBe(64);
    expect(json(withOwner.stdout).error.message).toContain('an account goes with --remote');

    const anon = await hubHome(true);
    const out = await pop(anon, ['ls', '--shared']);
    expect(out.code).toBe(2);
    expect(json(out.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });
});

describe('search --remote：owner_kind 原样带出', () => {
  it('结果行 hub 给了 owner_kind 就透传，没给就不出键', async () => {
    const home = await hubHome(true);
    mock.searchRows = [
      { owner: ORG, name: 'org-guide', description: null, head_name: 'Org guide', head_content: null, updated_at: '2026-12-16T00:00:00.000Z', revision_count: 2, owner_kind: 'org' },
      { owner: 'bob', name: 'plain-guide', description: null, head_name: 'Plain guide', head_content: null, updated_at: '2026-12-16T00:00:00.000Z', revision_count: 2 },
    ];
    const r = await pop(home, ['search', '--remote']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const rows = (json(r.stdout) as { results: Row[] }).results;
    expect(rows[0]).toMatchObject({ ref: `${ORG}/org-guide`, owner_kind: 'org' });
    expect(rows[1]).toMatchObject({ ref: 'bob/plain-guide' });
    expect(rows[1]).not.toHaveProperty('owner_kind');
  });
});

describe('scope 表：org:manage', () => {
  it('KNOWN_SCOPES 与 DEFAULT_LOGIN_SCOPES 都含 org:manage；危险档仍只有 practice:delete 被排除', async () => {
    expect(KNOWN_SCOPES).toContain('org:manage');
    expect(DEFAULT_LOGIN_SCOPES).toContain('org:manage');
    expect(DEFAULT_LOGIN_SCOPES).not.toContain('practice:delete');
    expect(DEFAULT_LOGIN_SCOPES).toHaveLength(KNOWN_SCOPES.length - 1);
  });
});
