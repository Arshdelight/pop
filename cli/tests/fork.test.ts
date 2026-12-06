import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * fork 与 set 的镜像/讨论开关（mock hub 集成，2026-11-29）：
 * - `fork <owner>/<name> [--name n] [--private] [--mirror] [--clone [--dir]]`：
 *   POST /api/v1/instances/{o}/{n}/forks——四种错误码（E_FORK_SELF / 404 不区分 /
 *   E_NOTHING_TO_FORK / E_DUPLICATE）与缺省规则（名字沿用上游、可见性跟随上游）照 hub 侧事实
 * - `set <owner>/<name> --mirror on|off --issues on|off`：PATCH 的四个镜像错误码
 *   （E_MIRROR_NOT_FORK / E_MIRROR_MODIFIED / E_MIRROR_UPSTREAM_UNAVAILABLE / E_MIRROR_READ_ONLY）
 * 本地 mock 打桩六个端点（GET me、GET instances 列表、POST forks、GET/PATCH 实例视图、
 * GET 修订），凭据直写配置家——与 discover.test.ts / direct-write.test.ts 同构。
 * 全部走 127.0.0.1，不碰真实网络。
 */

const ME = 'tester';

const UPSTREAM_DOC = { type: 'action', name: 'Deploy guide', content: 'How to deploy.', outputs: [{ name: 'deployed', spec: 'exists' }] };
const UPSTREAM_ROOT = parseDocument(UPSTREAM_DOC).rootHash;

interface MockInstance {
  name: string;
  owner: string;
  visibility: string;
  isFork: boolean;
  forkedFrom: { owner: string; name: string } | null;
  mirror: boolean;
  issuesEnabled: boolean;
  /** 有没有自己的版本（fork 初生 false——没改过的 fork 才能开镜像） */
  hasOwnVersions: boolean;
  /** 上游此刻可用（E_MIRROR_UPSTREAM_UNAVAILABLE 判定） */
  upstreamAvailable: boolean;
  /** 当前支历史 tip 在先（视图/克隆支撑用） */
  chain: { seq: number; root_hash: string; parent_hash: string | null; message: string }[];
}

function newInstance(opts: Partial<MockInstance> & { name: string; owner: string }): MockInstance {
  return {
    visibility: 'PUBLIC',
    isFork: false,
    forkedFrom: null,
    mirror: false,
    issuesEnabled: true,
    hasOwnVersions: true,
    upstreamAvailable: true,
    chain: [],
    ...opts,
  };
}

let server: http.Server;
let baseUrl: string;

/* ── mock 状态（每个测试 resetHub 重置） ── */
let instances: Map<string, MockInstance>;
let docs: Map<string, unknown>;
let forkPosts: { owner: string; name: string; body: Record<string, unknown> }[];
let patches: { owner: string; name: string; body: Record<string, unknown> }[];
/** 收到的全部请求（方法、路径、body）——「零请求」断言用 */
let requests: { method: string; path: string; body?: unknown }[];
/** 一次性失败：下一次 GET 修订回 404（fork --clone 的失败路径用） */
let failNextRevisionGet: boolean;
/** 一次性失败：下一次带 description 的 PATCH 回 E_CONTENT_REJECTED（set 分两步、第二步失败用） */
let rejectDescriptions: boolean;

function resetHub(): void {
  instances = new Map();
  docs = new Map([[UPSTREAM_ROOT, UPSTREAM_DOC]]);
  forkPosts = [];
  patches = [];
  requests = [];
  failNextRevisionGet = false;
  rejectDescriptions = false;
}

function seedUpstream(opts: Partial<MockInstance> & { name?: string; owner?: string } = {}): MockInstance {
  const inst = newInstance({
    name: opts.name ?? 'deploy',
    owner: opts.owner ?? 'alice',
    chain: opts.chain ?? [{ seq: 1, root_hash: UPSTREAM_ROOT, parent_hash: null, message: 'first' }],
  });
  if (opts.visibility !== undefined) inst.visibility = opts.visibility;
  if (opts.hasOwnVersions !== undefined) inst.hasOwnVersions = opts.hasOwnVersions;
  if (opts.upstreamAvailable !== undefined) inst.upstreamAvailable = opts.upstreamAvailable;
  if (opts.mirror !== undefined) inst.mirror = opts.mirror;
  instances.set(`${inst.owner}/${inst.name}`, inst);
  return inst;
}

/** 我名下的一个 fork 实例（初生：没有自己的版本，可开镜像） */
function seedMyFork(name: string, opts: Partial<MockInstance> = {}): MockInstance {
  const inst = newInstance({
    name,
    owner: ME,
    isFork: true,
    forkedFrom: { owner: 'alice', name: 'deploy' },
    hasOwnVersions: false,
  });
  if (opts.mirror !== undefined) inst.mirror = opts.mirror;
  if (opts.hasOwnVersions !== undefined) inst.hasOwnVersions = opts.hasOwnVersions;
  if (opts.upstreamAvailable !== undefined) inst.upstreamAvailable = opts.upstreamAvailable;
  instances.set(`${ME}/${name}`, inst);
  return inst;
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

beforeAll(async () => {
  resetHub();
  const port = await freePort();
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    let body: Record<string, unknown> = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    requests.push({ method: req.method ?? '', path: p, body });
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me' && req.method === 'GET') {
      respond(res, 200, { username: ME });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'GET') {
      const rows = [...instances.values()]
        .filter((i) => i.owner === ME)
        .map((i) => ({
          id: `id-${i.name}`,
          name: i.name,
          owner_account: i.owner,
          description: null,
          visibility: i.visibility,
          head_name: null,
          head_content: null,
          revision_count: i.chain.length,
          updated_at: '2026-11-29T00:00:00.000Z',
          is_fork: i.isFork,
          forked_from: i.forkedFrom,
          mirror_on: i.mirror,
        }));
      respond(res, 200, { results: rows });
      return;
    }
    const forkMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+?)(?:\/(\d+))?\/forks$/.exec(p);
    if (forkMatch && req.method === 'POST') {
      const owner = decodeURIComponent(forkMatch[1]);
      const name = decodeURIComponent(forkMatch[2]);
      const seq = forkMatch[3] !== undefined ? Number(forkMatch[3]) : undefined;
      forkPosts.push({ owner, name, body });
      // 上游不存在、或是他人的私密实例 → 同一个 404（不区分）；存在性判定先于「是不是自己的」
      const upstream = instances.get(`${owner}/${name}`);
      if (!upstream || (upstream.visibility === 'PRIVATE' && upstream.owner !== ME)) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      // fork 自己的实例 → 422
      if (owner === ME) {
        respond(res, 422, { code: 'E_FORK_SELF', message: `${owner}/${name} is already yours` });
        return;
      }
      // 上游没有任何公开版本
      if (upstream.chain.length === 0 || !upstream.hasOwnVersions) {
        respond(res, 422, { code: 'E_NOTHING_TO_FORK', message: 'nothing public to fork yet' });
        return;
      }
      // 我名下已有同名实例
      const createdName = typeof body.name === 'string' && body.name !== '' ? body.name : upstream.name;
      if (instances.has(`${ME}/${createdName}`)) {
        respond(res, 409, { code: 'E_DUPLICATE', message: `an instance named "${createdName}" already exists under ${ME}` });
        return;
      }
      const mirror = body.mirror === true;
      const created = newInstance({
        name: createdName,
        owner: ME,
        visibility: typeof body.visibility === 'string' ? body.visibility : upstream.visibility,
        isFork: true,
        forkedFrom: { owner: upstream.owner, name: upstream.name },
        mirror,
        hasOwnVersions: false, // fork 初生没有自己的版本
        chain: mirror ? [] : upstream.chain.map((c) => ({ ...c })), // 镜像不存自己的版本
      });
      instances.set(`${ME}/${createdName}`, created);
      respond(res, 201, {
        id: `id-${createdName}`,
        name: createdName,
        visibility: created.visibility,
        owner: ME,
        forked_from: {
          owner: upstream.owner,
          name: upstream.name,
          ref: seq !== undefined ? `anonymous/${upstream.name}/${seq}` : `${upstream.owner}/${upstream.name}`,
        },
        mirror,
      });
      return;
    }
    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (instMatch) {
      const owner = decodeURIComponent(instMatch[1]);
      const name = decodeURIComponent(instMatch[2]);
      const inst = instances.get(`${owner}/${name}`);
      if (req.method === 'PATCH') {
        patches.push({ owner, name, body });
        if (!inst) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        // 镜像开（true）才做 fork 资格三连校验；off 无害
        if (body.mirror === true) {
          if (!inst.isFork) {
            respond(res, 409, { code: 'E_MIRROR_NOT_FORK', message: 'only a fork can mirror its upstream' });
            return;
          }
          if (inst.hasOwnVersions) {
            respond(res, 409, { code: 'E_MIRROR_MODIFIED', message: 'the fork has versions of its own' });
            return;
          }
          if (!inst.upstreamAvailable) {
            respond(res, 409, { code: 'E_MIRROR_UPSTREAM_UNAVAILABLE', message: 'the upstream is unavailable' });
            return;
          }
        }
        // 镜像开着时 description/refines 只读——hub 先按「此刻还是镜像」判，之后才处理开关，
        // 所以同一个请求里带 mirror:false 也照拒（CLI 因此把关镜像拆成单独一步）
        if (inst.mirror && ('description' in body || 'refines' in body)) {
          respond(res, 409, { code: 'E_MIRROR_READ_ONLY', message: 'a mirror follows the upstream' });
          return;
        }
        if (rejectDescriptions && 'description' in body) {
          rejectDescriptions = false;
          respond(res, 422, { code: 'E_CONTENT_REJECTED', message: 'description rejected by content review' });
          return;
        }
        if ('mirror' in body) inst.mirror = body.mirror === true;
        if ('issues_enabled' in body) inst.issuesEnabled = body.issues_enabled === true;
        respond(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET') {
        if (!inst) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const head = inst.chain[0]?.root_hash ?? null;
        respond(res, 200, {
          name: inst.name,
          description: null,
          visibility: inst.visibility,
          refines: null,
          owner: { account: inst.owner },
          branches: [{ name: 'main', head_hash: head, is_default: true }],
          branch: 'main',
          branch_head_hash: head,
          revisions: inst.chain.map((c) => ({ ...c, created_at: '2026-11-29T00:00:00.000Z', status: inst.visibility })),
          fork: inst.isFork
            ? {
                upstream_available: inst.upstreamAvailable,
                upstream: inst.forkedFrom,
                mirror_on: inst.mirror,
                upstream_lost: !inst.upstreamAvailable,
                can_mirror: !inst.hasOwnVersions,
              }
            : null,
          issues_enabled: inst.issuesEnabled,
        });
        return;
      }
    }
    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (revMatch && req.method === 'GET') {
      const hash = decodeURIComponent(revMatch[3]);
      const doc = docs.get(hash);
      if (failNextRevisionGet || doc === undefined) {
        failNextRevisionGet = false;
        respond(res, 404, { error: 'not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, { document: doc, status: 'PUBLIC' });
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

describe('practi fork：POST /forks 的请求体与输出', () => {
  it('裸 fork：body={}；forked 行 + next 行指向 practi clone', async () => {
    resetHub();
    seedUpstream();
    const home = await hubHome();
    const r = await pop(home, ['fork', 'alice/deploy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(forkPosts).toHaveLength(1);
    expect(forkPosts[0]!.owner).toBe('alice');
    expect(forkPosts[0]!.name).toBe('deploy');
    expect(forkPosts[0]!.body).toEqual({});
    expect(r.stdout).toContain('forked:  alice/deploy → tester/deploy  (public)');
    expect(r.stdout).toMatch(/forked:[^\n]*\nnext:    get a local folder with `practi clone deploy`/);
  });

  it('--name my-deploy --private：body 带 name 与 visibility；输出 private 可见性', async () => {
    resetHub();
    seedUpstream();
    const home = await hubHome();
    const r = await pop(home, ['fork', 'alice/deploy', '--name', 'my-deploy', '--private']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(forkPosts[0]!.body).toEqual({ name: 'my-deploy', visibility: 'PRIVATE' });
    expect(r.stdout).toContain('forked:  alice/deploy → tester/my-deploy  (private)');
  });

  it('--mirror：body 带 mirror=true；forked 行带 mirror 说明，next 行指 practi set --mirror off', async () => {
    resetHub();
    seedUpstream();
    const home = await hubHome();
    const r = await pop(home, ['fork', 'alice/deploy', '--mirror']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(forkPosts[0]!.body).toEqual({ mirror: true });
    expect(r.stdout).toContain("(public, mirror — follows alice/deploy's public versions)");
    expect(r.stdout).toContain('`practi set tester/deploy --mirror off`');
  });

  it('只给 <name> 或带 @branch：退出 1、对应 error + usage，mock 零请求', async () => {
    resetHub();
    seedUpstream();
    const home = await hubHome();
    const bare = await pop(home, ['fork', 'deploy']);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain("error: a fork copies someone else's practice — give its full address: `practi fork <owner>/<name>`");
    expect(bare.stderr).toContain('usage: practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone [--dir <path>]]');

    const branchy = await pop(home, ['fork', 'alice/deploy@main']);
    expect(branchy.code).toBe(1);
    expect(branchy.stderr).toContain("error: a fork takes the practice's default branch — drop the @branch part");
    expect(branchy.stderr).toContain('usage: practi fork');

    expect(requests).toEqual([]);
  });

  it('E_DUPLICATE / E_FORK_SELF / E_NOTHING_TO_FORK 各给规格里的三句；404 原样透传不提 private', async () => {
    resetHub();
    seedUpstream();
    instances.set(`${ME}/deploy`, newInstance({ name: 'deploy', owner: ME })); // 我名下已有同名
    const home = await hubHome();
    const dup = await pop(home, ['fork', 'alice/deploy']);
    expect(dup.code).toBe(1);
    expect(dup.stderr).toContain('error: you already have a practice named "deploy" — pick another with `--name <new-name>`');

    const self = await pop(home, ['fork', 'tester/deploy']);
    expect(self.code).toBe(1);
    expect(self.stderr).toContain("error: tester/deploy is already under your account — a fork copies someone else's practice");

    seedUpstream({ name: 'empty', owner: 'alice', chain: [], hasOwnVersions: false });
    const nothing = await pop(home, ['fork', 'alice/empty']);
    expect(nothing.code).toBe(1);
    expect(nothing.stderr).toContain('error: alice/empty has no public version to fork yet');

    const missing = await pop(home, ['fork', 'alice/missing']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('hub returned HTTP 404 (E_INSTANCE_NOT_FOUND)');
    expect(missing.stderr).not.toMatch(/private/);
  });

  it('未登录：退出 2，JSON 错误 E_NOT_LOGGED_IN（身份解析在联网之前）', async () => {
    resetHub();
    seedUpstream();
    const anon = await hubHome(true);
    const r = await pop(anon, ['fork', 'alice/deploy']);
    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(json(r.stdout).error.message).toMatch(/not logged in/);
  });

  it('fork 匿名上游（三段地址）：请求路径三段、forked 行用 forked_from.ref 的匿名 ref', async () => {
    resetHub();
    seedUpstream({ name: 'origin', owner: 'anonymous' });
    const home = await hubHome();
    const r = await pop(home, ['fork', 'anonymous/origin/2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(forkPosts).toHaveLength(1);
    expect(forkPosts[0]!.owner).toBe('anonymous');
    expect(forkPosts[0]!.name).toBe('origin');
    expect(r.stdout).toContain('forked:  anonymous/origin/2 → tester/origin  (public)');
    expect(r.stdout).toContain('`practi clone origin`');
  });
});

describe('practi fork --clone：fork 完顺手克隆', () => {
  it('克隆成功：forked 行之后紧跟 cloned 行', async () => {
    resetHub();
    seedUpstream();
    const home = await hubHome();
    const dir = path.join(tempDataDir(), 'deploy');
    const r = await pop(home, ['fork', 'alice/deploy', '--clone', '--dir', dir]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('forked:  alice/deploy → tester/deploy  (public)');
    expect(r.stdout).toMatch(/cloned:  tester\/deploy → /);
    expect(r.stdout.indexOf('forked:')).toBeLessThan(r.stdout.indexOf('cloned:'));
  });

  it('克隆失败（修订接口 404）：stderr 提示 fork 还在 hub 上可稍后再 clone，退出非 0', async () => {
    resetHub();
    seedUpstream();
    failNextRevisionGet = true;
    const home = await hubHome();
    const dir = path.join(tempDataDir(), 'deploy');
    const r = await pop(home, ['fork', 'alice/deploy', '--clone', '--dir', dir]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('note: the fork tester/deploy exists on the hub');
    expect(r.stderr).toContain('`practi clone deploy`');
  });
});

describe('practi set --mirror/--issues：PATCH 请求体与输出', () => {
  function seedSetFixtures(): void {
    seedUpstream();
    seedMyFork('foo'); // 没改过的 fork：镜像开关都可通过
    instances.set(`${ME}/plain`, newInstance({ name: 'plain', owner: ME })); // 非 fork
    seedMyFork('ownver', { hasOwnVersions: true }); // fork 已有自己的版本
    seedMyFork('lostup', { upstreamAvailable: false }); // 上游不可用
    seedMyFork('mir', { mirror: true }); // 镜像开着
  }

  it('--mirror on / off、--issues on：PATCH body 恰为对应字段；changed 行照打', async () => {
    resetHub();
    seedSetFixtures();
    const home = await hubHome();
    const on = await pop(home, ['set', 'tester/foo', '--mirror', 'on']);
    expect(on.code, `stdout=${on.stdout} stderr=${on.stderr}`).toBe(0);
    expect(patches[0]!.body).toEqual({ mirror: true });
    expect(on.stdout).toContain('updated tester/foo');
    expect(on.stdout).toContain('  mirror → on');

    const off = await pop(home, ['set', 'tester/foo', '--mirror', 'off']);
    expect(off.code).toBe(0);
    expect(patches[1]!.body).toEqual({ mirror: false });
    expect(off.stdout).toContain('  mirror → off');

    const issues = await pop(home, ['set', 'tester/foo', '--issues', 'on']);
    expect(issues.code).toBe(0);
    expect(patches[2]!.body).toEqual({ issues_enabled: true });
    expect(issues.stdout).toContain('  issues → on');

    // 镜像开着的实例：关镜像与改描述不能塞进同一个请求（hub 先按「还是镜像」拒描述改动），
    // CLI 拆成两步——先关，再改
    const combo = await pop(home, ['set', 'tester/mir', '--mirror', 'off', '--description', 'x']);
    expect(combo.code, `stdout=${combo.stdout} stderr=${combo.stderr}`).toBe(0);
    expect(patches.slice(-2).map((q) => q.body)).toEqual([{ mirror: false }, { description: 'x' }]);
    expect(combo.stdout).toContain('  mirror → off');
    expect(combo.stdout).toContain('  description → x');
  });

  it('分两步时第二步失败：说明镜像已关、其余改动没生效，退出 1', async () => {
    resetHub();
    seedSetFixtures();
    const home = await hubHome();
    rejectDescriptions = true;
    const r = await pop(home, ['set', 'tester/mir', '--mirror', 'off', '--description', 'x']);
    expect(r.code).toBe(1);
    expect(patches.slice(-2).map((q) => q.body)).toEqual([{ mirror: false }, { description: 'x' }]);
    // hub 错误走统一错误出口（4b-1：stdout JSON）；set 自己打的 note 仍在 stderr
    expect(json(r.stdout).error.message).toContain('hub returned HTTP 422 (E_CONTENT_REJECTED)');
    expect(r.stderr).toContain('note: tester/mir is no longer mirroring; the other changes were not applied');
    expect(r.stdout).not.toContain('updated');
    expect(instances.get(`${ME}/mir`)!.mirror).toBe(false); // 第一步确实生效了
  });

  it('--mirror maybe：退出 1、error 提 on or off，零请求', async () => {
    resetHub();
    seedSetFixtures();
    const home = await hubHome();
    const before = patches.length;
    const r = await pop(home, ['set', 'tester/foo', '--mirror', 'maybe']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('error: --mirror expects on or off');
    expect(patches).toHaveLength(before);
    expect(requests.filter((q) => q.method === 'PATCH')).toHaveLength(0);
  });

  it('四个镜像错误码各给规格里的四句', async () => {
    resetHub();
    seedSetFixtures();
    const home = await hubHome();
    const notFork = await pop(home, ['set', 'tester/plain', '--mirror', 'on']);
    expect(notFork.code).toBe(1);
    expect(notFork.stderr).toContain('error: only a fork can mirror its upstream — make one with `practi fork <upstream> --mirror`');

    const modified = await pop(home, ['set', 'tester/ownver', '--mirror', 'on']);
    expect(modified.code).toBe(1);
    expect(modified.stderr).toContain(
      'error: tester/ownver has versions of its own and cannot mirror — a mirror takes no versions of its own'
    );

    const unavailable = await pop(home, ['set', 'tester/lostup', '--mirror', 'on']);
    expect(unavailable.code).toBe(1);
    expect(unavailable.stderr).toContain(
      'error: the upstream practice is not available right now — mirroring can be turned on once it is'
    );

    const readOnly = await pop(home, ['set', 'tester/mir', '--description', 'x']);
    expect(readOnly.code).toBe(1);
    expect(readOnly.stderr).toContain(
      'error: tester/mir is mirroring — description and refines follow the upstream; stop mirroring first with `practi set tester/mir --mirror off`'
    );
  });
});
