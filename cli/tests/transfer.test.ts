import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chainOf, freePort, init, json, pop, runIn, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 转属（2026-12-16 组织席位）：`practi transfer`。POST /api/v1/instances/<ref>/transfer
 * （危险档 practice:delete 本地预检），body { org, confirm }；成功后当前目录的本地副本
 * （chain.json 的 owner/name 与坐标一致）跟进组织现用名并带 local_owner_updated: true。
 * 本地 mock hub 打桩，凭据直写配置家——与 org.test.ts 同构。
 */

const ME = 'tester';
const ORG = 'acme';
/** hub 应答里的组织现用名（与请求的 org 名不同——证明本地写的是应答值） */
const ORG_CURRENT = 'acme-corp';

type Row = Record<string, unknown>;

interface MockState {
  /** POST transfer 的请求体（按序） */
  transfers: Row[];
  /** 全部请求（方法、路径）——「零请求」断言用 */
  requests: { method: string; path: string }[];
  /** mismatch=true 时回 400 E_CONFIRM_MISMATCH */
  mismatch: boolean;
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
  mock = { transfers: [], requests: [], mismatch: false };
}

beforeAll(async () => {
  resetHub();
  const port = await freePort();
  server = http.createServer(async (req, res) => {
    const authed = (req.headers.authorization ?? '').startsWith('Bearer mock-');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;
    let body: Row = {};
    if (req.method === 'POST') {
      try {
        body = JSON.parse(await readBody(req)) as Row;
      } catch {
        body = {};
      }
    }
    mock.requests.push({ method: req.method ?? '', path: p });
    if (!authed) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const transferMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/transfer$/.exec(p);
    if (transferMatch && req.method === 'POST') {
      mock.transfers.push(body);
      if (mock.mismatch) {
        respond(res, 400, { error: 'Confirm mismatch', code: 'E_CONFIRM_MISMATCH', message: 'confirm does not match the current address' });
        return;
      }
      const name = decodeURIComponent(transferMatch[2]!);
      respond(res, 200, { ok: true, owner: ORG_CURRENT, name, ref: `${ORG_CURRENT}/${name}`, owner_kind: 'org' });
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

/** mock hub + 已登录凭据的配置家；dangerous=true 时 scope 带 practice:delete（transfer 的危险档预检要它） */
async function hubHome(dangerous: boolean): Promise<string> {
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
        scope: dangerous
          ? 'practice:read practice:write practice:delete profile:write org:manage'
          : 'practice:read practice:write profile:write org:manage',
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

/** 一个已推送过的个人实践文件夹（new 后把 chain.json 的 owner 记成登录账号） */
async function pushedPractice(home: string, name = 'p'): Promise<string> {
  const parent = tempDataDir();
  const created = await runIn(parent, home, ['new', name]);
  if (created.code !== 0) throw new Error(`new failed: ${created.stdout}\n${created.stderr}`);
  const repo = path.join(parent, name);
  const chainPath = path.join(repo, '.practi', 'chain.json');
  const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8')) as { owner: string | null };
  chain.owner = ME;
  fs.writeFileSync(chainPath, `${JSON.stringify(chain, null, 2)}\n`, 'utf8');
  return repo;
}

describe('transfer', () => {
  it('缺 --yes → E_USAGE 64，说清后果（地址会变），零请求', async () => {
    const home = await hubHome(true);
    const repo = await pushedPractice(home);
    const r = await runIn(repo, home, ['transfer', '--to', ORG]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain(`${ME}/p`);
    expect(body.message).toContain(`${ORG}/p`);
    expect(body.message).toContain('the old address stops resolving');
    expect(body.usage).toBe(`practi transfer ${ME}/p --to ${ORG} --yes`);
    expect(mock.requests).toEqual([]);
  });

  it('缺 practice:delete（危险档本地预检）→ E_SCOPE 3 带重登命令，零请求', async () => {
    const home = await hubHome(false);
    const repo = await pushedPractice(home);
    const r = await runIn(repo, home, ['transfer', '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.hint).toContain('practi login --scopes');
    expect(body.hint).toContain('practice:delete');
    expect(mock.requests).toEqual([]);
  });

  it('成功路径（当前目录的本地实践）：请求体 { org, confirm } 正确；chain.owner 改成应答的组织现用名；输出带 local_owner_updated: true', async () => {
    const home = await hubHome(true);
    const repo = await pushedPractice(home);
    const r = await runIn(repo, home, ['transfer', '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.transfers).toEqual([{ org: ORG, confirm: `${ME}/p` }]);
    expect(mock.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/instances/tester/p/transfer' });
    expect(chainOf(repo).owner).toBe(ORG_CURRENT); // 写的是应答的组织现用名
    expect(json(r.stdout)).toEqual({ ok: true, owner: ORG_CURRENT, name: 'p', ref: `${ORG_CURRENT}/p`, owner_kind: 'org', local_owner_updated: true });
  });

  it('坐标的大小写与本地副本不同（Tester/P）：照常成功，本地副本照旧跟进（文档说不分大小写）', async () => {
    const home = await hubHome(true);
    const repo = await pushedPractice(home);
    const mixed = `${ME[0]!.toUpperCase()}${ME.slice(1)}/P`;
    const r = await runIn(repo, home, ['transfer', mixed, '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.transfers).toEqual([{ org: ORG, confirm: mixed }]);
    expect(chainOf(repo).owner).toBe(ORG_CURRENT);
    expect(json(r.stdout)).toMatchObject({ local_owner_updated: true });
    expect(r.stderr).not.toContain('no matching local copy');
  });

  it('坐标显式给出、当前目录不是那个实践 → local_owner_updated: false，stderr 提示别处的副本要手改', async () => {
    const home = await hubHome(true);
    const elsewhere = tempDataDir(); // 不是实践文件夹
    const r = await runIn(elsewhere, home, ['transfer', `${ME}/p`, '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toMatchObject({ ok: true, owner: ORG_CURRENT, local_owner_updated: false });
    expect(r.stderr).toContain('no matching local copy');
  });

  it('不带坐标且当前目录不是实践 → E_USAGE 64；本地实践未推送（owner null）→ E_USAGE 64；缺 --to → E_USAGE 64', async () => {
    const home = await hubHome(true);
    const bare = tempDataDir();
    const noPractice = await runIn(bare, home, ['transfer', '--to', ORG, '--yes']);
    expect(noPractice.code).toBe(64);
    expect(json(noPractice.stdout).error.message).toContain('give its <owner>/<name>');

    const parent = tempDataDir();
    await runIn(parent, home, ['new', 'fresh']); // owner 为 null 的本地新建
    const fresh = await runIn(path.join(parent, 'fresh'), home, ['transfer', '--to', ORG, '--yes']);
    expect(fresh.code).toBe(64);
    expect(json(fresh.stdout).error.message).toContain('`practi push` first');

    const repo = await pushedPractice(home);
    const noTo = await runIn(repo, home, ['transfer', '--yes']);
    expect(noTo.code).toBe(64);
    expect(json(noTo.stdout).error.message).toContain('--to <org> is required');
    expect(mock.requests).toEqual([]);
  });

  it('hub 回 E_CONFIRM_MISMATCH → 原码透传，hint 提示用现用地址再试', async () => {
    const home = await hubHome(true);
    mock.mismatch = true;
    const repo = await pushedPractice(home);
    const r = await runIn(repo, home, ['transfer', '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_CONFIRM_MISMATCH');
    expect(body.hint).toContain('current address');
    expect(chainOf(repo).owner).toBe(ME); // 失败不动本地
  });
});
