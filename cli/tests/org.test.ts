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
  /** 落点校验（A0）：true＝老 hub 静默忽略 org 键——创建应答 owner=个人账号、不带 owner_kind */
  ignoreOrg: boolean;
  /** 首推撞名：这些名字 POST /api/v1/instances 回 409 E_DUPLICATE */
  dupNames: Set<string>;
  /** /api/auth/me 的 memberships（null＝旧 hub：键不给） */
  memberships: Row[] | null;
  /** POST /api/v1/orgs（org create）的请求体（按序） */
  orgCreates: Row[];
  /** POST /api/v1/orgs/<org>/invitations（org invite）的请求体（按序） */
  orgInvites: Row[];
  /** PATCH /api/v1/orgs/<org>（org rename/set）的路径与请求体（按序） */
  orgPatches: { org: string; body: Row }[];
  /** PATCH org 的姿态：null＝默认 200 { ok, name, changes }；否则回指定的状态码与应答体 */
  patchReply: { status: number; body: Row } | null;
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
    ignoreOrg: false,
    dupNames: new Set(),
    memberships: null,
    orgCreates: [],
    orgInvites: [],
    orgPatches: [],
    patchReply: null,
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
      respond(res, 200, {
        username: ME,
        ...(mock.collaborations !== null ? { collaborations: mock.collaborations } : {}),
        ...(mock.memberships !== null ? { memberships: mock.memberships } : {}),
      });
      return;
    }
    // ── org 命令组的桩（2026-12-16 ⑦b）──
    const orgInfo = /^\/api\/v1\/orgs\/(?!invitations$)([^/]+)$/.exec(p);
    if (orgInfo && req.method === 'GET') {
      respond(res, 200, { name: decodeURIComponent(orgInfo[1]!), bio: null, visibility: 'PRIVATE', my_role: 'owner', transfer_pending: false, transfer_invites_me: false, created_at: '2026-12-16T00:00:00.000Z', updated_at: '2026-12-16T00:00:00.000Z' });
      return;
    }
    if (orgInfo && req.method === 'PATCH') {
      // org rename / set（⑦c）：记下请求体；默认回 200 与一份合理的应答，patchReply 可指定别的姿态
      const org = decodeURIComponent(orgInfo[1]!);
      mock.orgPatches.push({ org, body });
      if (mock.patchReply !== null) {
        respond(res, mock.patchReply.status, mock.patchReply.body);
        return;
      }
      const changes: Row = {};
      if (typeof body.name === 'string') changes.name = { from: org, to: body.name };
      if ('bio' in body) changes.bio = true;
      if (body.permissions !== null && typeof body.permissions === 'object') changes.permissions = true;
      respond(res, 200, { ok: true, name: typeof body.name === 'string' ? body.name : org, changes });
      return;
    }
    if (p === '/api/v1/orgs' && req.method === 'POST') {
      mock.orgCreates.push(body);
      respond(res, 201, { name: body.name, role: 'owner', visibility: 'PRIVATE' });
      return;
    }
    const orgMembers = /^\/api\/v1\/orgs\/([^/]+)\/members$/.exec(p);
    if (orgMembers && req.method === 'GET') {
      respond(res, 200, [
        { account: 'bob', role: 'member', joined_at: '2026-12-16T00:00:00.000Z', avatar_url: null },
        { account: 'alice', role: 'admin', joined_at: '2026-12-15T00:00:00.000Z', avatar_url: null },
      ]);
      return;
    }
    const orgMember = /^\/api\/v1\/orgs\/([^/]+)\/members\/([^/]+)$/.exec(p);
    if (orgMember && req.method === 'PATCH') {
      respond(res, 200, { account: decodeURIComponent(orgMember[2]!), role: body.role });
      return;
    }
    if (orgMember && req.method === 'DELETE') {
      respond(res, 200, { account: decodeURIComponent(orgMember[2]!), removed: true });
      return;
    }
    const orgInvitePost = /^\/api\/v1\/orgs\/([^/]+)\/invitations$/.exec(p);
    if (orgInvitePost && req.method === 'POST') {
      mock.orgInvites.push(body);
      respond(res, 201, { id: 'inv-1', account: body.account, role: body.role, state: 'pending', reopened: false });
      return;
    }
    const orgInviteWithdraw = /^\/api\/v1\/orgs\/([^/]+)\/invitations\/([^/]+)$/.exec(p);
    if (orgInviteWithdraw && req.method === 'DELETE') {
      respond(res, 200, { id: decodeURIComponent(orgInviteWithdraw[2]!), withdrawn: true });
      return;
    }
    if (p === '/api/v1/orgs/invitations' && req.method === 'GET') {
      respond(res, 200, { results: [{ id: 'inv-2', org: ORG, role: 'member', created_at: '2026-12-16T00:00:00.000Z', inviter_account: 'alice' }] });
      return;
    }
    if (orgInvitePost && req.method === 'GET') {
      respond(res, 200, { results: [{ id: 'inv-1', account: 'bob', role: 'admin', created_at: '2026-12-16T00:00:00.000Z', inviter_account: ME }] });
      return;
    }
    const orgInviteAnswer = /^\/api\/v1\/orgs\/invitations\/([^/]+)\/(accept|reject)$/.exec(p);
    if (orgInviteAnswer && req.method === 'POST') {
      respond(res, 200, { id: decodeURIComponent(orgInviteAnswer[1]!), state: orgInviteAnswer[2] === 'accept' ? 'accepted' : 'rejected' });
      return;
    }
    const orgLeave = /^\/api\/v1\/orgs\/([^/]+)\/leave$/.exec(p);
    if (orgLeave && req.method === 'POST') {
      respond(res, 200, { org: decodeURIComponent(orgLeave[1]!), left: true });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'POST') {
      mock.createdInstances.push(body);
      const createdName = String(body.name);
      if (mock.dupNames.has(createdName)) {
        respond(res, 409, { error: 'Duplicate', code: 'E_DUPLICATE' });
        return;
      }
      if (mock.ignoreOrg) {
        // 老 hub：静默忽略 org 键——实例建在个人名下，应答 owner=个人账号、无 owner_kind
        mock.views.set(`${ME}/${createdName}`, ME);
        respond(res, 201, { id: `inst-${createdName}`, name: createdName, visibility: body.visibility ?? 'PRIVATE', owner: ME });
        return;
      }
      mock.views.set(`${ORG}/${createdName}`, ORG); // 创建成功即在架（视图 200）
      respond(res, 201, { id: `inst-${createdName}`, name: createdName, visibility: body.visibility ?? 'PRIVATE', owner: ORG, owner_kind: 'org' });
      return;
    }
    if (p === '/api/v1/collections' && req.method === 'POST') {
      mock.collectionCreates.push(body);
      if (mock.ignoreOrg) {
        respond(res, 201, { id: `col-${body.name}`, name: body.name, visibility: body.visibility ?? 'PRIVATE', owner: ME });
        return;
      }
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
      if (mock.ignoreOrg) {
        mock.views.set(`${ME}/${createdName}`, ME);
        respond(res, 201, {
          id: `fork-${createdName}`,
          name: createdName,
          visibility: 'PUBLIC',
          owner: ME,
          forked_from: { owner, name, ref: `${owner}/${name}` },
          mirror: false,
        });
        return;
      }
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

describe('位置参数上限：多写的段 → 64 E_USAGE、零请求（2026-12-17 发版前审查）', () => {
  it('org invite <org> <account> <role>：角色只走 --role，第三段不再被静默吞掉', async () => {
    const home = await hubHome();
    const before = mock.requests.length;
    const extra = await pop(home, ['org', 'invite', ORG, 'bob', 'admin']);
    expect(extra.code, `stdout=${extra.stdout} stderr=${extra.stderr}`).toBe(64);
    const body = json(extra.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain('expected at most 2 positional arguments, got 3');
    expect(body.usage).toBe('practi org invite <org> <account> [--role member|admin]');
    expect(mock.requests.length).toBe(before); // 不发请求——原先会按默认 member 把邀请发出去

    // 对照：角色用 --role 给才发得出去，且进请求体
    const ok = await pop(home, ['org', 'invite', ORG, 'bob', '--role', 'admin']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(mock.orgInvites.at(-1)).toMatchObject({ account: 'bob', role: 'admin' });
  });

  it('org ls（0 段）、show（1 段）、role（3 段）、accept（1 段）：各多一段都拦', async () => {
    const home = await hubHome();
    const before = mock.requests.length;
    for (const [args, message, usage] of [
      [['org', 'ls', ORG], 'expected exactly 0 positional arguments, got 1', 'practi org ls'],
      [['org', 'show', ORG, 'x'], 'expected at most 1 positional argument, got 2', 'practi org show <org>'],
      [['org', 'role', ORG, 'bob', 'admin', 'x'], 'expected at most 3 positional arguments, got 4', 'practi org role <org> <account> <member|admin>'],
      [['org', 'accept', 'inv-1', 'x'], 'expected at most 1 positional argument, got 2', 'practi org accept <id>'],
    ] as const) {
      const r = await pop(home, [...args]);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      const body = json(r.stdout).error;
      expect(body.message).toContain(message);
      expect(body.usage).toBe(usage);
    }
    expect(mock.requests.length).toBe(before);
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

describe('落点校验（A0）：老 hub 静默忽略 org 键，带 --org 的创建成功后拦下', () => {
  it('push --org：创建应答不带 owner_kind → E_HUB_UNSUPPORTED，message 带建出来的地址与删除命令；chain.owner 保持 null', async () => {
    const home = await hubHome();
    mock.ignoreOrg = true;
    const repo = await practiceWithCommit(home, 'p');
    const r = await runIn(repo, home, ['push', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toContain(`"${ME}/p"`);
    expect(body.message).toContain(`practi delete ${ME}/p --yes`);
    expect(chainOf(repo).owner).toBeNull(); // 没有被写成组织名
  });

  it('push --org 首推撞名、组织里查无同名（探组织 404）→ E_HUB_UNSUPPORTED；chain.owner 保持 null', async () => {
    const home = await hubHome();
    mock.dupNames.add('dup');
    const repo = await practiceWithCommit(home, 'dup');
    const r = await runIn(repo, home, ['push', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toContain('already exists under your account');
    expect(chainOf(repo).owner).toBeNull();
    // 探的是组织名下的地址
    expect(mock.requests.some((q) => q.method === 'GET' && q.path === `/api/v1/instances/${ORG}/dup`)).toBe(true);
  });

  it('push --org 首推撞名、组织里确有同名（探组织 200）→ 回填组织名照常推', async () => {
    const home = await hubHome();
    mock.dupNames.add('dup');
    mock.views.set(`${ORG}/dup`, ORG);
    const repo = await practiceWithCommit(home, 'dup');
    const r = await runIn(repo, home, ['push', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toMatchObject({ practice: `${ORG}/dup`, created: true, action: 'pushed' });
    expect(chainOf(repo).owner).toBe(ORG);
  });

  it('new --file --org：创建应答不带 owner_kind → E_HUB_UNSUPPORTED，且首版请求没有发出', async () => {
    const home = await hubHome();
    mock.ignoreOrg = true;
    const file = writeDoc(tempDataDir(), 'hub-only.json', DOC);
    const r = await pop(home, ['new', 'hub-only', '--file', file, '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toContain(`"${ME}/hub-only"`);
    expect(mock.requests.some((q) => q.method === 'POST' && q.path.includes('/branches/main/revisions'))).toBe(false);
  });

  it('fork --org：副本应答不带 owner_kind → E_HUB_UNSUPPORTED，message 带个人名下的地址', async () => {
    const home = await hubHome();
    mock.ignoreOrg = true;
    mock.views.set('alice/deploy', 'alice');
    const r = await pop(home, ['fork', 'alice/deploy', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toContain(`"${ME}/deploy"`);
    expect(body.message).toContain(`practi delete ${ME}/deploy --yes`);
  });

  it('collection new --org：应答不带 owner_kind → E_HUB_UNSUPPORTED，删除命令指 collection delete', async () => {
    const home = await hubHome();
    mock.ignoreOrg = true;
    const r = await pop(home, ['collection', 'new', 'team-list', '--org', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_UNSUPPORTED');
    expect(body.message).toContain(`"${ME}/team-list"`);
    expect(body.message).toContain('practi collection delete team-list --yes');
  });
});

describe('org 命令组', () => {
  it('ls：memberships → { results } 按组织名排序；旧 hub 没有这个键 → { results: [] }', async () => {
    const home = await hubHome();
    mock.memberships = [
      { org: 'zeta', role: 'member' },
      { org: 'acme', role: 'owner' },
      { org: 'mid', role: 'admin' },
    ];
    const r = await pop(home, ['org', 'ls']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      results: [
        { org: 'acme', role: 'owner' },
        { org: 'mid', role: 'admin' },
        { org: 'zeta', role: 'member' },
      ],
    });

    const oldHub = await hubHome(); // memberships 保持 null（旧 hub 的 me）
    const stale = await pop(oldHub, ['org', 'ls']);
    expect(stale.code).toBe(0);
    expect(json(stale.stdout)).toEqual({ results: [] });
  });

  it('create：POST /api/v1/orgs 请求体带归一后的名字与 bio；201 应答原样；名字不合规 → 64 零请求', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'create', 'Acme', '--bio', 'the team']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.orgCreates).toEqual([{ name: 'acme', bio: 'the team' }]);
    expect(json(r.stdout)).toEqual({ name: 'acme', role: 'owner', visibility: 'PRIVATE' });

    const bad = await pop(home, ['org', 'create', 'not a name!']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.code).toBe('E_USAGE');
    expect(json(bad.stdout).error.message).toContain('is not a valid organization name');
    expect(mock.orgCreates).toHaveLength(1); // 不合规那次没发请求
  });

  it('show / instances：hub 应答原样；members：hub 的数组包成 { results }', async () => {
    const home = await hubHome();
    const shown = await pop(home, ['org', 'show', ORG]);
    expect(shown.code).toBe(0);
    expect(json(shown.stdout)).toMatchObject({ name: ORG, my_role: 'owner' });

    const inst = await pop(home, ['org', 'instances', ORG]);
    expect(inst.code).toBe(0);
    expect(json(inst.stdout)).toEqual({ results: [] });

    const members = await pop(home, ['org', 'members', ORG]);
    expect(members.code).toBe(0);
    expect(json(members.stdout)).toEqual({
      results: [
        { account: 'bob', role: 'member', joined_at: '2026-12-16T00:00:00.000Z', avatar_url: null },
        { account: 'alice', role: 'admin', joined_at: '2026-12-15T00:00:00.000Z', avatar_url: null },
      ],
    });
  });

  it('invite：缺省 role member、--role admin；stderr 提示对方自行接受；--role 不合法 → 64 零请求', async () => {
    const home = await hubHome();
    const plain = await pop(home, ['org', 'invite', ORG, 'bob']);
    expect(plain.code, `stdout=${plain.stdout} stderr=${plain.stderr}`).toBe(0);
    expect(mock.orgInvites).toEqual([{ account: 'bob', role: 'member' }]);
    expect(json(plain.stdout)).toMatchObject({ id: 'inv-1', state: 'pending' });
    expect(plain.stderr).toContain('practi org invitations');
    expect(plain.stderr).toContain('practi org accept');

    const admin = await pop(home, ['org', 'invite', ORG, 'carol', '--role', 'admin']);
    expect(admin.code).toBe(0);
    expect(mock.orgInvites[1]).toEqual({ account: 'carol', role: 'admin' });

    const badRole = await pop(home, ['org', 'invite', ORG, 'dave', '--role', 'owner']);
    expect(badRole.code).toBe(64);
    expect(json(badRole.stdout).error.message).toContain('--role expects member or admin');
    const badName = await pop(home, ['org', 'invite', ORG, 'not an account!']);
    expect(badName.code).toBe(64);
    expect(json(badName.stdout).error.message).toContain('is not a valid account name');
    expect(mock.orgInvites).toHaveLength(2); // 两笔不合规都没发请求
  });

  it('withdraw / remove / leave：缺 --yes → 64 且零请求；带 --yes 的方法与路径正确', async () => {
    const home = await hubHome();
    for (const args of [
      ['org', 'withdraw', ORG, 'inv-1'],
      ['org', 'remove', ORG, 'bob'],
      ['org', 'leave', ORG],
    ]) {
      const r = await pop(home, args);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_USAGE');
      expect(body.message).toContain('re-run with --yes');
      expect(body.usage).toContain('--yes');
    }
    expect(mock.requests).toEqual([]);

    const withdraw = await pop(home, ['org', 'withdraw', ORG, 'inv-1', '--yes']);
    expect(withdraw.code).toBe(0);
    expect(json(withdraw.stdout)).toEqual({ id: 'inv-1', withdrawn: true });

    const remove = await pop(home, ['org', 'remove', ORG, 'bob', '--yes']);
    expect(remove.code).toBe(0);
    expect(json(remove.stdout)).toEqual({ account: 'bob', removed: true });

    const leave = await pop(home, ['org', 'leave', ORG, '--yes']);
    expect(leave.code).toBe(0);
    expect(json(leave.stdout)).toEqual({ org: ORG, left: true });

    const paths = mock.requests.filter((q) => q.path.includes('/invitations/') || q.path.endsWith('/members/bob') || q.path.endsWith('/leave')).map((q) => `${q.method} ${q.path}`);
    expect(paths).toEqual([`DELETE /api/v1/orgs/${ORG}/invitations/inv-1`, `DELETE /api/v1/orgs/${ORG}/members/bob`, `POST /api/v1/orgs/${ORG}/leave`]);
  });

  it('role：PATCH /api/v1/orgs/<org>/members/<account> body { role }；取值不合法 → 64', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'role', ORG, 'bob', 'admin']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ account: 'bob', role: 'admin' });

    const bad = await pop(home, ['org', 'role', ORG, 'bob', 'owner']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.message).toContain('member or admin');
  });

  it('invitations：不带参数打 /api/v1/orgs/invitations（发给本人的）；带组织打 /api/v1/orgs/<org>/invitations', async () => {
    const home = await hubHome();
    const mine = await pop(home, ['org', 'invitations']);
    expect(mine.code).toBe(0);
    expect(json(mine.stdout)).toEqual({ results: [{ id: 'inv-2', org: ORG, role: 'member', created_at: '2026-12-16T00:00:00.000Z', inviter_account: 'alice' }] });

    const sent = await pop(home, ['org', 'invitations', ORG]);
    expect(sent.code).toBe(0);
    expect(json(sent.stdout)).toEqual({ results: [{ id: 'inv-1', account: 'bob', role: 'admin', created_at: '2026-12-16T00:00:00.000Z', inviter_account: ME }] });
    expect(mock.requests.filter((q) => q.method === 'GET' && q.path.endsWith('/invitations')).map((q) => q.path)).toEqual(['/api/v1/orgs/invitations', `/api/v1/orgs/${ORG}/invitations`]);
  });

  it('accept / reject：POST /api/v1/orgs/invitations/<id>/accept|reject', async () => {
    const home = await hubHome();
    const accept = await pop(home, ['org', 'accept', 'inv-2']);
    expect(accept.code, `stdout=${accept.stdout} stderr=${accept.stderr}`).toBe(0);
    expect(json(accept.stdout)).toEqual({ id: 'inv-2', state: 'accepted' });

    const reject = await pop(home, ['org', 'reject', 'inv-2']);
    expect(reject.code).toBe(0);
    expect(json(reject.stdout)).toEqual({ id: 'inv-2', state: 'rejected' });
    expect(mock.requests.filter((q) => q.path.includes('/api/v1/orgs/invitations/')).map((q) => `${q.method} ${q.path}`)).toEqual([
      'POST /api/v1/orgs/invitations/inv-2/accept',
      'POST /api/v1/orgs/invitations/inv-2/reject',
    ]);
  });

  it('治理两个子命令（transfer/dissolve）→ E_WEB_ONLY：message/details 带组织设置页地址，零请求', async () => {
    const home = await hubHome();
    for (const args of [
      ['org', 'transfer', ORG],
      ['org', 'dissolve', ORG],
    ]) {
      const r = await pop(home, args);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(1);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_WEB_ONLY');
      expect(body.message).toContain(`${baseUrl}/o/${ORG}?tab=settings`);
      expect(body.hint).toContain(`${baseUrl}/o/${ORG}?tab=settings`);
      expect(body.details).toEqual([{ code: 'E_WEB_ONLY', message: body.message, web_url: `${baseUrl}/o/${ORG}?tab=settings` }]);
    }
    expect(mock.requests).toEqual([]);
  });

  it('rename / set：PATCH /api/v1/orgs/<org>（org:manage），不再回 E_WEB_ONLY', async () => {
    const home = await hubHome();
    const renamed = await pop(home, ['org', 'rename', ORG, 'acme-2']);
    expect(renamed.code, `stdout=${renamed.stdout} stderr=${renamed.stderr}`).toBe(0);
    const patched = await pop(home, ['org', 'set', ORG, '--bio', 'x']);
    expect(patched.code, `stdout=${patched.stdout} stderr=${patched.stderr}`).toBe(0);
    expect(mock.orgPatches.map((q) => `${q.org}: ${JSON.stringify(q.body)}`)).toEqual([`${ORG}: {"name":"acme-2"}`, `${ORG}: {"bio":"x"}`]);
  });
});

describe('org rename / set：PATCH 的请求体、本地预检与失败 hint（⑦c）', () => {
  it('set --bio：请求体恰为 { bio }；stdout 应答原样', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'set', ORG, '--bio', '一起做茶的']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.orgPatches).toEqual([{ org: ORG, body: { bio: '一起做茶的' } }]);
    expect(json(r.stdout)).toEqual({ ok: true, name: ORG, changes: { bio: true } });
  });

  it('set --permissions：大小写不敏感、去空白，归一成两布尔整组发送；stderr hint 列出允许的类', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'set', ORG, '--permissions', ' Public , ANONYMOUS ']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.orgPatches).toEqual([{ org: ORG, body: { permissions: { public: true, anonymous: true } } }]);
    expect(json(r.stdout)).toEqual({ ok: true, name: ORG, changes: { permissions: true } });
    expect(r.stderr).toContain('this organization now publishes: public, anonymous');
  });

  it('set --permissions none：两位全关发送；hint 说只留私密', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'set', ORG, '--permissions', 'none']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.orgPatches).toEqual([{ org: ORG, body: { permissions: { public: false, anonymous: false } } }]);
    expect(r.stderr).toContain('this organization now publishes nothing — its content stays private');
  });

  it('set 一个选项都不给 → 64 E_USAGE；--permissions 值不认（private 已废/别的词/空串）→ 64——都零请求', async () => {
    const home = await hubHome();
    const none = await pop(home, ['org', 'set', ORG]);
    expect(none.code).toBe(64);
    expect(json(none.stdout).error.code).toBe('E_USAGE');
    expect(json(none.stdout).error.message).toContain('at least one of --bio');

    for (const bad of ['private', 'hidden', '']) {
      const r = await pop(home, ['org', 'set', ORG, '--permissions', bad]);
      expect(r.code, bad).toBe(64);
      expect(json(r.stdout).error.code).toBe('E_USAGE');
      expect(json(r.stdout).error.message).toContain('--permissions expects');
    }
    expect(mock.requests).toEqual([]);
  });

  it('非所有者改发布权限（hub 403 E_ORG_OWNER_ONLY）→ 退出 3，hint 指去找所有者或网页设置页', async () => {
    const home = await hubHome();
    mock.patchReply = { status: 403, body: { error: 'Forbidden', code: 'E_ORG_OWNER_ONLY' } };
    const r = await pop(home, ['org', 'set', ORG, '--permissions', 'public']);
    expect(r.code, `stdout=${r.stdout}`).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_ORG_OWNER_ONLY');
    expect(body.hint).toContain("only the organization's owner");
    expect(body.hint).toContain('?tab=settings');
  });

  it('rename：请求体 { name }；stdout 应答原样；stderr hint 带旧地址与新地址', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'rename', ORG, 'tea-lab']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.orgPatches).toEqual([{ org: ORG, body: { name: 'tea-lab' } }]);
    expect(json(r.stdout)).toEqual({ ok: true, name: 'tea-lab', changes: { name: { from: ORG, to: 'tea-lab' } } });
    expect(r.stderr).toContain(`the old address /o/${ORG} now redirects to /o/tea-lab`);
  });

  it('rename 新旧同名（归一后）→ 64，零请求', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'rename', ORG, ORG]);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.message).toContain("already the organization's name");
    expect(mock.requests).toEqual([]);
  });

  it('rename 新名本地预检不过 → 64，零请求', async () => {
    const home = await hubHome();
    const r = await pop(home, ['org', 'rename', ORG, 'bad name!']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.message).toContain('is not a valid organization name');
    expect(mock.requests).toEqual([]);
  });

  it('改名撞名（hub 409 E_DUPLICATE）→ 退出 1，hint 含 already taken', async () => {
    const home = await hubHome();
    mock.patchReply = { status: 409, body: { error: 'Duplicate', code: 'E_DUPLICATE' } };
    const r = await pop(home, ['org', 'rename', ORG, 'tea-lab']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_DUPLICATE');
    expect(body.hint).toContain('already taken');
  });

  it('member 改资料被拒（hub 403 E_FORBIDDEN）→ 退出 3，hint 提到 owner 与 admin', async () => {
    const home = await hubHome();
    mock.patchReply = { status: 403, body: { error: 'Forbidden', code: 'E_FORBIDDEN' } };
    const r = await pop(home, ['org', 'set', ORG, '--bio', 'nope']);
    expect(r.code, `stdout=${r.stdout}`).toBe(3); // 403 → FORBIDDEN（退出码表既有口径，非 1）
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_FORBIDDEN');
    expect(body.hint).toContain('owners and admins');
  });
});
