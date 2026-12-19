import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 转属（2026-12-16 组织席位；practi 1.0 第 2 步起地址必填）：`practi transfer <ref> --to <org> --yes`
 * （<ref>：`<owner>/<name>`，或裸 <名>＝我自己的实例）。
 * POST /api/v1/instances/<ref>/transfer（危险档 practice:delete 本地预检），body { org, confirm }。
 * 本地 mock hub 打桩，凭据直写配置家——与 org.test.ts 同构。
 */

const ME = 'tester';
const ORG = 'acme';
/** hub 应答里的组织现用名（与请求的 org 名不同——证明输出的是应答值） */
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
    if (p === '/api/auth/me') {
      respond(res, 200, { username: ME });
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

describe('transfer（地址必填，1.0）', () => {
  it('缺地址 / 地址不是实名两段 → E_USAGE 64，零请求', async () => {
    const home = await hubHome(true);
    const bare = await pop(home, ['transfer', '--to', ORG, '--yes']);
    expect(bare.code).toBe(64);
    expect(json(bare.stdout).error.code).toBe('E_USAGE');
    expect(json(bare.stdout).error.usage).toContain('practi transfer <ref> --to <org> --yes');

    const bad = await pop(home, ['transfer', 'p/q/r', '--to', ORG, '--yes']);
    expect(bad.code).toBe(64);
    expect(json(bad.stdout).error.message).toContain('a personal practice');

    const branchy = await pop(home, ['transfer', `${ME}/p@dev`, '--to', ORG, '--yes']);
    expect(branchy.code).toBe(64);
    expect(mock.requests).toEqual([]);
  });

  it('缺 --yes → E_USAGE 64，说清后果（地址会变），零请求', async () => {
    const home = await hubHome(true);
    const r = await pop(home, ['transfer', `${ME}/p`, '--to', ORG]);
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
    const r = await pop(home, ['transfer', `${ME}/p`, '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.hint).toContain('practi login --scopes');
    expect(body.hint).toContain('practice:delete');
    expect(mock.requests).toEqual([]);
  });

  it('成功路径：请求体 { org, confirm } 正确；输出 hub 应答原样', async () => {
    const home = await hubHome(true);
    const r = await pop(home, ['transfer', `${ME}/p`, '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.transfers).toEqual([{ org: ORG, confirm: `${ME}/p` }]);
    expect(mock.requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/instances/tester/p/transfer' });
    expect(json(r.stdout)).toEqual({ ok: true, owner: ORG_CURRENT, name: 'p', ref: `${ORG_CURRENT}/p`, owner_kind: 'org' });
  });

  it('缺 --to → E_USAGE 64', async () => {
    const home = await hubHome(true);
    const noTo = await pop(home, ['transfer', `${ME}/p`, '--yes']);
    expect(noTo.code).toBe(64);
    expect(json(noTo.stdout).error.message).toContain('--to <org> is required');
    expect(mock.requests).toEqual([]);
  });

  it('hub 回 E_CONFIRM_MISMATCH → 原码透传，hint 提示用现用地址再试', async () => {
    const home = await hubHome(true);
    mock.mismatch = true;
    const r = await pop(home, ['transfer', `${ME}/p`, '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_CONFIRM_MISMATCH');
    expect(body.hint).toContain('current address');
  });

  it('裸 <name>＝我自己的实例：owner 由登录账号（/api/auth/me）补全，confirm 是现用全址', async () => {
    const home = await hubHome(true);
    const r = await pop(home, ['transfer', 'p', '--to', ORG, '--yes']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(mock.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      'GET /api/auth/me',
      'POST /api/v1/instances/tester/p/transfer',
    ]);
    expect(mock.transfers).toEqual([{ org: ORG, confirm: `${ME}/p` }]);
    expect(json(r.stdout)).toMatchObject({ ref: `${ORG_CURRENT}/p`, owner_kind: 'org' });
  });

  it('裸 <name> 缺 --yes：确认行就用裸名（不连 hub，零请求）', async () => {
    const home = await hubHome(true);
    const r = await pop(home, ['transfer', 'p', '--to', ORG]);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.message).toContain('transfers the practice p to the organization');
    expect(body.usage).toBe(`practi transfer p --to ${ORG} --yes`);
    expect(mock.requests).toEqual([]);
  });
});
