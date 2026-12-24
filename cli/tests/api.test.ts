import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl, type PopOptions, type PopResult } from './helpers.js';

/**
 * practi api（4c-1）：调 hub 任意接口的通用命令。本地假 hub 记下方法/路径/头/体，按路由
 * 回固定应答——2xx 应答体逐字节原样输出（含非 JSON 与空体），非 2xx 走统一错误出口
 * （404 带 code → 1、403 → 3），用法错 64，未登录 2。全部走 127.0.0.1，不碰真实网络。
 */

interface Recorded {
  method: string;
  path: string;
  authorization: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let server: http.Server;
let baseUrl: string;
let requests: Recorded[] = [];

function respondBytes(res: http.ServerResponse, status: number, body: Buffer | string, contentType?: string): void {
  res.writeHead(status, contentType !== undefined ? { 'content-type': contentType } : {});
  res.end(body);
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  respondBytes(res, status, JSON.stringify(body), 'application/json');
}

/** mock hub + 已登录凭据（legacy 单文件，token 新鲜不触发续签）的配置家 */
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
      scope: 'practice:read practice:write',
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
      if (auth !== 'Bearer mock-access') {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const p = req.url ?? '';
      requests.push({
        method: req.method ?? '',
        path: p,
        authorization: auth,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });

      if (req.method === 'GET' && p === '/api/v1/pop/raw') {
        respondBytes(res, 200, 'hello, world', 'text/plain');
        return;
      }
      if (req.method === 'GET' && p === '/api/v1/pop/empty') {
        respondBytes(res, 200, '');
        return;
      }
      if (p === '/api/v1/missing') {
        respond(res, 404, { code: 'E_INSTANCE_NOT_FOUND', message: 'no such instance' });
        return;
      }
      if (p === '/api/v1/forbidden') {
        respond(res, 403, { code: 'E_SCOPE', message: 'Requires scope: practice:delete' });
        return;
      }
      if (p === '/api/v1/invalid') {
        // hub v0.7.10 起协议校验的 422 带 hint（SDK 的一句“怎么改”）
        respond(res, 422, {
          error: '$.children[1]: from-label "@hot water" names no node in this document',
          code: 'E_SCHEMA',
          path: '$.children[1]',
          hint: 'a label is the name of the step that produces this input, never the name of its output',
        });
        return;
      }
      if (p === '/api/v1/forbidden-with-hint') {
        respond(res, 403, { code: 'E_SCOPE', message: 'Requires scope: practice:delete', hint: 'hub says: ask an admin' });
        return;
      }
      respond(res, 200, { ok: true });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

describe('practi api', () => {
  it('方法省略 = GET；-f 进查询串（数字、布尔、null、JSON 值的解析各一条）', async () => {
    const home = await hubHome();
    const plain = [
      ['limit=5', 'limit=5'],
      ['verbose=true', 'verbose=true'],
      ['cursor=null', 'cursor=null'],
    ] as const;
    for (const [field, expected] of plain) {
      const r = await pop(home, ['api', '/api/v1/instances', '-f', field]);
      expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
      expect(json(r.stdout)).toEqual({ ok: true });
      const got = requests.at(-1)!;
      expect(got.method).toBe('GET');
      expect(got.path).toBe(`/api/v1/instances?${expected}`);
    }
    const jsonField = await pop(home, ['api', '/api/v1/instances', '-f', 'filter={"tag":"x"}']);
    expect(jsonField.code, `stdout=${jsonField.stdout}`).toBe(0);
    expect(new URLSearchParams(requests.at(-1)!.path.split('?')[1]).get('filter')).toBe('{"tag":"x"}');
  });

  it('-f 在 POST 里进 JSON 体（数字/布尔按类型），content-type application/json', async () => {
    const home = await hubHome();
    const r = await pop(home, ['api', 'POST', '/api/v1/instances', '-f', 'name=demo', '-f', 'private=true', '-f', 'cap=1048576']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ ok: true });
    const got = requests.at(-1)!;
    expect(got.method).toBe('POST');
    expect(JSON.parse(got.body.toString('utf8'))).toEqual({ name: 'demo', private: true, cap: 1048576 });
    expect(got.headers['content-type']).toBe('application/json');
  });

  it('-f 的值：加引号强制成字符串；超出安全整数的数字不转（免丢精度）', async () => {
    const home = await hubHome();
    const r = await pop(home, [
      'api',
      'POST',
      '/api/v1/instances',
      '-f',
      'phone="13800000000"',
      '-f',
      'big=12345678901234567890',
      '-f',
      'ratio=0.5',
    ]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(JSON.parse(requests.at(-1)!.body.toString('utf8'))).toEqual({ phone: '13800000000', big: '12345678901234567890', ratio: 0.5 });
    // 以引号开头但不是 JSON → 用法错
    const broken = await pop(home, ['api', 'POST', '/api/v1/instances', '-f', 'q="unbalanced']);
    expect(broken.code).toBe(64);
    expect(json(broken.stdout).error.code).toBe('E_USAGE');
  });

  it('-H 带上自定义头；试图覆盖 authorization / host → 64，零请求', async () => {
    const home = await hubHome();
    const ok = await pop(home, ['api', '/api/v1/instances', '-H', 'x-custom:yes']);
    expect(ok.code, `stdout=${ok.stdout} stderr=${ok.stderr}`).toBe(0);
    expect(requests.at(-1)!.headers['x-custom']).toBe('yes');
    // 官方的 authorization 照常带（不能被 -H 挤掉）
    expect(requests.at(-1)!.authorization).toBe('Bearer mock-access');

    requests = [];
    const authz = await pop(home, ['api', '/api/v1/instances', '-H', 'authorization:Bearer evil']);
    expect(authz.code).toBe(64);
    expect(json(authz.stdout).error.code).toBe('E_USAGE');
    const host = await pop(home, ['api', '/api/v1/instances', '-H', 'host:evil.example']);
    expect(host.code).toBe(64);
    expect(json(host.stdout).error.code).toBe('E_USAGE');
    expect(requests).toEqual([]);
  });

  it('--input 发文件原文（含 \\x00 的二进制字节一致）；--input - 读 stdin', async () => {
    const home = await hubHome();
    const file = path.join(tempDataDir(), 'blob.bin');
    const payload = Buffer.from([0x00, 0x01, 0xff, 0x41, 0x42]);
    fs.writeFileSync(file, payload);
    const r = await pop(home, ['api', 'PUT', '/api/v1/blobs/abc', '--input', file]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.body.equals(payload)).toBe(true);

    const stdin = await pop(home, ['api', 'POST', '/api/v1/blobs/abc', '--input', '-'], { input: 'raw-stdin-bytes' });
    expect(stdin.code).toBe(0);
    expect(requests.at(-1)!.body.toString('utf8')).toBe('raw-stdin-bytes');
  });

  it('2xx 应答体逐字节原样（非 JSON 一字不差、空体什么都不输出），退出码 0', async () => {
    const home = await hubHome();
    const raw = await pop(home, ['api', '/api/v1/pop/raw']);
    expect(raw.code).toBe(0);
    expect(raw.stdout).toBe('hello, world');
    const empty = await pop(home, ['api', '/api/v1/pop/empty']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe('');
  });

  it('hub 404 带 code → 退出 1、error.code 原样；403 → 3；未登录 → 2、零请求', async () => {
    const home = await hubHome();
    const notFound = await pop(home, ['api', '/api/v1/missing']);
    expect(notFound.code).toBe(1);
    expect(json(notFound.stdout).error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(json(notFound.stdout).error.status).toBe(404);
    const forbidden = await pop(home, ['api', '/api/v1/forbidden']);
    expect(forbidden.code).toBe(3);
    expect(json(forbidden.stdout).error.code).toBe('E_SCOPE');

    const anon = tempDataDir();
    await init(anon);
    useHubUrl(baseUrl);
    requests = [];
    const noAuth = await pop(anon, ['api', '/api/v1/instances']);
    expect(noAuth.code).toBe(2);
    expect(json(noAuth.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    expect(requests).toEqual([]);
  });

  it('hub 应答带 hint（422 协议校验）→ 原样进 error.hint；没带就没有这个键；E_SCOPE 仍是重登命令', async () => {
    const home = await hubHome();
    const invalid = await pop(home, ['api', '/api/v1/invalid']);
    expect(invalid.code).toBe(1);
    expect(json(invalid.stdout).error).toEqual({
      code: 'E_SCHEMA',
      status: 422,
      message: 'hub returned HTTP 422 (E_SCHEMA) — $.children[1]: from-label "@hot water" names no node in this document',
      hint: 'a label is the name of the step that produces this input, never the name of its output',
    });
    const bare = await pop(home, ['api', '/api/v1/missing']);
    expect(json(bare.stdout).error).not.toHaveProperty('hint');
    const scoped = await pop(home, ['api', '/api/v1/forbidden-with-hint']);
    expect(scoped.code).toBe(3);
    expect(json(scoped.stdout).error.hint).toContain('practi login --scopes "');
    expect(json(scoped.stdout).error.hint).not.toContain('hub says');
  });

  it('用法错 → 64：完整网址、-f 与 --input 同用、未知方法、路径不以 / 开头', async () => {
    const home = await hubHome();
    requests = [];
    const fullUrl = await pop(home, ['api', 'https://evil.example/api/v1/instances']);
    expect(fullUrl.code).toBe(64);
    expect(json(fullUrl.stdout).error.code).toBe('E_USAGE');
    expect(json(fullUrl.stdout).error.message).toContain('full URLs are rejected');
    const both = await pop(home, ['api', 'POST', '/api/v1/instances', '-f', 'a=b', '--input', '-']);
    expect(both.code).toBe(64);
    expect(json(both.stdout).error.code).toBe('E_USAGE');
    const badMethod = await pop(home, ['api', 'BREW', '/api/v1/instances']);
    expect(badMethod.code).toBe(64);
    expect(json(badMethod.stdout).error.code).toBe('E_USAGE');
    const noSlash = await pop(home, ['api', 'api/v1/instances']);
    expect(noSlash.code).toBe(64);
    expect(json(noSlash.stdout).error.code).toBe('E_USAGE');
    expect(requests).toEqual([]);
  });

  it('Git Bash 把路径改写成 C:/Program Files/Git/api/v1/… → 还原成 /api/v1/… 再发；别的盘符路径仍是用法错', async () => {
    const home = await hubHome();
    requests = [];
    // 这个参数是 Git Bash 传给 node 时改写出来的形状（测试直接起子进程，不经 shell，所以照原样写）
    const mangled = await pop(home, ['api', 'POST', 'C:/Program Files/Git/api/v1/feedback', '-f', 'detail=hi']);
    expect(mangled.code).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/feedback']);
    expect(JSON.parse(requests[0].body.toString('utf8'))).toEqual({ detail: 'hi' });
    // Git 装在盘符根目录时安装根那一段不存在
    const atDriveRoot = await pop(home, ['api', 'GET', 'C:/api/v1/echo']);
    expect(atDriveRoot.code).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/feedback', 'GET /api/v1/echo']);
    const localFile = await pop(home, ['api', 'GET', 'C:/work/notes.json']);
    expect(localFile.code).toBe(64);
    expect(json(localFile.stdout).error.code).toBe('E_USAGE');
    expect(requests).toHaveLength(2);
  });
});
