import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 用户行为面命令组（2026-11-19，practi 从工具面补齐 hub 用户行为）：
 * appeal submit/list（审核申诉，服务端解析肇事 pop）、visibility public|private（实例可见性，
 * pop#1）。本地 mock hub 打桩端点，凭据直写配置家（同 hub.test.ts 模式）。
 */

const ROOT = 'sha256:' + 'a'.repeat(64);

let server: http.Server;
let baseUrl: string;
let last: { method: string; path: string; body: Record<string, unknown> } | null = null;
/** 一次性失败：下一次 PATCH 实例回这个状态与体（visibility anonymous 的错误码路径用） */
let nextPatchError: { status: number; body: Record<string, unknown> } | null = null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** mock hub + 已登录凭据的配置家（每测试独立 home，互不串状态） */
async function hubHome(): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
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
  return dir;
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer mock-')) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      const p = (req.url ?? '').split('?')[0];
      const bodyText = ['POST', 'PATCH'].includes(req.method ?? '') ? await readBody(req) : '';
      last = { method: req.method ?? '', path: p, body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {} };

      // 裸 <名> 的 owner 补全走这里（＝登录账号 liz）
      if (p === '/api/auth/me') {
        respond(res, 200, { username: 'liz' });
        return;
      }

      if (req.method === 'POST' && p === '/api/v1/instances/liz/thing/appeals') {
        respond(res, 201, { id: 'ticket-1' });
        return;
      }
      if (req.method === 'GET' && p === '/api/v1/instances/liz/thing/appeals') {
        respond(res, 200, {
          items: [
            {
              id: 'ticket-1',
              root_hash: ROOT,
              status: 'PENDING',
              decision_note: null,
              created_at: '2026-11-19T00:00:00.000Z',
              handled_at: null,
            },
          ],
          head: { root_hash: ROOT, review_result: null, review_note: null },
        });
        return;
      }
      if (req.method === 'PATCH' && p === '/api/v1/instances/liz/thing') {
        if (nextPatchError !== null) {
          const fail = nextPatchError;
          nextPatchError = null;
          respond(res, fail.status, fail.body);
          return;
        }
        // 成功应答带真实 hub 的 changes.visibility 形状（CLI 的等审提示按它的 to 分支）；
        // 转匿名时 hub 另回实例视图（带三段 ref）——CLI 从中取匿名地址
        const to = (last?.body?.visibility as string | undefined) ?? 'PUBLIC';
        const reply: Record<string, unknown> = {
          ok: true,
          changes: { fields: ['visibility'], visibility: { from: 'PRIVATE', to } },
        };
        if (to === 'ANONYMOUS') reply.ref = 'anonymous/thing/7';
        respond(res, 200, reply);
        return;
      }
      if (req.method === 'DELETE' && p === '/api/v1/instances/liz/thing') {
        respond(res, 200, { ok: true });
        return;
      }
      if (req.method === 'DELETE' && p === '/api/v1/instances/liz/other') {
        respond(res, 403, { error: 'missing scope', code: 'E_SCOPE' });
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

describe('appeal（审核申诉）', () => {
  it('submit：POST {rootHash, reason}，输出 hub 受理回执原样（带工单号）', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['appeal', 'submit', 'liz/thing', '--root', ROOT, '--reason', '自有运维，机审误判']);
    expect(rs.code).toBe(0);
    expect(last?.path).toBe('/api/v1/instances/liz/thing/appeals');
    expect(last?.body).toMatchObject({ rootHash: ROOT, reason: '自有运维，机审误判' });
    expect(json(rs.stdout)).toEqual({ id: 'ticket-1' });
    expect(rs.stderr).toMatch(/check `practi notifications`/);
  });

  it('submit：裸 64-hex 自动补 sha256: 前缀', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['appeal', 'submit', 'liz/thing', '--root', 'a'.repeat(64), '--reason', 'x']);
    expect(rs.code).toBe(0);
    expect(last?.body).toMatchObject({ rootHash: ROOT });
  });

  it('submit：缺 --root / 缺 --reason → 用法错 64（E_USAGE 带 usage），零请求', async () => {
    const home = await hubHome();
    last = null;
    const noRoot = await pop(home, ['appeal', 'submit', 'liz/thing', '--reason', 'x']);
    expect(noRoot.code).toBe(64);
    expect(json(noRoot.stdout).error.code).toBe('E_USAGE');
    expect(json(noRoot.stdout).error.usage).toMatch(/practi appeal submit/);
    const noReason = await pop(home, ['appeal', 'submit', 'liz/thing', '--root', ROOT]);
    expect(noReason.code).toBe(64);
    expect(json(noReason.stdout).error.code).toBe('E_USAGE');
    expect(last).toBeNull();
  });

  it('list：hub 应答原样（申诉单 + 头审核态）', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['appeal', 'list', 'liz/thing']);
    expect(rs.code).toBe(0);
    const body = json(rs.stdout) as { items: { id: string; status: string; root_hash: string }[]; head: { review_result: string | null } };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ id: 'ticket-1', status: 'PENDING', root_hash: ROOT });
    expect(body.head.review_result).toBeNull();
  });
});

describe('visibility（实例可见性，pop#1）', () => {
  it('public：PATCH {visibility:"PUBLIC"}，输出 hub 应答原样（带 changes.visibility）', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['visibility', 'liz/thing', 'public']);
    expect(rs.code).toBe(0);
    expect(last?.method).toBe('PATCH');
    expect(last?.path).toBe('/api/v1/instances/liz/thing');
    expect(last?.body).toMatchObject({ visibility: 'PUBLIC' });
    expect(json(rs.stdout)).toEqual({ ok: true, changes: { fields: ['visibility'], visibility: { from: 'PRIVATE', to: 'PUBLIC' } } });
  });

  it('private：PATCH {visibility:"PRIVATE"}', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['visibility', 'liz/thing', 'private']);
    expect(rs.code).toBe(0);
    expect(last?.body).toMatchObject({ visibility: 'PRIVATE' });
    expect(json(rs.stdout)).toEqual({ ok: true, changes: { fields: ['visibility'], visibility: { from: 'PRIVATE', to: 'PRIVATE' } } });
  });

  it('非法模式 → 用法错 64（E_USAGE）', async () => {
    const home = await hubHome();
    const r = await pop(home, ['visibility', 'liz/thing', 'draft']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
    expect(json(r.stdout).error.usage).toMatch(/practi visibility/);
  });

  it('anonymous：PATCH {visibility:"ANONYMOUS"}，匿名地址在应答的 ref 键里', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['visibility', 'liz/thing', 'anonymous']);
    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    expect(last?.method).toBe('PATCH');
    expect(last?.path).toBe('/api/v1/instances/liz/thing');
    expect(last?.body).toMatchObject({ visibility: 'ANONYMOUS' });
    expect(json(rs.stdout)).toEqual({
      ok: true,
      ref: 'anonymous/thing/7',
      changes: { fields: ['visibility'], visibility: { from: 'PRIVATE', to: 'ANONYMOUS' } },
    });
  });

  it('E_ANONYMOUS_ADDRESS_TAKEN：error.hint 是那句重试提示；E_HEAD_NOT_PUBLIC：hint 指先过审', async () => {
    const home = await hubHome();
    nextPatchError = { status: 409, body: { error: 'anonymous address taken', code: 'E_ANONYMOUS_ADDRESS_TAKEN' } };
    const taken = await pop(home, ['visibility', 'liz/thing', 'anonymous']);
    expect(taken.code).toBe(1);
    const takenBody = json(taken.stdout).error;
    expect(takenBody.code).toBe('E_ANONYMOUS_ADDRESS_TAKEN');
    expect(takenBody.status).toBe(409);
    expect(takenBody.hint).toBe('that anonymous address is taken — run the command again (the hub assigns the next free number)');

    nextPatchError = { status: 422, body: { error: 'head not public', code: 'E_HEAD_NOT_PUBLIC' } };
    const head = await pop(home, ['visibility', 'liz/thing', 'anonymous']);
    expect(head.code).toBe(1);
    const headBody = json(head.stdout).error;
    expect(headBody.code).toBe('E_HEAD_NOT_PUBLIC');
    expect(headBody.hint).toContain('has not passed review yet');
    expect(headBody.hint).toContain('make it public and let the head through review first');
  });

  it('匿名地址不是合法目标（三段与两段都拒）：用法错 64 + 零请求', async () => {
    const home = await hubHome();
    last = null;
    const threePart = await pop(home, ['visibility', 'anonymous/thing/7', 'anonymous']);
    expect(threePart.code).toBe(64);
    expect(json(threePart.stdout).error.code).toBe('E_USAGE');
    expect(json(threePart.stdout).error.usage).toMatch(/practi visibility/);

    const twoPart = await pop(home, ['visibility', 'anonymous/thing', 'anonymous']);
    expect(twoPart.code).toBe(64);
    expect(json(twoPart.stdout).error.message).toMatch(/already an anonymous address/);

    // 可见性是实例级的：带 @branch 是用法错（不静默忽略）
    const withBranch = await pop(home, ['visibility', 'liz/thing@dev', 'public']);
    expect(withBranch.code).toBe(64);
    expect(json(withBranch.stdout).error.message).toMatch(/no @branch/);
    expect(last).toBeNull();
  });

  it('发布闸 403 E_PUBLISH_NOT_ALLOWED missing public：动态 hint 点名主体并给换私密/匿名的出路', async () => {
    const home = await hubHome();
    nextPatchError = {
      status: 403,
      body: { code: 'E_PUBLISH_NOT_ALLOWED', error: 'publishing not allowed', subject: { kind: 'alias', name: 'bot' }, missing: 'public' },
    };
    const r = await pop(home, ['visibility', 'liz/thing', 'public']);
    expect(r.code).toBe(3); // 403 → FORBIDDEN
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_PUBLISH_NOT_ALLOWED');
    expect(body.status).toBe(403);
    expect(body.hint).toContain("'bot'");
    expect(body.hint).toContain('publish the content as private or anonymous instead');
    expect(body.hint).toContain('turn on the public publish permission');
    nextPatchError = null;
  });

  it('发布闸 403 missing anonymous：hint 同构（换私密/公开或让所有者开匿名权限）', async () => {
    const home = await hubHome();
    nextPatchError = {
      status: 403,
      body: { code: 'E_PUBLISH_NOT_ALLOWED', error: 'publishing not allowed', subject: { kind: 'org', name: 'acme' }, missing: 'anonymous' },
    };
    const r = await pop(home, ['visibility', 'liz/thing', 'anonymous']);
    expect(r.code).toBe(3);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_PUBLISH_NOT_ALLOWED');
    expect(body.hint).toContain("'acme' (an organization)");
    expect(body.hint).toContain('publish the content as private or public instead');
    expect(body.hint).toContain('turn on the anonymous publish permission');
    nextPatchError = null;
  });

  it('public 成功：stderr 补一行等审提示（照 push --public 的口径，带 practi log 查法与 PUBLISHED 关键词）；private 不出这一行', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['visibility', 'liz/thing', 'public']);
    expect(rs.code).toBe(0);
    expect(rs.stderr).toMatch(/review of the head version is queued/);
    expect(rs.stderr).toMatch(/practi log liz\/thing/);
    expect(rs.stderr).toMatch(/PUBLISHED/);
    const pv = await pop(home, ['visibility', 'liz/thing', 'private']);
    expect(pv.code).toBe(0);
    expect(pv.stderr).not.toMatch(/review of the head version/);
  });

  it('E_NAME_REJECTED（转公开撞名字机审）：hint 指先改名再转公开', async () => {
    const home = await hubHome();
    nextPatchError = { status: 422, body: { code: 'E_NAME_REJECTED', message: 'Instance name did not pass moderation review' } };
    const r = await pop(home, ['visibility', 'liz/thing', 'public']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NAME_REJECTED');
    expect(body.hint).toContain('the name did not pass content review');
    expect(body.hint).toContain('practi set liz/thing --name <new-name>');
    expect(body.hint).toContain('make it public again');
    nextPatchError = null;
  });
});

describe('delete（删 hub 实例）', () => {
  it('--yes：DELETE 实例端点，输出 hub 应答原样', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['delete', 'liz/thing', '--yes']);
    expect(rs.code).toBe(0);
    expect(last?.method).toBe('DELETE');
    expect(last?.path).toBe('/api/v1/instances/liz/thing');
    expect(json(rs.stdout)).toEqual({ ok: true });
  });

  it('缺 --yes → 用法错 64（E_USAGE 带 usage），假 hub 没有收到 DELETE（4b-3 用例）', async () => {
    const home = await hubHome();
    last = null;
    const rs = await pop(home, ['delete', 'liz/thing']);
    expect(rs.code).toBe(64);
    const body = json(rs.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.message).toContain('permanently deletes');
    expect(body.usage).toBe('practi delete <ref> --yes');
    expect(last).toBeNull();
  });

  it('凭据缺 practice:delete scope → 退出 3（E_SCOPE），hint 带完整重登命令，零请求（4b-3 用例）', async () => {
    const home = await hubHome();
    const f = path.join(home, 'practi.auth.json');
    const creds = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(f, JSON.stringify({ ...creds, scope: 'practice:read practice:write' }));
    last = null;
    const rs = await pop(home, ['delete', 'liz/thing', '--yes']);
    expect(rs.code).toBe(3);
    const body = json(rs.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.message).toContain('practice:delete');
    expect(body.hint).toContain('practi login --scopes "');
    expect(body.hint).toContain('practice:delete');
    expect(last).toBeNull();
  });

  it('PRACTI_TOKEN 不带范围：本地不预检，请求照发、由 hub 判（AK 同理）', async () => {
    const anon = tempDataDir();
    await init(anon);
    useHubUrl(baseUrl);
    last = null;
    const rs = await pop(anon, ['delete', 'liz/other', '--yes'], { env: { PRACTI_TOKEN: 'mock-limited' } });
    expect(last, 'request must reach the hub').not.toBeNull();
    expect(last?.method).toBe('DELETE');
    expect(last?.path).toBe('/api/v1/instances/liz/other');
    // 这条地址假 hub 回 403 E_SCOPE：还是退出 3，但码来自 hub、带 status
    expect(rs.code).toBe(3);
    expect(json(rs.stdout).error.status).toBe(403);
  });

  it('没登录 → 退出 2（E_NOT_LOGGED_IN），零请求（4b-3 用例）', async () => {
    const anon = tempDataDir();
    await init(anon);
    useHubUrl(baseUrl);
    last = null;
    const rs = await pop(anon, ['delete', 'liz/thing', '--yes']);
    expect(rs.code).toBe(2);
    expect(json(rs.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(last).toBeNull();
  });

  it('hub 拒绝（403 E_SCOPE）→ 退出 3，错误对象带 status 与 hub 的码', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['delete', 'liz/other', '--yes']);
    expect(rs.code).toBe(3);
    const body = json(rs.stdout).error;
    expect(body.code).toBe('E_SCOPE');
    expect(body.status).toBe(403);
    expect(body.message).toContain('HTTP 403');
  });

  it('--dry-run：不连 hub，打印 would_delete；带 --yes 也不删（--local 随本地实例模式退役）', async () => {
    const home = await hubHome();
    last = null;
    const rs = await pop(home, ['delete', 'liz/thing', '--dry-run']);
    expect(rs.code).toBe(0);
    expect(json(rs.stdout)).toEqual({ dry_run: true, would_delete: 'liz/thing' });
    expect(last).toBeNull();
    const withYes = await pop(home, ['delete', 'liz/thing', '--yes', '--dry-run']);
    expect(withYes.code).toBe(0);
    expect(json(withYes.stdout)).toEqual({ dry_run: true, would_delete: 'liz/thing' });
    expect(last).toBeNull();

    const local = await pop(home, ['delete', 'liz/thing', '--yes', '--local', 'anywhere']);
    expect(local.code).toBe(64);
    expect(json(local.stdout).error.code).toBe('E_USAGE');
    expect(last).toBeNull();
  });
});

describe('裸 <name>＝我自己的实例（owner 由登录账号补全，mock hub 的 /api/auth/me 回 liz）', () => {
  it('visibility：PATCH /api/v1/instances/liz/thing', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['visibility', 'thing', 'public']);
    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    expect(last?.method).toBe('PATCH');
    expect(last?.path).toBe('/api/v1/instances/liz/thing');
    expect(last?.body).toMatchObject({ visibility: 'PUBLIC' });
  });

  it('appeal：submit 与 list 都落到 /api/v1/instances/liz/thing/appeals', async () => {
    const home = await hubHome();
    const submitted = await pop(home, ['appeal', 'submit', 'thing', '--root', ROOT, '--reason', 'x']);
    expect(submitted.code, `stdout=${submitted.stdout} stderr=${submitted.stderr}`).toBe(0);
    expect(last?.method).toBe('POST');
    expect(last?.path).toBe('/api/v1/instances/liz/thing/appeals');
    expect(json(submitted.stdout)).toEqual({ id: 'ticket-1' });

    const listed = await pop(home, ['appeal', 'list', 'thing']);
    expect(listed.code).toBe(0);
    expect(last?.method).toBe('GET');
    expect(last?.path).toBe('/api/v1/instances/liz/thing/appeals');
  });

  it('delete --yes：DELETE /api/v1/instances/liz/thing（先 /api/auth/me 补全 owner）', async () => {
    const home = await hubHome();
    const rs = await pop(home, ['delete', 'thing', '--yes']);
    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    expect(last?.method).toBe('DELETE');
    expect(last?.path).toBe('/api/v1/instances/liz/thing');
    expect(json(rs.stdout)).toEqual({ ok: true });
  });

  /** 身份文件家（accounts/<name>.json，本机知道用户名）——legacy practi.auth.json 不带用户名 */
  async function namedHome(): Promise<string> {
    const dir = tempDataDir();
    await init(dir);
    useHubUrl(baseUrl);
    fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'accounts', 'bob.json'),
      JSON.stringify({
        schema: 1,
        kind: 'oauth',
        username: 'bob',
        hub: baseUrl,
        client_id: 'mock-client',
        resource: `${baseUrl}/cli`,
        scope: 'practice:read practice:write practice:delete',
        client_name: 'practi cli',
        access_token: 'mock-access',
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      }, null, 2),
    );
    fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: 'bob' }, null, 2)}\n`);
    return dir;
  }

  it('delete --dry-run + 裸名（已登录，身份文件带用户名）：owner 取本机身份，不连 hub', async () => {
    const home = await namedHome();
    last = null;
    const rs = await pop(home, ['delete', 'thing', '--dry-run']);
    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    expect(json(rs.stdout)).toEqual({ dry_run: true, would_delete: 'bob/thing' });
    expect(last).toBeNull(); // dry-run 不发任何请求
  });

  it('delete 裸名 + --dry-run + 未登录的空配置家：owner 写 <your-account>，退出 0、零请求', async () => {
    const anon = tempDataDir();
    await init(anon);
    useHubUrl(baseUrl);
    last = null;
    const rs = await pop(anon, ['delete', 'thing', '--dry-run']);
    expect(rs.code, `stdout=${rs.stdout} stderr=${rs.stderr}`).toBe(0);
    expect(json(rs.stdout)).toEqual({ dry_run: true, would_delete: '<your-account>/thing' });
    expect(last).toBeNull();
  });
});
