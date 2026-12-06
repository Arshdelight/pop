import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl, type PopOptions, type PopResult } from './helpers.js';

/**
 * practi sub-account（4c-1）：主账户管理子账户的六个子命令。本地假 hub 照 hub 接口事实
 * 实现七个端点（list/create/ak/revoke/PATCH/delete-code/DELETE），记下每个请求的方法、
 * 路径、体与 Bearer；身份文件与当前指针用真实凭据层落盘后断言。全部走 127.0.0.1，
 * 不碰真实网络。
 */

/** hub 事实：AK 是一次性明文，prak_ 开头 48 位 */
const AK_CREATED = `prak_${'n'.repeat(43)}`;
const AK_ROTATED = `prak_${'r'.repeat(43)}`;
const AK_OWN = `prak_${'o'.repeat(43)}`;
const TS = '2026-12-07T00:00:00.000Z';

interface MockSub {
  id: string;
  username: string;
  akPrefix: string;
  akCreatedAt: string;
  akRotatedAt: string | null;
  akLastUsedAt: string | null;
  storageCapBytes: number | null;
}

let server: http.Server;
let baseUrl: string;

let subAccounts: MockSub[];
/** 收到的全部请求（方法、路径、体、Bearer）——断言请求形状与「零请求」用 */
let requests: { method: string; path: string; body: Record<string, unknown>; bearer: string }[];
/** 一次性失败：下一个请求回这个状态与体（403 E_SCOPE / E_SUB_FORBIDDEN 等） */
let nextError: { status: number; body: Record<string, unknown> } | null;
let seq: number;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function seedSub(username: string): MockSub {
  const row: MockSub = {
    id: `sub-${++seq}`,
    username,
    akPrefix: 'prak_seed',
    akCreatedAt: TS,
    akRotatedAt: null,
    akLastUsedAt: null,
    storageCapBytes: null,
  };
  subAccounts.push(row);
  return row;
}

function resetHub(): void {
  subAccounts = [];
  requests = [];
  nextError = null;
  seq = 0;
}

/** 主账户的 oauth 身份（scope 决定它有没有 sub-account:manage），设为当前身份 */
async function mainHome(scope = 'practice:read practice:write sub-account:manage'): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'accounts', 'liz.json'),
    `${JSON.stringify(
      {
        schema: 1,
        kind: 'oauth',
        username: 'liz',
        hub: baseUrl,
        client_id: 'mock-client',
        resource: `${baseUrl}/cli`,
        scope,
        client_name: 'practi cli',
        access_token: 'main-access',
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: 'liz' }, null, 2)}\n`);
  return dir;
}

/** 当前身份是一个子账户自己的 AK 身份（403 E_SUB_FORBIDDEN 的场景） */
async function akHome(): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'accounts', 'helper.json'),
    `${JSON.stringify({ schema: 1, kind: 'ak', username: 'helper', hub: baseUrl, access_token: AK_OWN }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: 'helper' }, null, 2)}\n`);
  return dir;
}

function storedIdentity(home: string, username: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'accounts', `${username}.json`), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function currentPointer(home: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(home, 'accounts', 'current.json'), 'utf8')) as { username?: unknown };
    return typeof rec.username === 'string' ? rec.username : null;
  } catch {
    return null;
  }
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const p = (req.url ?? '').split('?')[0];
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      requests.push({ method: req.method ?? '', path: p, body, bearer });

      if (nextError !== null) {
        const fail = nextError;
        nextError = null;
        respond(res, fail.status, fail.body);
        return;
      }
      if (req.method === 'GET' && p === '/api/auth/sub-accounts') {
        respond(res, 200, { subAccounts });
        return;
      }
      if (req.method === 'POST' && p === '/api/auth/sub-accounts') {
        const name = typeof body.username === 'string' ? body.username.toLowerCase() : '';
        if (name === '' || subAccounts.some((s) => s.username === name)) {
          respond(res, 409, { code: 'E_SUB_DUPLICATE', message: 'duplicate sub-account name' });
          return;
        }
        const row: MockSub = {
          id: `sub-${++seq}`,
          username: name,
          akPrefix: AK_CREATED.slice(0, 9),
          akCreatedAt: TS,
          akRotatedAt: null,
          akLastUsedAt: null,
          storageCapBytes: typeof body.storageCapBytes === 'number' ? body.storageCapBytes : null,
        };
        subAccounts.push(row);
        respond(res, 201, { id: row.id, ak: AK_CREATED });
        return;
      }
      const rot = /\/api\/auth\/sub-accounts\/([^/]+)\/ak$/.exec(p);
      if (rot !== null && req.method === 'POST') {
        const row = subAccounts.find((s) => s.id === rot[1]);
        if (row === undefined) {
          respond(res, 404, { code: 'E_SUB_NOT_FOUND', message: 'no such sub-account' });
          return;
        }
        row.akPrefix = AK_ROTATED.slice(0, 9);
        row.akRotatedAt = TS;
        respond(res, 200, { ak: AK_ROTATED, prefix: row.akPrefix });
        return;
      }
      const rev = /\/api\/auth\/sub-accounts\/([^/]+)\/revoke$/.exec(p);
      if (rev !== null && req.method === 'POST') {
        if (!subAccounts.some((s) => s.id === rev[1])) {
          respond(res, 404, { code: 'E_SUB_NOT_FOUND', message: 'no such sub-account' });
          return;
        }
        respond(res, 200, { success: true });
        return;
      }
      if (req.method === 'PATCH' && /\/api\/auth\/sub-accounts\/[^/]+$/.test(p)) {
        const id = p.split('/').pop();
        const row = subAccounts.find((s) => s.id === id);
        if (row === undefined) {
          respond(res, 404, { code: 'E_SUB_NOT_FOUND', message: 'no such sub-account' });
          return;
        }
        row.storageCapBytes = body.storageCapBytes === null || typeof body.storageCapBytes === 'number' ? (body.storageCapBytes as number | null) : row.storageCapBytes;
        respond(res, 200, { success: true });
        return;
      }
      if (req.method === 'POST' && /\/api\/auth\/sub-accounts\/[^/]+\/delete-code$/.test(p)) {
        respond(res, 200, { phone: '138****1234' });
        return;
      }
      if (req.method === 'DELETE' && /\/api\/auth\/sub-accounts\/[^/]+$/.test(p)) {
        const id = p.split('/').pop();
        const row = subAccounts.find((s) => s.id === id);
        if (row === undefined) {
          respond(res, 404, { code: 'E_SUB_NOT_FOUND', message: 'no such sub-account' });
          return;
        }
        if (body.code !== '123456') {
          respond(res, 400, { code: 'smsCodeInvalid', message: 'wrong or expired code' });
          return;
        }
        subAccounts = subAccounts.filter((s) => s.id !== row.id);
        respond(res, 200, { success: true });
        return;
      }
      respond(res, 404, { error: 'not found' });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

describe('practi sub-account', () => {
  it('create：POST 体带 username 与 --cap；身份文件落盘（kind ak、access_token=AK）并成为当前身份；之后的命令用 AK', async () => {
    const home = await mainHome();
    const r = await pop(home, ['sub-account', 'create', 'helper', '--cap', '1048576']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const created = requests.find((q) => q.method === 'POST' && q.path === '/api/auth/sub-accounts')!;
    expect(created.body).toEqual({ username: 'helper', storageCapBytes: 1048576 });
    const out = json(r.stdout);
    expect(out).toEqual({
      username: 'helper',
      id: 'sub-1',
      ak: AK_CREATED,
      identity_file: path.join(home, 'accounts', 'helper.json'),
      current: true,
    });
    expect(storedIdentity(home, 'helper')).toMatchObject({
      schema: 1,
      kind: 'ak',
      username: 'helper',
      hub: baseUrl,
      access_token: AK_CREATED,
    });
    expect(currentPointer(home)).toBe('helper');
    // 之后不带 --as 的命令用的是 AK（假 hub 收到的 Bearer 就是它）
    const ls = await pop(home, ['sub-account', 'list']);
    expect(ls.code).toBe(0);
    expect(requests.at(-1)!.bearer).toBe(AK_CREATED);
  });

  it('create 不带 --cap：POST 体只有 username', async () => {
    const home = await mainHome();
    const r = await pop(home, ['sub-account', 'create', 'helper']);
    expect(r.code).toBe(0);
    const created = requests.find((q) => q.method === 'POST' && q.path === '/api/auth/sub-accounts')!;
    expect(created.body).toEqual({ username: 'helper' });
    expect(json(r.stdout).current).toBe(true);
  });

  it('list：hub 应答原样', async () => {
    const home = await mainHome();
    const a = seedSub('helper');
    const b = seedSub('runner');
    b.storageCapBytes = 52428800;
    const r = await pop(home, ['sub-account', 'list']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ subAccounts: [a, b] });
  });

  it('rotate-ak：盘上有身份 → 文件换新 AK、identity_updated true；没有 → false', async () => {
    const home = await mainHome();
    const row = seedSub('helper');
    // 盘上先有一份它的 AK 身份（照 create 落的形状），当前身份保持主账户
    fs.writeFileSync(
      path.join(home, 'accounts', 'helper.json'),
      `${JSON.stringify({ schema: 1, kind: 'ak', username: 'helper', hub: baseUrl, access_token: AK_CREATED }, null, 2)}\n`,
    );
    const r = await pop(home, ['sub-account', 'rotate-ak', 'helper']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.path).toBe(`/api/auth/sub-accounts/${row.id}/ak`);
    expect(json(r.stdout)).toEqual({ username: 'helper', ak: AK_ROTATED, prefix: AK_ROTATED.slice(0, 9), identity_updated: true });
    expect(storedIdentity(home, 'helper')).toMatchObject({ kind: 'ak', access_token: AK_ROTATED });

    // 盘上没有它的身份：只发钥匙，identity_updated false，本地什么也不动
    seedSub('ghost');
    const r2 = await pop(home, ['sub-account', 'rotate-ak', 'ghost']);
    expect(r2.code).toBe(0);
    expect(json(r2.stdout)).toEqual({
      username: 'ghost',
      ak: AK_ROTATED,
      prefix: AK_ROTATED.slice(0, 9),
      identity_updated: false,
    });
    expect(storedIdentity(home, 'ghost')).toBeNull();
  });

  it('revoke：POST revoke，盘上的 AK 身份被删、identity_removed true；当前指针回到剩下的身份', async () => {
    const home = await mainHome();
    // create 一次：hub 上建号、身份落盘且当前身份切到 helper（revoke 之后指针应回到 liz）
    const made = await pop(home, ['sub-account', 'create', 'helper']);
    expect(made.code).toBe(0);
    const row = subAccounts[0]!;
    expect(currentPointer(home)).toBe('helper');
    const r = await pop(home, ['sub-account', 'revoke', 'helper']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.method).toBe('POST');
    expect(requests.at(-1)!.path).toBe(`/api/auth/sub-accounts/${row.id}/revoke`);
    expect(json(r.stdout)).toEqual({ username: 'helper', revoked: true, identity_removed: true });
    expect(storedIdentity(home, 'helper')).toBeNull();
    expect(currentPointer(home)).toBe('liz');
  });

  it('set-cap：PATCH 体 { storageCapBytes: 52428800 }；none → null', async () => {
    const home = await mainHome();
    const row = seedSub('helper');
    const set = await pop(home, ['sub-account', 'set-cap', 'helper', '52428800']);
    expect(set.code, `stdout=${set.stdout} stderr=${set.stderr}`).toBe(0);
    expect(requests.at(-1)!.method).toBe('PATCH');
    expect(requests.at(-1)!.body).toEqual({ storageCapBytes: 52428800 });
    expect(json(set.stdout)).toEqual({ username: 'helper', storage_cap_bytes: 52428800 });

    const none = await pop(home, ['sub-account', 'set-cap', 'helper', 'none']);
    expect(none.code).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ storageCapBytes: null });
    expect(json(none.stdout)).toEqual({ username: 'helper', storage_cap_bytes: null });
    expect(row.storageCapBytes).toBeNull();
  });

  it('账号名找不到 → 1、E_LOCAL', async () => {
    const home = await mainHome();
    const r = await pop(home, ['sub-account', 'revoke', 'nosuch']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_LOCAL');
    expect(body.message).toContain('no sub-account named "nosuch"');
  });

  it('缺 sub-account:manage（403 E_SCOPE）→ 3，hint 是完整重登命令（原有范围保留、补上 sub-account:manage）', async () => {
    const home = await mainHome('practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write');
    nextError = { status: 403, body: { code: 'E_SCOPE', message: 'Requires scope: sub-account:manage' } };
    const r = await pop(home, ['sub-account', 'list']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.status).toBe(403);
    expect(body.hint).toBe(
      'this credential has no sub-account:manage — sign in again with:\n' +
        '  practi login --scopes "practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write sub-account:manage"',
    );
  });

  it('子账户身份来调（403 E_SUB_FORBIDDEN）→ 3，hint 提 practi --as', async () => {
    const home = await akHome();
    nextError = { status: 403, body: { code: 'E_SUB_FORBIDDEN', message: 'sub-accounts cannot manage sub-accounts' } };
    const r = await pop(home, ['sub-account', 'list']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SUB_FORBIDDEN');
    expect(body.status).toBe(403);
    expect(body.hint).toContain('practi --as');
    expect(body.hint).toContain('sub-accounts are managed by the main account');
  });

  it('--cap 不是正整数 → 64；父命令不带子命令 → 64', async () => {
    const home = await mainHome();
    for (const cap of ['abc', '0', '1.5']) {
      const r = await pop(home, ['sub-account', 'create', 'helper', '--cap', cap]);
      expect(r.code, cap).toBe(64);
      expect(json(r.stdout).error.code).toBe('E_USAGE');
    }
    const bare = await pop(home, ['sub-account']);
    expect(bare.code).toBe(64);
    expect(json(bare.stdout).error.message).toContain('needs a subcommand');
  });

  it('delete 不带 --code：只发 delete-code、没有 DELETE；stdout sms_required+phone；stderr 有重跑提示；退出 0', async () => {
    const home = await mainHome();
    const row = seedSub('helper');
    const r = await pop(home, ['sub-account', 'delete', 'helper']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.some((q) => q.method === 'POST' && q.path === `/api/auth/sub-accounts/${row.id}/delete-code`)).toBe(true);
    expect(requests.some((q) => q.method === 'DELETE')).toBe(false);
    expect(json(r.stdout)).toEqual({ username: 'helper', sms_required: true, phone: '138****1234' });
    expect(r.stderr).toContain("rerun with: practi sub-account delete helper --code <code>");
    expect(subAccounts.some((s) => s.id === row.id)).toBe(true);
  });

  it('delete --code：DELETE 体 { code }；stdout deleted+identity_removed；盘上它的 AK 身份被删', async () => {
    const home = await mainHome();
    const made = await pop(home, ['sub-account', 'create', 'helper']);
    expect(made.code).toBe(0);
    const row = subAccounts[0]!;
    expect(storedIdentity(home, 'helper')).not.toBeNull();
    const r = await pop(home, ['sub-account', 'delete', 'helper', '--code', '123456']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const del = requests.at(-1)!;
    expect(del.method).toBe('DELETE');
    expect(del.path).toBe(`/api/auth/sub-accounts/${row.id}`);
    expect(del.body).toEqual({ code: '123456' });
    expect(json(r.stdout)).toEqual({ username: 'helper', deleted: true, identity_removed: true });
    expect(storedIdentity(home, 'helper')).toBeNull();
    expect(subAccounts.some((s) => s.id === row.id)).toBe(false);
  });

  it('delete --code 错码（400 smsCodeInvalid）→ 1、error.code 原样、hint 是重跑提示；--code abc → 64', async () => {
    const home = await mainHome();
    seedSub('helper');
    const bad = await pop(home, ['sub-account', 'delete', 'helper', '--code', '000000']);
    expect(bad.code).toBe(1);
    const body = json(bad.stdout).error;
    expect(body.code).toBe('smsCodeInvalid');
    expect(body.hint).toBe('wrong or expired code — run without --code first to send a new one');
    // 不是 6 位数字：本地用法错，请求都不发
    const before = requests.length;
    const malformed = await pop(home, ['sub-account', 'delete', 'helper', '--code', 'abc']);
    expect(malformed.code).toBe(64);
    expect(json(malformed.stdout).error.code).toBe('E_USAGE');
    expect(requests.length).toBe(before);
  });
});
