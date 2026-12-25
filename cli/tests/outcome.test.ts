import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi outcome（照做结果，2026-12-25 定案由 mark 改名）：set / unset / list 的本地预检、
 * 各打各的路由、应答原样透传、旧 hub 识别（404 无 code / 405 → E_HUB_UNSUPPORTED）与
 * 统一错误出口（E_OUTCOME_SELF 3、E_OUTCOME_WIP 1 带过渡态提示、E_SCOPE 3 带重登 hint、
 * 422 → 1 带 hub 的 hint）、未登录零请求。referencing 已废除——本地按非法取值拦下。
 * 本地 mock hub 打桩四条照做结果路由，凭据直写配置家——与 discover.test.ts 同构。
 */

const ME = 'tester';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
/** 发给 hub 的路径段：带 sha256: 前缀的全形哈希做 URL 编码（冒号成了 %3A） */
const FULL = (hex: string): string => encodeURIComponent(`sha256:${hex}`);

type Row = Record<string, unknown>;

/** 各路由计划的应答：{ status, body }；'unsupported404'＝404 不带 code（旧 hub）、'unsupported405'＝405 */
type Planned = { status: number; body: Row } | 'unsupported404' | 'unsupported405';
const OK = (body: Row): Planned => ({ status: 200, body });

let server: http.Server;
let baseUrl: string;
/** 照做结果路由收到的每次请求：method、path、query、body（PUT/DELETE 才有）、是否带 Authorization */
let outcomeRequests: { method: string; path: string; query: string; body: Row | null; authed: boolean }[];
let putPlanned: Planned;
let deletePlanned: Planned;
let listPlanned: Planned;
let minePlanned: Planned;

/** 契约第 3 节的夹具形状（PUT 200 / DELETE 200 / 两个 GET 200） */
const OUTCOME_VIEW = {
  state: 'useful',
  note: 'worked on my machine',
  refs: [{ hash: HASH_B, role: 'source' }],
  created_at: '2026-12-25T01:00:00.000Z',
  state_changed_at: '2026-12-25T01:00:00.000Z',
};
const COUNTS = { useful: 5, not_useful: 1 };
const PUT_200 = { hash: `sha256:${HASH_A}`, action: 'created', outcome: OUTCOME_VIEW, counts: COUNTS };
const DELETE_200 = { hash: `sha256:${HASH_A}`, action: 'deleted' };
const DELETE_NONE_200 = { hash: `sha256:${HASH_A}`, action: 'none' };
const LIST_200 = {
  hash: `sha256:${HASH_A}`,
  counts: COUNTS,
  mine: null,
  total: 2,
  page: 1,
  limit: 20,
  results: [
    {
      author: { account_name: 'alice' },
      state: 'useful',
      note: 'worked for me',
      refs: [{ hash: HASH_B, role: 'source', name: null }],
      created_at: '2026-12-25T01:00:00.000Z',
      state_changed_at: '2026-12-25T01:00:00.000Z',
    },
  ],
};
const MINE_200 = {
  total: 1,
  page: 1,
  limit: 20,
  results: [{ ...OUTCOME_VIEW, target_node_hash: `sha256:${HASH_A}`, target_name: 'Install CPU' }],
};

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
  const port = await freePort();
  outcomeRequests = [];
  putPlanned = OK(PUT_200);
  deletePlanned = OK(DELETE_200);
  listPlanned = OK(LIST_200);
  minePlanned = OK(MINE_200);
  server = http.createServer(async (req, res) => {
    const authed = (req.headers.authorization ?? '').startsWith('Bearer mock-');
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = u.pathname;
    // GET /api/v1/pop/outcomes/mine（我的照做结果清单）——先认精确路径，别被 <hash>/outcomes/mine 吞掉
    if (p === '/api/v1/pop/outcomes/mine' && req.method === 'GET') {
      outcomeRequests.push({ method: req.method, path: p, query: u.search, body: null, authed });
      if (minePlanned === 'unsupported404') {
        respond(res, 404, { error: 'Not found' });
        return;
      }
      if (minePlanned === 'unsupported405') {
        respond(res, 405, { error: 'Method not allowed' });
        return;
      }
      respond(res, minePlanned.status, minePlanned.body);
      return;
    }
    const nodeOutcomesMine = /^\/api\/v1\/pop\/([^/]+)\/outcomes\/mine$/.exec(p);
    if (nodeOutcomesMine && (req.method === 'PUT' || req.method === 'DELETE')) {
      const body = JSON.parse((await readBody(req)) || '{}') as Row;
      outcomeRequests.push({ method: req.method, path: p, query: u.search, body, authed });
      const planned = req.method === 'PUT' ? putPlanned : deletePlanned;
      if (planned === 'unsupported404') {
        respond(res, 404, { error: 'Not found' });
        return;
      }
      if (planned === 'unsupported405') {
        respond(res, 405, { error: 'Method not allowed' });
        return;
      }
      respond(res, planned.status, planned.body);
      return;
    }
    const nodeOutcomes = /^\/api\/v1\/pop\/([^/]+)\/outcomes$/.exec(p);
    if (nodeOutcomes && req.method === 'GET') {
      outcomeRequests.push({ method: req.method, path: p, query: u.search, body: null, authed });
      if (listPlanned === 'unsupported404') {
        respond(res, 404, { error: 'Not found' });
        return;
      }
      if (listPlanned === 'unsupported405') {
        respond(res, 405, { error: 'Method not allowed' });
        return;
      }
      respond(res, listPlanned.status, listPlanned.body);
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

/** mock hub + 已登录凭据的配置家；scope 覆盖默认（E_SCOPE 用例给只读凭据）；anonymous=true 只配 remote 不写凭据 */
async function hubHome(anonymous = false, scope = 'practice:read practice:write practice:delete'): Promise<string> {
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
        scope,
        client_name: 'practi cli',
        access_token: 'mock-access',
        refresh_token: 'mock-refresh',
        expires_at: Date.now() + 3_600_000,
      }),
    );
  }
  return dir;
}

describe('practi outcome：本地预检与命令面', () => {
  it('不带子命令 → 64，usage 是 practi outcome <subcommand>，零请求', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    const r = await pop(home, ['outcome']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_USAGE');
    expect(body.usage).toBe('practi outcome <subcommand>');
    expect(outcomeRequests).toEqual([]);
  });

  it('本地预检各一条 → 64、零请求（不发任何请求）；referencing 按非法取值拦下', async () => {
    const home = await hubHome();
    const cases: { args: string[]; message: RegExp }[] = [
      { args: ['outcome', 'set', 'a'.repeat(63), '--state', 'useful'], message: /full node hash/ }, // 哈希不足 64 位
      { args: ['outcome', 'set', HASH_A], message: /--state expects useful or not_useful — got ""/ }, // --state 缺
      { args: ['outcome', 'set', HASH_A, '--state', 'banned'], message: /--state expects useful or not_useful — got "banned"/ }, // --state 错值
      { args: ['outcome', 'set', HASH_A, '--state', 'referencing'], message: /--state expects useful or not_useful — "referencing" was removed/ }, // 已废除的状态
      { args: ['outcome', 'set', HASH_A, '--state', 'not_useful', '--ref', `${HASH_B}:source`], message: /not_useful needs a reason and at least one --ref/ }, // 缺 --note
      { args: ['outcome', 'set', HASH_A, '--state', 'not_useful', '--note', 'did not help'], message: /not_useful needs a reason and at least one --ref/ }, // 缺 --ref
      {
        args: [
          'outcome',
          'set',
          HASH_A,
          '--state',
          'useful',
          ...Array.from({ length: 9 }, (_, i) => ['--ref', `${(i + 1).toString(16).repeat(64)}:source`]).flat(),
        ],
        message: /--ref is limited to 8 — got 9/,
      }, // --ref 九条
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--note', 'x'.repeat(201)], message: /--note is limited to 200 characters — got 201/ }, // 201 码点
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--note', ''], message: /--note must not be empty/ }, // 空串
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--ref', `${HASH_B}:blocked`], message: /--ref expects <hash>:<role>\[:<text>\]/ }, // role 不在四值
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--ref', 'nohash:source'], message: /--ref expects <hash>:<role>\[:<text>\]/ }, // 引用哈希不是 64 位
      { args: ['outcome', 'unset', 'z'.repeat(64)], message: /outcome unset takes a full node hash/ }, // unset 的哈希
      { args: ['outcome', 'list', HASH_A.slice(0, 40)], message: /outcome list takes a full node hash/ }, // list 的哈希
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--mine'], message: /--mine does not belong to outcome set/ }, // 别的子命令的选项
      { args: ['outcome', 'set', HASH_A, '--state', 'useful', '--page', '2'], message: /--page does not belong to outcome set/ },
      { args: ['outcome', 'unset', HASH_A, '--state', 'useful'], message: /--state does not belong to outcome unset/ },
      { args: ['outcome', 'list', HASH_A, '--state', 'useful'], message: /--state does not belong to outcome list/ },
      { args: ['outcome', 'list', '--mine', '--note', 'x'], message: /--note does not belong to outcome list/ },
      {
        args: ['outcome', 'set', HASH_A, '--state', 'useful', '--ref', `${HASH_B}:blocker:${'y'.repeat(201)}`],
        message: /--ref description is limited to 200 characters — got 201/,
      }, // 引用描述超长
    ];
    for (const c of cases) {
      outcomeRequests = [];
      const r = await pop(home, c.args);
      expect(r.code, c.args.join(' ')).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code, c.args.join(' ')).toBe('E_USAGE');
      expect(body.message, c.args.join(' ')).toMatch(c.message);
      expect(body.usage, c.args.join(' ')).toContain('practi outcome');
      expect(outcomeRequests, `zero requests: ${c.args.join(' ')}`).toEqual([]);
    }
  });

  it('outcome list 的 <hash> 与 --mine 同给 → 64、零请求；--page 不是正整数 → 64、零请求', async () => {
    const home = await hubHome();
    for (const args of [
      ['outcome', 'list', HASH_A, '--mine'],
      ['outcome', 'list', HASH_A, '--page', '0'],
      ['outcome', 'list', HASH_A, '--page', 'abc'],
      ['outcome', 'list', '--mine', '--page', '1.5'],
    ]) {
      outcomeRequests = [];
      const r = await pop(home, args);
      expect(r.code, args.join(' ')).toBe(64);
      expect(json(r.stdout).error.code, args.join(' ')).toBe('E_USAGE');
      expect(outcomeRequests, args.join(' ')).toEqual([]);
    }
  });
});

describe('practi outcome set / unset：写路由', () => {
  it('set 成功：PUT 的路径、方法、请求体正确；stdout 是 hub 应答原样；退出 0', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    putPlanned = OK(PUT_200);
    const r = await pop(home, ['outcome', 'set', `sha256:${HASH_A}`, '--state', 'useful']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(outcomeRequests).toHaveLength(1);
    // hub 端点只认带 sha256: 前缀的全形哈希（带冒号，做 URL 编码）——CLI 面子上前缀可省，发出去一律补上
    expect(outcomeRequests[0]).toMatchObject({ method: 'PUT', path: `/api/v1/pop/${FULL(HASH_A)}/outcomes/mine`, query: '', authed: true });
    // 没给的 note、refs 不进请求体
    expect(outcomeRequests[0]!.body).toEqual({ state: 'useful' });
    // stdout 是 hub 应答原样（不改字段名、不挑字段）
    expect(json(r.stdout)).toEqual(PUT_200);
    expect(r.stderr).toBe('');
  });

  it('set 带 note 与 ref：哈希一律补上 sha256: 前缀、描述可含冒号；请求体照契约第 3 节', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    // --ref 的描述里的引号是 shell 书写建议（契约第 6 节的 [:"<text>"]），CLI 收到的是去壳后的原文
    const r = await pop(home, [
      'outcome',
      'set',
      HASH_A,
      '--state',
      'not_useful',
      '--note',
      'step 3 did not work',
      '--ref',
      `${HASH_B}:blocker:stuck at: the chmod part`,
      '--ref',
      `sha256:${'c'.repeat(64)}:replacement:used nvm instead`,
      '--ref',
      `${'d'.repeat(64)}:context:`, // 冒号后面没写＝没有描述，请求体里不带 note
    ]);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(outcomeRequests[0]!.body).toEqual({
      state: 'not_useful',
      note: 'step 3 did not work',
      refs: [
        { hash: `sha256:${HASH_B}`, role: 'blocker', note: 'stuck at: the chmod part' },
        { hash: `sha256:${'c'.repeat(64)}`, role: 'replacement', note: 'used nvm instead' },
        { hash: `sha256:${'d'.repeat(64)}`, role: 'context' },
      ],
    });
  });

  it('unset：DELETE 同一路由；action "deleted" 与 "none" 都退出 0（撤回是幂等的）', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    deletePlanned = OK(DELETE_200);
    const gone = await pop(home, ['outcome', 'unset', HASH_A]);
    expect(gone.code).toBe(0);
    expect(outcomeRequests).toHaveLength(1);
    expect(outcomeRequests[0]).toMatchObject({ method: 'DELETE', path: `/api/v1/pop/${FULL(HASH_A)}/outcomes/mine`, authed: true });
    expect(json(gone.stdout)).toEqual(DELETE_200);

    outcomeRequests = [];
    deletePlanned = OK(DELETE_NONE_200);
    const none = await pop(home, ['outcome', 'unset', HASH_A]);
    expect(none.code).toBe(0);
    expect(json(none.stdout)).toEqual(DELETE_NONE_200);
  });
});

describe('practi outcome list：两条读路由', () => {
  it('list <hash> 与 list --mine 各打各的路由；stdout 原样；list <hash> 未登录也以匿名发', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    listPlanned = OK(LIST_200);
    const one = await pop(home, ['outcome', 'list', HASH_A]);
    expect(one.code, `stderr=${one.stderr}`).toBe(0);
    expect(outcomeRequests).toHaveLength(1);
    expect(outcomeRequests[0]).toMatchObject({ method: 'GET', path: `/api/v1/pop/${FULL(HASH_A)}/outcomes`, query: '', authed: true });
    expect(json(one.stdout)).toEqual(LIST_200);

    outcomeRequests = [];
    minePlanned = OK(MINE_200);
    const mine = await pop(home, ['outcome', 'list', '--mine']);
    expect(mine.code, `stderr=${mine.stderr}`).toBe(0);
    expect(outcomeRequests).toHaveLength(1);
    expect(outcomeRequests[0]).toMatchObject({ method: 'GET', path: '/api/v1/pop/outcomes/mine', query: '', authed: true });
    expect(json(mine.stdout)).toEqual(MINE_200);

    // list <hash> 匿名可发（readFetch：从没登录过的配置家以匿名发）
    const anon = await hubHome(true);
    outcomeRequests = [];
    const anonymous = await pop(anon, ['outcome', 'list', HASH_A]);
    expect(anonymous.code, `stderr=${anonymous.stderr}`).toBe(0);
    expect(outcomeRequests).toHaveLength(1);
    expect(outcomeRequests[0]).toMatchObject({ method: 'GET', path: `/api/v1/pop/${FULL(HASH_A)}/outcomes`, authed: false });
    expect(json(anonymous.stdout)).toEqual(LIST_200);
  });

  it('--page 透传（缺省不发这个参数）', async () => {
    const home = await hubHome();
    outcomeRequests = [];
    await pop(home, ['outcome', 'list', HASH_A, '--page', '2']);
    expect(outcomeRequests[0]!.query).toBe('?page=2');
    outcomeRequests = [];
    await pop(home, ['outcome', 'list', '--mine', '--page', '3']);
    expect(outcomeRequests[0]!.query).toBe('?page=3');
    outcomeRequests = [];
    await pop(home, ['outcome', 'list', HASH_A]);
    expect(outcomeRequests[0]!.query).toBe('');
  });
});

describe('practi outcome：旧 hub 与统一错误出口', () => {
  it('旧 hub：404 无 code、405 → E_HUB_UNSUPPORTED 退出 1（message 不带版本号）', async () => {
    const home = await hubHome();
    putPlanned = 'unsupported404';
    const set = await pop(home, ['outcome', 'set', HASH_A, '--state', 'useful']);
    putPlanned = OK(PUT_200);
    expect(set.code).toBe(1);
    const setBody = json(set.stdout).error;
    expect(setBody.code).toBe('E_HUB_UNSUPPORTED');
    expect(setBody.message).toBe('this hub does not have outcomes yet — nothing was reported; wait for the hub to upgrade');
    expect(setBody.message).not.toMatch(/v?\d+\.\d+/);

    deletePlanned = 'unsupported405';
    const unset = await pop(home, ['outcome', 'unset', HASH_A]);
    deletePlanned = OK(DELETE_200);
    expect(unset.code).toBe(1);
    expect(json(unset.stdout).error.code).toBe('E_HUB_UNSUPPORTED');

    listPlanned = 'unsupported404';
    const list = await pop(home, ['outcome', 'list', HASH_A]);
    listPlanned = OK(LIST_200);
    expect(list.code).toBe(1);
    expect(json(list.stdout).error.code).toBe('E_HUB_UNSUPPORTED');

    minePlanned = 'unsupported404';
    const mine = await pop(home, ['outcome', 'list', '--mine']);
    minePlanned = OK(MINE_200);
    expect(mine.code).toBe(1);
    expect(json(mine.stdout).error.code).toBe('E_HUB_UNSUPPORTED');
  });

  it('404 带 code（节点查无）→ 不报不支持，照 hub 的码、退出 1', async () => {
    const home = await hubHome();
    putPlanned = { status: 404, body: { code: 'E_NOT_FOUND', message: 'Document not found or not readable' } };
    const r = await pop(home, ['outcome', 'set', HASH_A, '--state', 'useful']);
    putPlanned = OK(PUT_200);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_NOT_FOUND');
    expect(body.status).toBe(404);
    expect(body.message).toMatch(/Document not found or not readable/);
  });

  it('E_OUTCOME_SELF 403 → 退出 3，不给重登提示；E_SCOPE 403 → 3 且 hint 是重登命令', async () => {
    const home = await hubHome();
    putPlanned = { status: 403, body: { code: 'E_OUTCOME_SELF', message: 'you are on the author side of this practice' } };
    const self = await pop(home, ['outcome', 'set', HASH_A, '--state', 'useful']);
    putPlanned = OK(PUT_200);
    expect(self.code).toBe(3);
    const selfBody = json(self.stdout).error;
    expect(selfBody.code).toBe('E_OUTCOME_SELF');
    expect(selfBody.hint).toBeUndefined();

    const readonly = await hubHome(false, 'practice:read');
    putPlanned = { status: 403, body: { code: 'E_SCOPE', message: 'this token cannot report outcomes — Requires scope: practice:write' } };
    const scope = await pop(readonly, ['outcome', 'set', HASH_A, '--state', 'useful']);
    putPlanned = OK(PUT_200);
    expect(scope.code).toBe(3);
    const scopeBody = json(scope.stdout).error;
    expect(scopeBody.code).toBe('E_SCOPE');
    expect(scopeBody.hint).toContain('practi login --scopes "');
    expect(scopeBody.hint).toContain('practice:write');
  });

  it('E_OUTCOME_WIP 409 → 退出 1，hint 是过渡态那句（做完之前不能报告照做结果）', async () => {
    const home = await hubHome();
    putPlanned = { status: 409, body: { code: 'E_OUTCOME_WIP', message: 'the practice is marked work in progress' } };
    const r = await pop(home, ['outcome', 'set', HASH_A, '--state', 'useful']);
    putPlanned = OK(PUT_200);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_OUTCOME_WIP');
    expect(body.status).toBe(409);
    expect(body.hint).toBe('这篇实践标为未完成，做完之前不能报告照做结果');
  });

  it('E_CONTENT_REJECTED 422 → 退出 1，hub 的 hint 原样带出', async () => {
    const home = await hubHome();
    putPlanned = { status: 422, body: { code: 'E_CONTENT_REJECTED', message: 'the text did not pass content review', hint: 'rephrase the note and retry' } };
    const r = await pop(home, ['outcome', 'set', HASH_A, '--state', 'useful', '--note', 'buy my stuff at http://x']);
    putPlanned = OK(PUT_200);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_CONTENT_REJECTED');
    expect(body.hint).toBe('rephrase the note and retry');
  });
});

describe('practi outcome：未登录', () => {
  it('set、unset、list --mine 未登录 → 退出 2、零请求（list <hash> 除外，匿名可发）', async () => {
    const anon = await hubHome(true);
    for (const args of [
      ['outcome', 'set', HASH_A, '--state', 'useful'],
      ['outcome', 'unset', HASH_A],
      ['outcome', 'list', '--mine'],
    ]) {
      outcomeRequests = [];
      const r = await pop(anon, args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(json(r.stdout).error.code, args.join(' ')).toBe('E_NOT_LOGGED_IN');
      expect(outcomeRequests, `zero requests: ${args.join(' ')}`).toEqual([]);
    }
  });
});
