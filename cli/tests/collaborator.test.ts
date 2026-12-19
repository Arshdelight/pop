import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 协作者（2026-12-16 组织席位）：`practi collaborator` 的请求方法、路径、请求体与输出形状。
 * 本地 mock hub 打桩，凭据直写配置家——与 org.test.ts 同构。
 */

const ME = 'tester';
const ORG = 'acme';

type Row = Record<string, unknown>;

interface MockState {
  /** POST collaborators 的请求体（按序） */
  invites: Row[];
  /** 全部请求（方法、路径、body）——方法与路径、「零请求」断言用 */
  requests: { method: string; path: string; body?: unknown }[];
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
  mock = { invites: [], requests: [] };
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
    mock.requests.push({ method: req.method ?? '', path: p, body });
    if (!authed) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me') {
      respond(res, 200, { username: ME });
      return;
    }
    const listMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/collaborators$/.exec(p);
    if (listMatch && req.method === 'GET') {
      respond(res, 200, [
        { account: 'bob', role: 'editor', created_at: '2026-12-16T00:00:00.000Z' },
        { account: 'carol', role: 'viewer', created_at: '2026-12-15T00:00:00.000Z' },
      ]);
      return;
    }
    if (listMatch && req.method === 'POST') {
      mock.invites.push(body);
      respond(res, 201, { id: 'col-inv-1', account: body.account, role: body.role, state: 'pending', reopened: false });
      return;
    }
    const memberMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)$/.exec(p);
    if (memberMatch && req.method === 'PATCH') {
      respond(res, 200, { id: 'col-inv-1', account: decodeURIComponent(memberMatch[3]!), role: body.role, state: 'pending', reopened: true });
      return;
    }
    if (memberMatch && req.method === 'DELETE') {
      respond(res, 200, { account: decodeURIComponent(memberMatch[3]!), removed: true });
      return;
    }
    if (p === '/api/v1/instances/invitations' && req.method === 'GET') {
      respond(res, 200, {
        results: [
          { id: 'col-inv-2', owner: 'alice', name: 'deploy', ref: 'alice/deploy', owner_kind: 'profile', role: 'editor', created_at: '2026-12-16T00:00:00.000Z', inviter_account: 'alice' },
          { id: 'col-inv-3', owner: ORG, name: 'ops', ref: `${ORG}/ops`, owner_kind: 'org', role: 'viewer', created_at: '2026-12-16T01:00:00.000Z', inviter_account: 'alice' },
        ],
      });
      return;
    }
    const answerMatch = /^\/api\/v1\/instances\/invitations\/([^/]+)\/(accept|reject)$/.exec(p);
    if (answerMatch && req.method === 'POST') {
      respond(res, 200, { id: decodeURIComponent(answerMatch[1]!), state: answerMatch[2] === 'accept' ? 'accepted' : 'rejected' });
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

/** mock hub + 已登录凭据（scope 全给了，practice:write 在内）的配置家 */
async function hubHome(): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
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
  return dir;
}

describe('collaborator 命令组', () => {
  it('list：hub 的数组包成 { results }，GET 路径正确', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collaborator', 'list', 'alice/deploy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      results: [
        { account: 'bob', role: 'editor', created_at: '2026-12-16T00:00:00.000Z' },
        { account: 'carol', role: 'viewer', created_at: '2026-12-15T00:00:00.000Z' },
      ],
    });
    expect(mock.requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/instances/alice/deploy/collaborators' });
  });

  it('invite：POST 请求体带账号与角色，缺省 viewer、--role editor；stderr 提示对方自行接受', async () => {
    const home = await hubHome();
    const plain = await pop(home, ['collaborator', 'invite', 'alice/deploy', 'bob']);
    expect(plain.code, `stdout=${plain.stdout} stderr=${plain.stderr}`).toBe(0);
    expect(mock.invites).toEqual([{ account: 'bob', role: 'viewer' }]);
    expect(json(plain.stdout)).toMatchObject({ id: 'col-inv-1', state: 'pending' });
    expect(plain.stderr).toContain('practi collaborator invitations');
    expect(plain.stderr).toContain('practi collaborator accept');

    const editor = await pop(home, ['collaborator', 'invite', 'alice/deploy', 'carol', '--role', 'editor']);
    expect(editor.code).toBe(0);
    expect(mock.invites[1]).toEqual({ account: 'carol', role: 'editor' });
    expect(mock.requests[1]).toMatchObject({ method: 'POST', path: '/api/v1/instances/alice/deploy/collaborators' });
  });

  it('role：PATCH …/collaborators/<account>，body { role }；取值不合法 → 64', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collaborator', 'role', 'alice/deploy', 'bob', 'editor']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ id: 'col-inv-1', account: 'bob', role: 'editor', state: 'pending', reopened: true });
    expect(mock.requests[0]).toMatchObject({ method: 'PATCH', path: '/api/v1/instances/alice/deploy/collaborators/bob' });

    const bad = await pop(home, ['collaborator', 'role', 'alice/deploy', 'bob', 'admin']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.message).toContain('viewer or editor');
  });

  it('remove：缺 --yes → 64 且零请求；带 --yes 的方法与路径正确', async () => {
    const home = await hubHome();
    const noYes = await pop(home, ['collaborator', 'remove', 'alice/deploy', 'bob']);
    expect(noYes.code).toBe(64);
    const body = json(noYes.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain('their access ends');
    expect(body.message).toContain('re-run with --yes');
    expect(body.usage).toBe('practi collaborator remove alice/deploy bob --yes');
    expect(mock.requests).toEqual([]);

    const r = await pop(home, ['collaborator', 'remove', 'alice/deploy', 'bob', '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ account: 'bob', removed: true });
    expect(mock.requests[0]).toMatchObject({ method: 'DELETE', path: '/api/v1/instances/alice/deploy/collaborators/bob' });
  });

  it('invitations：GET /api/v1/instances/invitations 原样', async () => {
    const home = await hubHome();
    const r = await pop(home, ['collaborator', 'invitations']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      results: [
        { id: 'col-inv-2', owner: 'alice', name: 'deploy', ref: 'alice/deploy', owner_kind: 'profile', role: 'editor', created_at: '2026-12-16T00:00:00.000Z', inviter_account: 'alice' },
        { id: 'col-inv-3', owner: ORG, name: 'ops', ref: `${ORG}/ops`, owner_kind: 'org', role: 'viewer', created_at: '2026-12-16T01:00:00.000Z', inviter_account: 'alice' },
      ],
    });
  });

  it('accept / reject：POST /api/v1/instances/invitations/<id>/accept|reject', async () => {
    const home = await hubHome();
    const accept = await pop(home, ['collaborator', 'accept', 'col-inv-2']);
    expect(accept.code, `stdout=${accept.stdout} stderr=${accept.stderr}`).toBe(0);
    expect(json(accept.stdout)).toEqual({ id: 'col-inv-2', state: 'accepted' });

    const reject = await pop(home, ['collaborator', 'reject', 'col-inv-2']);
    expect(reject.code).toBe(0);
    expect(json(reject.stdout)).toEqual({ id: 'col-inv-2', state: 'rejected' });
    expect(mock.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      'POST /api/v1/instances/invitations/col-inv-2/accept',
      'POST /api/v1/instances/invitations/col-inv-2/reject',
    ]);
  });

  it('位置参数多一段（invite 的角色写成第三段等）→ 64 E_USAGE、零请求（2026-12-17 发版前审查）', async () => {
    const home = await hubHome();
    const before = mock.requests.length;
    for (const [args, message, usage] of [
      [['collaborator', 'invite', 'alice/deploy', 'bob', 'editor'], 'expected at most 2 positional arguments, got 3', 'practi collaborator invite <ref> <account> [--role viewer|editor]'],
      [['collaborator', 'role', 'alice/deploy', 'bob', 'editor', 'x'], 'expected at most 3 positional arguments, got 4', 'practi collaborator role <ref> <account> <viewer|editor>'],
      [['collaborator', 'invitations', 'x'], 'expected exactly 0 positional arguments, got 1', 'practi collaborator invitations'],
    ] as const) {
      const r = await pop(home, [...args]);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_USAGE');
      expect(body.message).toContain(message);
      expect(body.usage).toBe(usage);
    }
    expect(mock.requests.length).toBe(before);
    expect(mock.invites).toEqual([]); // 原先第三段被忽略，会按默认 viewer 把邀请发出去
  });

  it('本地预检：地址不是实名两段（三段、@branch）→ 64；账号名不合规 → 64；都零请求', async () => {
    const home = await hubHome();
    for (const args of [
      ['collaborator', 'list', 'p/q/r'],
      ['collaborator', 'list', 'anonymous/x/1'],
      ['collaborator', 'list', 'alice/deploy@dev'],
      ['collaborator', 'invite', 'alice/deploy', 'not an account!'],
      ['collaborator', 'invite', 'alice/deploy', 'bob', '--role', 'owner'],
    ]) {
      const r = await pop(home, args);
      expect(r.code, `${args.join(' ')}: stdout=${r.stdout}`).toBe(64);
      expect(json(r.stdout).error.code).toBe('E_USAGE');
    }
    expect(mock.requests).toEqual([]);
  });

  it('裸 <name>＝我自己的实例：四个子命令的路径 owner 都是登录账号（/api/auth/me 补全）', async () => {
    const home = await hubHome();
    // 每条命令先打 /api/auth/me（补全 owner）再发实例请求——过滤掉 me 只看业务请求
    const hubRequests = () => mock.requests.filter((q) => q.path !== '/api/auth/me');
    const listed = await pop(home, ['collaborator', 'list', 'deploy']);
    expect(listed.code, `stdout=${listed.stdout} stderr=${listed.stderr}`).toBe(0);
    expect(hubRequests()[0]).toMatchObject({ method: 'GET', path: `/api/v1/instances/${ME}/deploy/collaborators` });

    const invited = await pop(home, ['collaborator', 'invite', 'deploy', 'bob']);
    expect(invited.code).toBe(0);
    expect(mock.invites.at(-1)).toEqual({ account: 'bob', role: 'viewer' });
    expect(hubRequests().at(-1)).toMatchObject({ method: 'POST', path: `/api/v1/instances/${ME}/deploy/collaborators` });

    const role = await pop(home, ['collaborator', 'role', 'deploy', 'bob', 'editor']);
    expect(role.code).toBe(0);
    expect(hubRequests().at(-1)).toMatchObject({ method: 'PATCH', path: `/api/v1/instances/${ME}/deploy/collaborators/bob` });

    const removed = await pop(home, ['collaborator', 'remove', 'deploy', 'bob', '--yes']);
    expect(removed.code).toBe(0);
    expect(json(removed.stdout)).toEqual({ account: 'bob', removed: true });
    expect(hubRequests().at(-1)).toMatchObject({ method: 'DELETE', path: `/api/v1/instances/${ME}/deploy/collaborators/bob` });
  });
});
