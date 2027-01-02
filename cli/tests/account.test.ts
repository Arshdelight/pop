import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blobHash } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi account list / use / set / avatar（2026-12-08 issue #6、#7）：身份切换与资料编辑。
 * 本地假 hub 照 hub 接口事实实现端点（PATCH profile、GET me、头像上传会话三步：
 * POST …/avatar/uploads 发起 → PUT /oss-mock/:id 直传 → POST …/uploads/:id/complete），
 * 记下每个请求的方法、路径、体、content-type 与 Bearer；身份文件与当前指针用真实凭据布局
 * 落盘后断言。account list / use 纯本地，不碰网络。全部走 127.0.0.1，不碰真实网络。
 */

interface MockRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  /** 原始字节（直传字节断言用；只有 application/json 的体按 JSON 解释） */
  rawBody: Buffer;
  contentType: string | null;
  bearer: string;
}

let server: http.Server;
let baseUrl: string;
/** hub 侧的现用账号名（GET me 的应答用） */
let currentName: string;
let requests: MockRequest[];
/** 一次性失败：下一个请求回这个状态与体（429 bioAttemptLimit / 400 审核拒绝等） */
let nextError: { status: number; body: Record<string, unknown> } | null;
/** 一次性改写：下一个 avatar 完成请求成功时回这个体（默认带 avatarUrl；置 {} 测缺键） */
let nextAvatarBody: Record<string, unknown> | null;
/** 一次性失败：下一次 OSS 直传回这个状态（直传被存储拒的用例用） */
let ossFailOnce: number | null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function resetHub(name = 'liz'): void {
  currentName = name;
  requests = [];
  nextError = null;
  nextAvatarBody = null;
  ossFailOnce = null;
}

function oauthIdentity(username: string): Record<string, unknown> {
  return {
    schema: 1,
    kind: 'oauth',
    username,
    hub: baseUrl,
    client_id: 'mock-client',
    resource: `${baseUrl}/cli`,
    scope: 'practice:read practice:write profile:write',
    client_name: 'practi cli',
    access_token: 'liz-access',
    refresh_token: 'liz-refresh',
    expires_at: Date.now() + 3_600_000,
  };
}

function akIdentity(username: string): Record<string, unknown> {
  return { schema: 1, kind: 'ak', username, hub: baseUrl, access_token: 'amy-ak-token' };
}

/** 身份文件与当前指针照真实布局落盘（current 传 null ＝ 无指针的未登录形态） */
async function home(identities: Record<string, unknown>[], current: string | null): Promise<string> {
  resetHub();
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  for (const identity of identities) {
    fs.writeFileSync(
      path.join(dir, 'accounts', `${identity.username as string}.json`),
      `${JSON.stringify(identity, null, 2)}\n`,
    );
  }
  if (current !== null) {
    fs.writeFileSync(path.join(dir, 'accounts', 'current.json'), `${JSON.stringify({ username: current }, null, 2)}\n`);
  }
  return dir;
}

function currentPointer(homeDir: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(homeDir, 'accounts', 'current.json'), 'utf8')) as {
      username?: unknown;
    };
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
      const rawBody = Buffer.concat(chunks);
      const p = (req.url ?? '').split('?')[0];
      const isJson = (req.headers['content-type'] ?? '').includes('application/json');
      // 只有 JSON 的体按 JSON 解释（直传的 octet-stream 字节保持原样供断言）
      let body: Record<string, unknown> = {};
      if (isJson && rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      requests.push({
        method: req.method ?? '',
        path: p,
        body,
        rawBody,
        contentType: typeof req.headers['content-type'] === 'string' ? (req.headers['content-type'] as string) : null,
        bearer,
      });

      // OSS 直传 mock（预签名通道）：放在一切检查之前——直传绝不带 Authorization，
      // 请求头与字节已在 requests 里记下供用例断言
      const ossMatch = /^\/oss-mock\/([^/]+)$/.exec(p);
      if (ossMatch !== null && req.method === 'PUT') {
        if (ossFailOnce !== null) {
          const status = ossFailOnce;
          ossFailOnce = null;
          respond(res, status, { code: 'E_SIGNATURE_MISMATCH', message: 'the request signature does not match' });
          return;
        }
        respond(res, 200, { ok: true });
        return;
      }

      if (nextError !== null) {
        const fail = nextError;
        nextError = null;
        respond(res, fail.status, fail.body);
        return;
      }
      // 改资料：回 { bio, role }（bio 原样回显；昵称已退役，hub 不再回 profileUsername）
      if (req.method === 'PATCH' && p === '/api/auth/profile') {
        respond(res, 200, {
          bio: typeof body.bio === 'string' ? body.bio : 'old bio',
          role: 'user',
        });
        return;
      }
      // 头像上传会话（照 hub 契约）：发起回短时直传链接（指向本 hub 的 /oss-mock/:id），
      // 完成回 { avatarUrl }（体可被一次性改写）
      if (req.method === 'POST' && p === '/api/auth/avatar/uploads') {
        const id = randomBytes(16).toString('hex');
        respond(res, 200, {
          upload_id: id,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          upload: { url: `${baseUrl}/oss-mock/${id}`, method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' } },
        });
        return;
      }
      const avatarComplete = /^\/api\/auth\/avatar\/uploads\/([^/]+)\/complete$/.exec(p);
      if (avatarComplete !== null && req.method === 'POST') {
        const reply = nextAvatarBody ?? { avatarUrl: `${baseUrl}/avatars/liz.webp` };
        nextAvatarBody = null;
        respond(res, 200, reply);
        return;
      }
      if (req.method === 'GET' && p === '/api/auth/me') {
        respond(res, 200, { username: currentName });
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

describe('practi account list', () => {
  it('零身份：identities 空数组、退出 0，一个请求都不发（未登录也能跑）', async () => {
    const dir = await home([], null);
    const r = await pop(dir, ['account', 'list']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ identities: [] });
    expect(requests).toHaveLength(0);
  });

  it('两个身份：按字母序、kind 正确、只有当前那一个 current: true', async () => {
    const dir = await home([oauthIdentity('liz'), akIdentity('amy')], 'liz');
    const r = await pop(dir, ['account', 'list']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({
      identities: [
        { username: 'amy', kind: 'ak', hub: baseUrl, current: false },
        { username: 'liz', kind: 'oauth', hub: baseUrl, current: true },
      ],
    });
  });

  it('有身份但没有当前指针（未登录形态）：照常列出，全是 current: false', async () => {
    const dir = await home([oauthIdentity('liz'), akIdentity('amy')], null);
    const r = await pop(dir, ['account', 'list']);
    expect(r.code).toBe(0);
    const identities = json(r.stdout).identities as { username: string; current: boolean }[];
    expect(identities).toHaveLength(2);
    expect(identities.every((i) => i.current === false)).toBe(true);
    expect(requests).toHaveLength(0);
  });
});

describe('practi account use', () => {
  it('切到另一身份：指针变了、stdout { username, current: true }、stderr 有 confirm 提示；ak 身份被选中即报退役错误', async () => {
    const dir = await home([oauthIdentity('liz'), akIdentity('amy')], 'liz');
    const r = await pop(dir, ['account', 'use', 'amy']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ username: 'amy', current: true });
    expect(r.stderr).toContain('run `practi me` to confirm');
    expect(currentPointer(dir)).toBe('amy');
    // 之后不带 --as 的命令解析到 amy——AK 已退役（2026-12-11）：选中即报退役错误（退出 2）、零请求
    const me = await pop(dir, ['me']);
    expect(me.code).toBe(2);
    const meBody = json(me.stdout).error;
    expect(meBody.code).toBe('E_NOT_LOGGED_IN');
    expect(meBody.message).toContain('amy');
    expect(meBody.message).toContain('retired access key');
    expect(meBody.hint).toBe('practi login');
    expect(requests).toHaveLength(0);
  });

  it('名字不分大小写：AMY → amy', async () => {
    const dir = await home([oauthIdentity('liz'), akIdentity('amy')], 'liz');
    const r = await pop(dir, ['account', 'use', 'AMY']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout)).toEqual({ username: 'amy', current: true });
    expect(currentPointer(dir)).toBe('amy');
  });

  it('不存在的名字 → 64、E_USAGE 带 usage，message 列出可用的名字；不发请求', async () => {
    const dir = await home([oauthIdentity('liz'), akIdentity('amy')], 'liz');
    const r = await pop(dir, ['account', 'use', 'ghost']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.usage).toBe('practi account use <name>');
    expect(body.message).toContain('no stored identity called "ghost"');
    expect(body.message).toContain('liz');
    expect(body.message).toContain('amy');
    expect(requests).toHaveLength(0);
    expect(currentPointer(dir)).toBe('liz'); // 指针没动
  });
});

describe('practi account set', () => {
  it('只带 --bio：PATCH 体只有 bio；stdout 是账号名与 hub 回的 bio', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const r = await pop(dir, ['account', 'set', '--bio', 'tea, mostly']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/auth/profile',
      body: { bio: 'tea, mostly' },
      bearer: 'liz-access',
    });
    expect(requests[0]!.contentType).toBe('application/json');
    expect(json(r.stdout)).toEqual({ username: 'liz', bio: 'tea, mostly' });
  });

  it('空串＝清空：bio 发空串（与网页端一致）', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const r = await pop(dir, ['account', 'set', '--bio', '']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ bio: '' });
    expect(json(r.stdout).bio).toBe('');
  });

  it('超长在本地被拦：64、E_USAGE，请求都不发', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const before = requests.length;
    const r = await pop(dir, ['account', 'set', '--bio', 'a'.repeat(101)]);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.usage).toBe('practi account set [--bio <text>]');
    expect(requests.length).toBe(before);
  });

  it('一个选项都不给 → 64、E_USAGE', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const r = await pop(dir, ['account', 'set']);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
    expect(requests).toHaveLength(0);
  });

  it('hub 回 429 带 code → 1，错误对象里是 hub 的 code、status 与 message', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    nextError = { status: 429, body: { code: 'bioAttemptLimit', message: 'too many bio edits this week' } };
    const r = await pop(dir, ['account', 'set', '--bio', 'new']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('bioAttemptLimit');
    expect(body.status).toBe(429);
    expect(body.message).toContain('hub returned HTTP 429 (bioAttemptLimit) — too many bio edits this week');
  });
});

describe('practi account avatar', () => {
  const PNG_BYTES = Buffer.from('PNGDATA-for-practi-avatar-test-0123456789', 'utf8');

  function writeAvatar(dir: string, name: string, bytes: Buffer): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }

  it('成功：上传会话三步——发起 body { hash, size, mime }（hash＝文件字节的 blobHash）→ 直传字节（octet-stream、无 Authorization）→ 完成；stdout 带 avatar_url', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const file = writeAvatar(dir, 'avatar.png', PNG_BYTES);
    const r = await pop(dir, ['account', 'avatar', file]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(requests).toHaveLength(3);
    // 第 1 步：发起（带凭据）
    const initiate = requests[0]!;
    expect(initiate.method).toBe('POST');
    expect(initiate.path).toBe('/api/auth/avatar/uploads');
    expect(initiate.bearer).toBe('liz-access');
    expect(initiate.body).toEqual({ hash: blobHash(PNG_BYTES), size: PNG_BYTES.length, mime: 'image/png' });
    // 第 2 步：直传（OSS 域——content-type 照签发原样、绝不带 Authorization、体＝文件字节）
    const oss = requests[1]!;
    const ossId = /^\/oss-mock\/([^/]+)$/.exec(oss.path)![1]!;
    expect(oss.method).toBe('PUT');
    expect(oss.contentType).toBe('application/octet-stream');
    expect(oss.bearer).toBe('');
    expect(oss.rawBody.equals(PNG_BYTES)).toBe(true);
    // 第 3 步：完成打到 <发起地址>/<upload_id>/complete（带凭据）
    const complete = requests[2]!;
    expect(complete.method).toBe('POST');
    expect(complete.path).toBe(`/api/auth/avatar/uploads/${ossId}/complete`);
    expect(complete.bearer).toBe('liz-access');
    expect(json(r.stdout)).toEqual({ username: 'liz', avatar_url: `${baseUrl}/avatars/liz.webp` });
  });

  it('直传被存储拒（403）→ 1、E_UPLOAD_FAILED，hint 提示重跑；完成步不再发', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const file = writeAvatar(dir, 'avatar.png', PNG_BYTES);
    ossFailOnce = 403;
    const r = await pop(dir, ['account', 'avatar', file]);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_UPLOAD_FAILED');
    expect(body.message).toContain('the direct upload was refused by the storage service (HTTP 403)');
    expect(body.hint).toBe('run the command again');
    expect(requests.filter((q) => q.path.endsWith('/complete'))).toHaveLength(0);
  });

  it('文件不存在／为空／超大／扩展名不对 → 64、E_USAGE，请求都不发', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const missing = await pop(dir, ['account', 'avatar', path.join(dir, 'nope.png')]);
    expect(missing.code).toBe(64);
    expect(json(missing.stdout).error.code).toBe('E_USAGE');

    const empty = writeAvatar(dir, 'empty.png', Buffer.alloc(0));
    const emptyRun = await pop(dir, ['account', 'avatar', empty]);
    expect(emptyRun.code).toBe(64);
    expect(json(emptyRun.stdout).error.code).toBe('E_USAGE');

    const big = writeAvatar(dir, 'big.png', Buffer.alloc(5 * 1024 * 1024 + 1));
    const bigRun = await pop(dir, ['account', 'avatar', big]);
    expect(bigRun.code).toBe(64);
    expect(json(bigRun.stdout).error.code).toBe('E_USAGE');
    expect(json(bigRun.stdout).error.message).toContain('5 MB');

    const text = writeAvatar(dir, 'notes.txt', Buffer.from('plain text', 'utf8'));
    const textRun = await pop(dir, ['account', 'avatar', text]);
    expect(textRun.code).toBe(64);
    expect(json(textRun.stdout).error.code).toBe('E_USAGE');

    expect(requests).toHaveLength(0);
  });

  it('hub 回 400（审核拒绝）→ 1，错误带 hub 的原话', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const file = writeAvatar(dir, 'avatar.png', PNG_BYTES);
    nextError = { status: 400, body: { error: 'image rejected by moderation' } };
    const r = await pop(dir, ['account', 'avatar', file]);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_ERROR');
    expect(body.status).toBe(400);
    expect(body.message).toContain('hub returned HTTP 400 — image rejected by moderation');
  });

  it('2xx 但应答没有 avatarUrl → 1、E_HUB_ERROR', async () => {
    const dir = await home([oauthIdentity('liz')], 'liz');
    const file = writeAvatar(dir, 'avatar.png', PNG_BYTES);
    nextAvatarBody = { role: 'user' };
    const r = await pop(dir, ['account', 'avatar', file]);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_HUB_ERROR');
    expect(body.message).toContain('no avatarUrl');
  });
});

describe('practi account 帮助', () => {
  it('`practi --help` 与 `practi account --help` 都列出四个新子命令', async () => {
    const dir = tempDataDir();
    await init(dir);
    const general = await pop(dir, ['--help']);
    expect(general.code).toBe(0);
    for (const usage of [
      'practi account rename <new-name> [--code <code>]',
      'practi account set [--bio <text>]',
      'practi account avatar <file>',
      'practi account list',
      'practi account use <name>',
    ]) {
      expect(general.stdout, usage).toContain(usage);
    }
    const parent = await pop(dir, ['account', '--help']);
    expect(parent.code).toBe(0);
    expect(parent.stdout).toContain('practi account use <name>');
    expect(parent.stdout).toContain('the identities stored on this machine, with the current one marked');
    expect(parent.stdout).toContain('upload a profile picture (png, jpeg, webp or gif, up to 5 MB)');
  });
});
