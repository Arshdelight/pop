import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 没登录时读公开面（practi 1.0.1）：读命令在这台配置家从没登录过时以匿名请求发——hub 对匿名读不到的
 * 一律 404，与不存在同口径；写命令照旧先验登录（零请求、退出码 2）。盘上有身份却解析不出可用的
 * （要 --as）不降级成匿名。mock hub 按 authorization 头区分登录与匿名，并记下每个请求。
 */

const DOC1 = { type: 'action', name: 'Anonymous read first', content: 'The first revision body.' };
const DOC2 = { type: 'action', name: 'Anonymous read second', content: 'The second revision body.' };

const OWNER = 'anonowner';
const NAME = 'pub';
/** 匿名读不到的那个（模拟私密实例：hub 对匿名回 404） */
const HIDDEN = 'hidden';

interface Recorded {
  method: string;
  path: string;
  auth: string | null;
}

let server: http.Server;
let baseUrl: string;
let requests: Recorded[];

const r1 = parseDocument(DOC1).rootHash;
const r2 = parseDocument(DOC2).rootHash;

function view(name: string, authed: boolean) {
  if (name === HIDDEN && !authed) return null;
  return {
    name,
    description: 'Served to anyone' + (authed ? ' (signed in)' : ''),
    visibility: 'PRIVATE',
    refines: null,
    owner: { account: OWNER },
    branches: [{ name: 'main', head_hash: r2, is_default: true }],
    branch: 'main',
    branch_head_hash: r2,
    revisions: [
      { seq: 2, root_hash: r2, parent_hash: r1, message: 'second revision', created_at: '2026-12-19T09:00:00.000Z', status: 'PRIVATE' },
      { seq: 1, root_hash: r1, parent_hash: null, message: 'first revision', created_at: '2026-12-19T08:00:00.000Z', status: 'PRIVATE' },
    ],
    writable: authed,
    manageable: authed,
    privileged: authed,
  };
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  requests = [];
  server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? null;
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    requests.push({ method: req.method ?? '', path: p, auth });
    const authed = auth === 'Bearer mock-access';

    const rev = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && rev !== null) {
      const doc = decodeURIComponent(rev[3]!) === r1 ? DOC1 : DOC2;
      respond(res, 200, { root_hash: decodeURIComponent(rev[3]!), document: doc, status: 'PRIVATE' });
      return;
    }
    const popDoc = /^\/api\/v1\/pop\/(?!source\/)([^/]+)$/.exec(p);
    if (req.method === 'GET' && popDoc !== null) {
      const hash = decodeURIComponent(popDoc[1]!);
      const doc = hash === r1 ? DOC1 : hash === r2 ? DOC2 : null;
      if (doc === null) respond(res, 404, { code: 'E_NOT_FOUND', message: 'Document not found or not readable' });
      else respond(res, 200, { root_hash: hash, document: doc, status: 'PRIVATE' });
      return;
    }
    const source = /^\/api\/v1\/pop\/source\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && source !== null) {
      respond(res, 200, { hash: decodeURIComponent(source[1]!), source: null });
      return;
    }
    if (req.method === 'POST' && p === '/api/v1/pop/lineage/check') {
      respond(res, 200, { results: [] });
      return;
    }
    const col = /^\/api\/v1\/collections\/([^/]+)\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && col !== null) {
      respond(res, 200, { owner: { account: OWNER }, name: col[2], description: null, visibility: 'PRIVATE', items: [] });
      return;
    }
    const inst = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && inst !== null && inst[1] === OWNER) {
      const v = view(inst[2]!, authed);
      if (v === null) respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
      else respond(res, 200, v);
      return;
    }
    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
  useHubUrl(baseUrl);
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

beforeEach(() => {
  requests = [];
});

/** 没登录的配置家（空目录；环境里的 PRACTI_TOKEN 一并摘掉） */
function anonHome(): string {
  return tempDataDir();
}

/** 跑 CLI：不带 PRACTI_TOKEN（这台机器的开发环境可能设着） */
function run(home: string, args: string[]) {
  return pop(home, args, { env: { PRACTI_TOKEN: undefined } });
}

/** 登录了的配置家（accounts/<名>.json，按凭据文件的 oauth 形） */
function identity(home: string, username: string, accessToken = 'mock-access'): void {
  fs.mkdirSync(path.join(home, 'accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'accounts', `${username}.json`),
    JSON.stringify({
      schema: 1,
      kind: 'oauth',
      username,
      hub: baseUrl,
      client_id: 'mock-client',
      resource: `${baseUrl}/cli`,
      scope: 'practice:read practice:write',
      client_name: 'practi cli',
      access_token: accessToken,
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
}

const anonymous = (): Recorded[] => requests;
const allAnonymous = (): boolean => requests.length > 0 && requests.every((r) => r.auth === null);

describe('没登录时读公开面（匿名请求）', () => {
  it('show <owner>/<name>：不带凭据、退出 0，读到的是头版本', async () => {
    const home = anonHome();
    const out = await run(home, ['show', `${OWNER}/${NAME}`]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    expect((json(out.stdout) as { hash: string }).hash).toBe(r2);
    expect(anonymous().some((r) => r.path === `/api/v1/instances/${OWNER}/${NAME}`)).toBe(true);
    expect(allAnonymous()).toBe(true);
  });

  it('log 与 pull：匿名读得到，pull 落下工作稿', async () => {
    const home = anonHome();
    const log = await run(home, ['log', `${OWNER}/${NAME}`]);
    expect(log.code, `stderr=${log.stderr}`).toBe(0);
    const pulled = await run(home, ['pull', `${OWNER}/${NAME}`]);
    expect(pulled.code, `stderr=${pulled.stderr}`).toBe(0);
    const file = json(pulled.stdout).path as string;
    expect(fs.existsSync(file)).toBe(true);
    expect(allAnonymous()).toBe(true);
  });

  it('按哈希读与出处：show <哈希>、pull <哈希>、source <哈希>', async () => {
    const home = anonHome();
    for (const args of [['show', r1], ['source', r1], ['pull', r2, 'byhash']]) {
      const out = await run(home, args);
      expect(out.code, `${args[0]}: stderr=${out.stderr} stdout=${out.stdout}`).toBe(0);
    }
    expect(allAnonymous()).toBe(true);
  });

  it('branch <ref>（清单）与 collection show <owner>/<名>：匿名读得到', async () => {
    const home = anonHome();
    const branches = await run(home, ['branch', `${OWNER}/${NAME}`]);
    expect(branches.code, `stderr=${branches.stderr}`).toBe(0);
    const col = await run(home, ['collection', 'show', `${OWNER}/col`]);
    expect(col.code, `stderr=${col.stderr} stdout=${col.stdout}`).toBe(0);
    expect(allAnonymous()).toBe(true);
  });

  it('匿名读不到的（hub 回 404）：退出 1、E_INSTANCE_NOT_FOUND，提示里叫人先登录', async () => {
    const home = anonHome();
    const out = await run(home, ['show', `${OWNER}/${HIDDEN}`]);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error as { code: string; hint?: string };
    expect(err.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(err.hint).toContain('practi login');
  });
});

describe('没登录时写命令照旧先拦（零请求、退出码 2）', () => {
  it('push：稿子在、人没登录 → E_NOT_LOGGED_IN，一个请求都不发', async () => {
    const home = anonHome();
    const made = await run(home, ['new', 'd']);
    expect(made.code, `stderr=${made.stderr}`).toBe(0);
    const out = await run(home, ['push', 'd']);
    expect(out.code).toBe(2);
    expect((json(out.stdout).error as { code: string }).code).toBe('E_NOT_LOGGED_IN');
    expect(requests).toEqual([]);
  });

  it('branch 建支／删支、history、collection add：E_NOT_LOGGED_IN，零请求', async () => {
    const home = anonHome();
    for (const args of [
      ['branch', `${OWNER}/${NAME}`, 'dev'],
      ['branch', '-d', `${OWNER}/${NAME}`, 'dev'],
      ['history', 'reword', `${OWNER}/${NAME}`, '1', '-m', 'x'],
      ['collection', 'add', `${OWNER}/col`, `${OWNER}/${NAME}`],
    ]) {
      requests = [];
      const out = await run(home, args);
      expect(out.code, `${args.slice(0, 2).join(' ')}: stdout=${out.stdout}`).toBe(2);
      expect((json(out.stdout).error as { code: string }).code).toBe('E_NOT_LOGGED_IN');
      expect(requests, `${args.slice(0, 2).join(' ')} 不该发请求`).toEqual([]);
    }
  });
});

describe('盘上有身份时不降级成匿名', () => {
  it('登录了：读请求带着凭据（私密面读得到）', async () => {
    const home = tempDataDir();
    identity(home, OWNER);
    const out = await run(home, ['show', `${OWNER}/${HIDDEN}`]);
    expect(out.code, `stderr=${out.stderr}`).toBe(0);
    expect(requests.every((r) => r.auth === 'Bearer mock-access')).toBe(true);
  });

  it('盘上有两个身份却没有当前身份：报 --as 的提示，不悄悄换成匿名', async () => {
    const home = tempDataDir();
    identity(home, 'alice');
    identity(home, 'bob');
    const out = await run(home, ['show', `${OWNER}/${NAME}`]);
    expect(out.code).toBe(2);
    const err = json(out.stdout).error as { code: string; hint?: string };
    expect(err.code).toBe('E_NOT_LOGGED_IN');
    expect(err.hint).toContain('--as');
    expect(requests).toEqual([]);
  });

  it('--as 点了不存在的名字：照旧报未登录，不降级', async () => {
    const home = anonHome();
    const out = await run(home, ['show', `${OWNER}/${NAME}`, '--as', 'ghost']);
    expect(out.code).toBe(2);
    expect(requests).toEqual([]);
  });
});
