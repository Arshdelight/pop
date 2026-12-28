import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi account rename（2026-12-07 账号名可改；2026-12-28 起档案按 userId 归档、me 自愈）：
 * 两步——不带 --code 只发码；带 --code 改名并收尾本地档案（v2 档案原地改 username 字段、
 * v1 旧档挪文件＋迁署名键）。本地假 hub 照 hub 接口事实实现两个端点（发码、改名）与
 * GET /api/auth/me（应答带 username 与不可变 userId——照真 hub；me 的自愈与新旧名提示用），
 * 记下每个请求的方法、路径、体与 Bearer；身份文件与当前指针用真实凭据布局落盘后断言。
 * 全部走 127.0.0.1，不碰真实网络。
 */

interface MockRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  bearer: string;
}

let server: http.Server;
let baseUrl: string;

/** 假 userId（uuid 形，hub 对这个账号恒定——v2 档案的文件名与署名键） */
const USER_ID = '6c2f86ea-0c1d-49af-9b0f-1f6c8f5a4b21';

/** hub 侧的现用账号名（改名的条件更新仲裁在 mock 里简化成这一个变量） */
let currentName: string;
let requests: MockRequest[];
/** 一次性失败：下一个请求回这个状态与体（403 E_SCOPE / 409 E_DELETION_SCHEDULED 等） */
let nextError: { status: number; body: Record<string, unknown> } | null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function resetHub(name: string): void {
  currentName = name;
  requests = [];
  nextError = null;
}

/** v1 旧档（惰性迁移前的布局：按账号名归档）的 oauth 身份（scope 可调），设为当前身份 */
async function namedHome(scope = 'practice:read practice:write profile:write'): Promise<string> {
  resetHub('liz');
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

/** v2 档案（accounts/<userId>.json + 指针 {user_id}），其余同 namedHome */
async function namedHomeV2(scope = 'practice:read practice:write profile:write'): Promise<string> {
  const dir = await namedHome(scope);
  fs.unlinkSync(path.join(dir, 'accounts', 'liz.json'));
  fs.writeFileSync(
    path.join(dir, 'accounts', `${USER_ID}.json`),
    `${JSON.stringify(
      {
        schema: 2,
        kind: 'oauth',
        user_id: USER_ID,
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
  fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ user_id: USER_ID }, null, 2)}\n`);
  return dir;
}

/** 空配置家（PRACTI_TOKEN 身份用——盘上没有身份文件可迁） */
async function envHome(): Promise<string> {
  resetHub('liz');
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  return dir;
}

/** 身份文件路径：username 键（v1 布局）或 userId 键（v2 布局）按原样拼 */
function identityPath(home: string, key: string): string {
  return path.join(home, 'accounts', `${key}.json`);
}

function currentPointer(home: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(home, 'accounts', 'current.json'), 'utf8')) as {
      user_id?: unknown;
      username?: unknown;
    };
    if (typeof rec.user_id === 'string') return rec.user_id;
    return typeof rec.username === 'string' ? rec.username : null;
  } catch {
    return null;
  }
}

function signatureMap(home: string): Record<string, string> {
  return (JSON.parse(fs.readFileSync(path.join(home, 'accounts', 'signature.json'), 'utf8')) as {
    signatures?: Record<string, string>;
  }).signatures ?? {};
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
      // 发码：应答 { phone }（掩码）
      if (req.method === 'POST' && p === '/api/auth/account-name/code') {
        respond(res, 200, { phone: '138****1234' });
        return;
      }
      // 改名：验码 → 占名 → 条件更新（mock 简化为现用名比对）
      if (req.method === 'POST' && p === '/api/auth/account-name') {
        const wanted = typeof body.username === 'string' ? body.username.toLowerCase() : '';
        if (body.code !== '123456') {
          respond(res, 400, { code: 'smsCodeInvalid', message: 'wrong or expired code' });
          return;
        }
        if (wanted === '' || wanted === currentName) {
          respond(res, 400, { code: 'accountNameSame', message: 'same as the current name' });
          return;
        }
        const previous = currentName;
        currentName = wanted;
        respond(res, 200, { success: true, username: wanted, previousUsername: previous });
        return;
      }
      if (req.method === 'GET' && p === '/api/auth/me') {
        respond(res, 200, { username: currentName, userId: USER_ID });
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

describe('practi account rename', () => {
  it('不带 --code：只发码（无请求体）、不改名；stdout 三键；stderr 有重跑提示；退出 0', async () => {
    const home = await namedHome();
    const r = await pop(home, ['account', 'rename', 'liz2']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/auth/account-name/code', body: {} });
    expect(json(r.stdout)).toEqual({ username: 'liz', sms_required: true, phone: '138****1234' });
    expect(r.stderr).toContain('rerun with: practi account rename liz2 --code <code>');
    // hub 侧没改名（me 认出的还是旧名）
    const me = await pop(home, ['me']);
    expect(json(me.stdout).account.username).toBe('liz');
  });

  it('不带 --code 且未登录 → 退出 2（请求都不发）', async () => {
    const home = await envHome();
    const r = await pop(home, ['account', 'rename', 'liz2']);
    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(requests).toHaveLength(0);
  });

  it('--code 不是 6 位数字 → 64、E_USAGE 带 usage；请求都不发', async () => {
    const home = await namedHome();
    for (const bad of ['abc', '12345', '1234567', '12a456']) {
      const r = await pop(home, ['account', 'rename', 'liz2', '--code', bad]);
      expect(r.code, bad).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code).toBe('E_USAGE');
      expect(body.usage).toBe('practi account rename <new-name> [--code <code>]');
    }
    expect(requests).toHaveLength(0);
  });

  it('带 --code 成功（v1 旧档）：stdout 四键；身份文件迁到新名（username 更新、旧文件不留）、指针跟随、署名键跟着迁', async () => {
    const home = await namedHome();
    // 署名还记在旧名键下——2026-12-28 前的潜伏 bug：改名后不迁键，当前署名静默回落主名
    fs.writeFileSync(
      path.join(home, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { liz: 'bot' } }, null, 2)}\n`,
    );
    const r = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const req = requests.find((q) => q.path === '/api/auth/account-name')!;
    expect(req.body).toEqual({ username: 'liz2', code: '123456' });
    expect(json(r.stdout)).toEqual({
      old_username: 'liz',
      username: 'liz2',
      identity_file: identityPath(home, 'liz2'),
      identity_migrated: true,
    });
    expect(fs.existsSync(identityPath(home, 'liz'))).toBe(false);
    const moved = JSON.parse(fs.readFileSync(identityPath(home, 'liz2'), 'utf8')) as Record<string, unknown>;
    expect(moved).toMatchObject({ kind: 'oauth', username: 'liz2', refresh_token: 'mock-refresh' });
    expect(currentPointer(home)).toBe('liz2');
    // 署名键迁到新名（改名后当前署名不丢）
    expect(signatureMap(home)).toEqual({ liz2: 'bot' });
    // 之后 --as 新名可用（hub 按令牌认出的是 liz2）——这条 me 同时触发 v1→v2 惰性迁移
    // （hub 报了 userId）：档迁 <userId>.json、署名键再迁到 userId，署名照常解析
    const asNew = await pop(home, ['me', '--as', 'liz2']);
    expect(asNew.code, `stdout=${asNew.stdout} stderr=${asNew.stderr}`).toBe(0);
    expect(json(asNew.stdout).identity.username).toBe('liz2');
    expect(json(asNew.stdout).identity.signature).toBe('bot');
    expect(json(asNew.stdout).account.username).toBe('liz2');
    expect(fs.existsSync(identityPath(home, 'liz2'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(identityPath(home, USER_ID), 'utf8'))).toMatchObject({
      schema: 2,
      user_id: USER_ID,
      username: 'liz2',
    });
    expect(currentPointer(home)).toBe(USER_ID);
    expect(signatureMap(home)).toEqual({ [USER_ID]: 'bot' });
    // --as 旧名不可用（名单已刷新，报错带改名提示句）
    const asOld = await pop(home, ['me', '--as', 'liz']);
    expect(asOld.code).toBe(2);
    const asOldBody = json(asOld.stdout).error;
    expect(asOldBody.code).toBe('E_NOT_LOGGED_IN');
    expect(asOldBody.message).toContain('renamed on the hub recently? run `practi me` once to refresh stored names');
  });

  it('带 --code 成功（v2 档案）：userId 键不动、username 原地更新、署名仍在（userId 键）、identity_migrated true', async () => {
    const home = await namedHomeV2();
    fs.writeFileSync(
      path.join(home, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { [USER_ID]: 'bot' } }, null, 2)}\n`,
    );
    const r = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      old_username: 'liz',
      username: 'liz2',
      identity_file: identityPath(home, USER_ID),
      identity_migrated: true,
    });
    // 文件还在 userId 路径上，没有按新名另立档；username 字段原地更新
    expect(fs.existsSync(identityPath(home, 'liz'))).toBe(false);
    expect(fs.existsSync(identityPath(home, 'liz2'))).toBe(false);
    const rec = JSON.parse(fs.readFileSync(identityPath(home, USER_ID), 'utf8')) as Record<string, unknown>;
    expect(rec).toMatchObject({ schema: 2, user_id: USER_ID, username: 'liz2', refresh_token: 'mock-refresh' });
    expect(currentPointer(home)).toBe(USER_ID); // 指针没动
    expect(signatureMap(home)).toEqual({ [USER_ID]: 'bot' }); // 署名键没动
    // me：stdout 用新名，署名照常解析；hub 报的名字已一致 → 静默
    const me = await pop(home, ['me']);
    expect(me.code).toBe(0);
    expect(json(me.stdout).identity.username).toBe('liz2');
    expect(json(me.stdout).identity.signature).toBe('bot');
    expect(me.stderr).not.toContain('the hub now calls');
  });

  it('PRACTI_TOKEN 身份（盘上没有文件）：identity_migrated false，没有 identity_file 键', async () => {
    const home = await envHome();
    const r = await pop(home, ['account', 'rename', 'liz2', '--code', '123456'], {
      env: { PRACTI_TOKEN: 'bare-rename-token' },
    });
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.bearer).toBe('bare-rename-token');
    const out = json(r.stdout);
    expect(out).toEqual({ old_username: 'liz', username: 'liz2', identity_migrated: false });
    expect(out).not.toHaveProperty('identity_file');
    expect(fs.existsSync(path.join(home, 'accounts'))).toBe(false);
  });

  it('hub 错误原样透传：accountNameTaken（409→1）、smsCodeInvalid 带 hint（400→1）', async () => {
    const home = await namedHome();
    nextError = { status: 409, body: { code: 'accountNameTaken', message: 'name taken' } };
    const taken = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(taken.code).toBe(1);
    const takenBody = json(taken.stdout).error;
    expect(takenBody.code).toBe('accountNameTaken');
    expect(takenBody.status).toBe(409);
    expect(takenBody.hint).toBe('the new name is already taken by another account — pick a different name');

    const bad = await pop(home, ['account', 'rename', 'liz2', '--code', '000000']);
    expect(bad.code).toBe(1);
    const badBody = json(bad.stdout).error;
    expect(badBody.code).toBe('smsCodeInvalid');
    expect(badBody.hint).toBe('wrong or expired code — run without --code first to send a new one');
  });

  it('冷静期与两年门也透传：E_DELETION_SCHEDULED（409→1）、accountNameChangeLimit（429→1），各带专项 hint', async () => {
    const home = await namedHome();
    nextError = { status: 409, body: { code: 'E_DELETION_SCHEDULED', message: 'deletion scheduled' } };
    const sched = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(sched.code).toBe(1);
    const schedBody = json(sched.stdout).error;
    expect(schedBody.code).toBe('E_DELETION_SCHEDULED');
    expect(schedBody.status).toBe(409);
    expect(schedBody.hint).toContain('deletion scheduled (cooling-off period)');

    nextError = { status: 429, body: { code: 'accountNameChangeLimit', message: 'change limit', params: { time: '2028-12-07T00:00:00.000Z' } } };
    const limit = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(limit.code).toBe(1);
    const limitBody = json(limit.stdout).error;
    expect(limitBody.code).toBe('accountNameChangeLimit');
    expect(limitBody.status).toBe(429);
    expect(limitBody.hint).toContain('once every 2 years');
  });

  it('缺 profile:write（403 E_SCOPE）→ 3，hint 是补上该项的完整重登命令（原有范围保留）', async () => {
    const home = await namedHome('practice:read practice:write');
    nextError = { status: 403, body: { code: 'E_SCOPE', message: 'Requires scope: profile:write' } };
    const r = await pop(home, ['account', 'rename', 'liz2', '--code', '123456']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.status).toBe(403);
    expect(body.hint).toBe(
      'this credential has no profile:write — sign in again with:\n' +
        '  practi login --scopes "practice:read practice:write profile:write"',
    );
  });

  it('me 自愈·v1：旧名档 + hub 报新名与 userId → 档迁 <userId>.json、username 更新、指针换 {user_id}、署名键迁、stderr 一行说明', async () => {
    const home = await namedHome();
    // hub 侧先改名（身份文件没跟上：换机/重装的形态），署名还记在旧名键下
    currentName = 'liz2';
    fs.writeFileSync(
      path.join(home, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { liz: 'bot' } }, null, 2)}\n`,
    );
    const r = await pop(home, ['me']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout);
    expect(out.identity.username).toBe('liz2'); // stdout 用自愈后的新名
    expect(out.account.username).toBe('liz2');
    expect(out.identity.signature).toBe('bot'); // 署名跟着键走，没有丢
    expect(out.version).toBeTruthy();
    expect(r.stderr).toContain('this identity is filed under the old name "liz"');
    expect(r.stderr).toContain('the hub now calls it "liz2"');
    expect(r.stderr).toContain('no action needed');
    // 档迁 <userId>.json（schema 2、username 新名）、旧名档删除
    expect(fs.existsSync(identityPath(home, 'liz'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(identityPath(home, USER_ID), 'utf8'))).toMatchObject({
      schema: 2,
      user_id: USER_ID,
      username: 'liz2',
      refresh_token: 'mock-refresh',
    });
    expect(currentPointer(home)).toBe(USER_ID); // 指针换成 {user_id}
    expect(signatureMap(home)).toEqual({ [USER_ID]: 'bot' }); // 署名键迁到 userId
    // 再跑一次：已自愈，静默（不重复提示）
    const again = await pop(home, ['me']);
    expect(again.code).toBe(0);
    expect(again.stderr).not.toContain('filed under the old name');
    expect(again.stderr).not.toContain('the hub now calls');
  });

  it('me 自愈·v2：hub 报新名 → username 字段原地更新，档名、指针、署名键都不动，stderr 一行说明', async () => {
    const home = await namedHomeV2();
    fs.writeFileSync(
      path.join(home, 'accounts', 'signature.json'),
      `${JSON.stringify({ schema: 1, signatures: { [USER_ID]: 'bot' } }, null, 2)}\n`,
    );
    currentName = 'liz2'; // hub 侧改名，档案没跟上（网页端改名的形态）

    const r = await pop(home, ['me']);

    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    const out = json(r.stdout);
    expect(out.identity.username).toBe('liz2');
    expect(out.account.username).toBe('liz2');
    expect(out.identity.signature).toBe('bot');
    expect(r.stderr).toContain('the hub now calls this account "liz2"');
    expect(r.stderr).toContain('no action needed');
    // 档名不变、指针不动；username 字段原地更新
    expect(fs.existsSync(identityPath(home, USER_ID))).toBe(true);
    expect(fs.existsSync(identityPath(home, 'liz2'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(identityPath(home, USER_ID), 'utf8')).username).toBe('liz2');
    expect(currentPointer(home)).toBe(USER_ID);
    expect(signatureMap(home)).toEqual({ [USER_ID]: 'bot' });
    // 再跑一次：静默
    const again = await pop(home, ['me']);
    expect(again.stderr).not.toContain('the hub now calls');
  });

  it('me 自愈·名字一致但档案是 v1：只迁布局（userId），说明行不提新旧名', async () => {
    const home = await namedHome(); // 档案 username liz，hub 也报 liz——只差 user_id
    const r = await pop(home, ['me']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout).identity.username).toBe('liz');
    expect(r.stderr).toContain('the new identity layout');
    expect(r.stderr).toContain('no action needed');
    expect(r.stderr).not.toContain('filed under the old name');
    expect(fs.existsSync(identityPath(home, 'liz'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(identityPath(home, USER_ID), 'utf8')).schema).toBe(2);
    expect(currentPointer(home)).toBe(USER_ID);
  });

  it('--as 在 me 刷新前命中旧名、刷新后命中新名；查无报错带改名提示句', async () => {
    const home = await namedHomeV2();
    currentName = 'liz2'; // hub 侧改名，本地没跟上

    // 刷新前：新名查无（报错带改名提示句）、旧名命中
    const before = await pop(home, ['me', '--as', 'liz2']);
    expect(before.code).toBe(2);
    const beforeBody = json(before.stdout).error;
    expect(beforeBody.code).toBe('E_NOT_LOGGED_IN');
    expect(beforeBody.message).toContain('no stored identity for "liz2"');
    expect(beforeBody.message).toContain('renamed on the hub recently? run `practi me` once to refresh stored names');
    // --as 旧名照常解析，me 本身就是刷新：username 字段当场自愈
    const old = await pop(home, ['me', '--as', 'liz']);
    expect(old.code, `stdout=${old.stdout} stderr=${old.stderr}`).toBe(0);
    expect(json(old.stdout).identity.username).toBe('liz2');
    expect(old.stderr).toContain('the hub now calls this account "liz2"');

    // 刷新后：新名命中、旧名查无（同样带提示句）
    const after = await pop(home, ['me', '--as', 'liz2']);
    expect(after.code, `stdout=${after.stdout} stderr=${after.stderr}`).toBe(0);
    expect(json(after.stdout).identity.username).toBe('liz2');
    expect(after.stderr).not.toContain('renamed on the hub recently');
    const gone = await pop(home, ['me', '--as', 'liz']);
    expect(gone.code).toBe(2);
    expect(json(gone.stdout).error.message).toContain('renamed on the hub recently');
  });
});
