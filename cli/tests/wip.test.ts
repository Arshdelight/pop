import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl, writeDoc } from './helpers.js';

/**
 * practi wip（过渡态，POP 3.1.0，2026-12-25 定案）：on / off / 无参状态、根是 action 拒绝、
 * new --wip（骨架与 --from 两条路）、show 与 push 对根带 wip 的说明行（按原句断言）、
 * wip off 后文档哈希回到不带 wip 时的值（用 SDK 算）、推到不认识 wip 的 hub（E_SCHEMA）
 * 带「还不支持」的 hint。wip 命令本身不上网（纯本地）；show / push 用本地 mock hub。
 */

/** 两步的 practice（--from 起稿的素材；哈希是不带 wip 的基准值） */
const PRACTICE_DOC = {
  type: 'practice', name: 'Draft practice', description: 'a practice with two steps', op: 'seq',
  children: [
    { type: 'action', name: 'First step', description: 'the first step', content: 'Do the first part of the work carefully.', outputs: [{ name: 'first done', spec: 'exists' }] },
    { type: 'action', name: 'Second step', description: 'the second step', content: 'Then do the second part of the work carefully.', inputs: [{ name: 'first done', from: '@First step' }], outputs: [{ name: 'second done', spec: 'exists' }] },
  ],
};
/** 单步 action（--from + --wip 拒绝；plain new 的骨架同形） */
const ACTION_DOC = {
  type: 'action', name: 'Lone step', description: 'a single step', content: 'Do the single step of the work carefully.', outputs: [{ name: 'done', spec: 'exists' }],
};
/** mock hub 上的过渡态文档（show 的说明行） */
const WIP_DOC = {
  type: 'practice', name: 'Half-done', description: 'a practice in progress', op: 'seq', wip: true as const,
  children: [{ type: 'action', name: 'Step A', description: 'first step', content: 'Do the first part of the work carefully.', outputs: [{ name: 'part done', spec: 'exists' }] }],
};

const WIP_ON_NOTE = '发布后不进检索，有链接才能看到；做完了跑 practi wip off 再推送';
const WIP_OFF_NOTE = '推送后这是一个新版本，会进检索';
const SHOW_NOTE = '未完成：作者标明这篇还没做完，不进检索';
const PUSH_NOTE = '这篇标为未完成，不进检索；做完了跑 practi wip off 再推送';
const OLD_HUB_HINT = '这个 hub 还不认识“未完成”（wip）';

const OWNER = 'tester';
const NAME = 'wip-p';

type Row = Record<string, unknown>;

let server: http.Server;
let baseUrl: string;
let docs: Map<string, unknown>;
/** `owner/name` → main 支链（新的在先） */
let instances: Map<string, Map<Row>>;
/** POST revisions 的请求体（push 的透传断言用） */
let revisionPosts: Row[];
/** 非空时下一次 POST revisions 回这份应答（E_SCHEMA／旧 hub 用例） */
let failNextRevision: { status: number; body: Row } | null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** mock 状态复位（每个用 show／push 的用例开头调；WIP_DOC 重新入表） */
function resetHub(): void {
  docs = new Map();
  instances = new Map();
  revisionPosts = [];
  failNextRevision = null;
  docs.set(parseDocument(WIP_DOC).rootHash, WIP_DOC);
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  resetHub();
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', baseUrl);
    const p = url.pathname;

    // GET /api/v1/pop/<hash>（show 的哈希源）：匿名可读，放在 401 拦截之前
    const popMatch = /^\/api\/v1\/pop\/([^/]+)$/.exec(p);
    if (popMatch && req.method === 'GET') {
      const ref = decodeURIComponent(popMatch[1]!);
      const doc = docs.get(ref);
      if (doc !== undefined) respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE' });
      else respond(res, 404, { code: 'E_NOT_FOUND', message: 'Document not found or not readable' });
      return;
    }

    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    if (p === '/api/auth/me') {
      respond(res, 200, { username: OWNER });
      return;
    }
    if (p === '/api/v1/instances' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as Row;
      const owner = typeof body.alias === 'string' && body.alias !== '' ? (body.alias as string) : OWNER;
      const key = `${owner}/${body.name as string}`;
      if (instances.has(key)) {
        respond(res, 409, { code: 'E_DUPLICATE', message: 'duplicate' });
        return;
      }
      instances.set(key, new Map([['main', []]]));
      respond(res, 201, { id: 'inst-wip', name: body.name, visibility: 'PRIVATE', owner, owner_kind: 'profile' });
      return;
    }
    const viewMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (viewMatch && req.method === 'GET') {
      const [, owner, name] = viewMatch;
      const branches = instances.get(`${owner}/${name}`);
      if (branches === undefined) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const chain = branches.get('main')!;
      respond(res, 200, {
        name,
        description: 'instance from the wip mock hub',
        visibility: 'PRIVATE',
        owner: { account: owner },
        branches: [{ name: 'main', head_hash: chain[0]?.root_hash ?? null, is_default: true }],
        branch: 'main',
        branch_head_hash: chain[0]?.root_hash ?? null,
        revisions: chain,
        fork: null,
        issues_enabled: true,
        writable: true,
        manageable: true,
        privileged: true,
      });
      return;
    }
    const revPost = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/branches\/([^/]+)\/revisions$/.exec(p);
    if (revPost && req.method === 'POST') {
      const [, owner, name, branch] = revPost;
      const body = JSON.parse(await readBody(req)) as Row;
      revisionPosts.push({ owner, name, branch, body });
      if (failNextRevision !== null) {
        const planned = failNextRevision;
        failNextRevision = null;
        respond(res, planned.status, planned.body);
        return;
      }
      const branches = instances.get(`${owner}/${name}`);
      const chain = branches?.get(branch);
      if (chain === undefined) {
        respond(res, 404, { error: 'not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      const root = parseDocument(body.document).rootHash;
      const seq = chain.length + 1;
      chain.unshift({ seq, root_hash: root, parent_hash: body.parent_hash ?? null, message: body.message ?? '', created_at: '2026-12-25T00:00:00.000Z', status: 'PRIVATE' });
      docs.set(root, body.document);
      respond(res, 201, { seq, root_hash: root, review: null });
      return;
    }
    respond(res, 404, { error: `no route: ${req.method} ${p}` });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** 已登录凭据的配置家（push 要身份；wip／new 本身不上网） */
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

/** 离线配置家 + 一份 --from practice 的工作稿（wip 未开） */
async function draftFromPractice(name: string): Promise<string> {
  const home = tempDataDir();
  await init(home);
  const file = writeDoc(path.join(home, 'seed'), `${name}.json`, PRACTICE_DOC);
  const r = await pop(home, ['new', name, '--from', file]);
  expect(r.code, `stderr=${r.stderr}`).toBe(0);
  return home;
}

describe('practi wip：on / off / 状态', () => {
  it('on：根带 wip: true，stdout 报 draft/path/action/wip，stderr 带后果那句；changed 不翻红', async () => {
    const home = await draftFromPractice('tea');
    const r = await pop(home, ['wip', 'on', 'tea']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain(WIP_ON_NOTE);
    const out = json(r.stdout) as { draft: string; path: string; action: string; wip: boolean };
    expect(out).toMatchObject({ draft: 'tea', action: 'on', wip: true });
    expect(out.path).toBe(path.join(home, 'drafts', 'tea.json'));
    const root = JSON.parse(fs.readFileSync(out.path, 'utf8')) as Row;
    expect(root.wip).toBe(true);
    const edit = await pop(home, ['edit', 'tea']);
    expect((json(edit.stdout) as { changed: boolean }).changed).toBe(false);
  });

  it('off：删掉根的 wip；文档哈希回到不带 wip 时的值（用 SDK 算），stderr 带后果那句', async () => {
    const home = await draftFromPractice('tea');
    const file = path.join(home, 'drafts', 'tea.json');
    const plainHash = parseDocument(PRACTICE_DOC).rootHash;
    await pop(home, ['wip', 'on', 'tea']);
    // on 之后哈希变了（wip 参与哈希）
    const wipHash = parseDocument(JSON.parse(fs.readFileSync(file, 'utf8'))).rootHash;
    expect(wipHash).not.toBe(plainHash);
    const r = await pop(home, ['wip', 'off', 'tea']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain(WIP_OFF_NOTE);
    expect(json(r.stdout)).toMatchObject({ draft: 'tea', action: 'off', wip: false });
    const root = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect('wip' in root).toBe(false);
    // 回到不带 wip 时的身份（POP 3.1.0：做完＝推一个不带它的版本）
    expect(parseDocument(root).rootHash).toBe(plainHash);
  });

  it('无参（恰一份工作稿）与点名：只报状态、不带后果那句；多份时无参报用法错', async () => {
    const home = await draftFromPractice('tea');
    const before = await pop(home, ['wip']);
    expect(before.code, `stderr=${before.stderr}`).toBe(0);
    expect(json(before.stdout)).toEqual({ draft: 'tea', path: path.join(home, 'drafts', 'tea.json'), wip: false });
    expect(before.stderr).toBe('');
    await pop(home, ['wip', 'on', 'tea']);
    const after = await pop(home, ['wip', 'tea']); // 点名的状态形态
    expect(after.code).toBe(0);
    expect(json(after.stdout)).toMatchObject({ draft: 'tea', wip: true });
    expect(after.stderr).toBe('');

    const seed = writeDoc(path.join(home, 'seed'), 'tea-2.json', PRACTICE_DOC);
    await pop(home, ['new', 'tea-2', '--from', seed]);
    const ambiguous = await pop(home, ['wip']);
    expect(ambiguous.code).toBe(64);
    expect(json(ambiguous.stdout).error.message).toMatch(/name the one you mean/);
    const named = await pop(home, ['wip', 'tea-2']);
    expect(json(named.stdout)).toMatchObject({ draft: 'tea-2', wip: false });
  });

  it('根是 action 的工作稿拒绝（on）；状态形态照常可读（wip: false）', async () => {
    const home = tempDataDir();
    await init(home);
    const r = await pop(home, ['new', 'solo']);
    expect(r.code).toBe(0);
    const wip = await pop(home, ['wip', 'on', 'solo']);
    expect(wip.code).toBe(1);
    const body = json(wip.stdout).error;
    expect(body.code).toBe('E_LOCAL');
    expect(body.message).toMatch(/root of "solo" is an action/);
    expect(body.hint).toContain('practi wip on solo');
    const status = await pop(home, ['wip', 'solo']);
    expect(status.code).toBe(0);
    expect(json(status.stdout)).toMatchObject({ draft: 'solo', wip: false });
  });

  it('已是想要的值照常成功：on 两次、off 两次，文件字节不重写', async () => {
    const home = await draftFromPractice('tea');
    const file = path.join(home, 'drafts', 'tea.json');
    await pop(home, ['wip', 'on', 'tea']);
    const bytes = fs.readFileSync(file, 'utf8');
    const again = await pop(home, ['wip', 'on', 'tea']);
    expect(again.code, `stderr=${again.stderr}`).toBe(0);
    expect(again.stderr).toContain(WIP_ON_NOTE);
    expect(json(again.stdout)).toMatchObject({ wip: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    await pop(home, ['wip', 'off', 'tea']);
    await pop(home, ['wip', 'off', 'tea']);
    expect(json((await pop(home, ['wip', 'tea'])).stdout)).toMatchObject({ wip: false });
  });
});

describe('practi new --wip', () => {
  it('骨架随之变成带一步的 practice，根带 wip: true；lint 能过（W_* 不挡）', async () => {
    const home = tempDataDir();
    await init(home);
    const r = await pop(home, ['new', 'tea', '--wip']);
    expect(r.code, `stderr=${r.stderr}`).toBe(0);
    const file = path.join(home, 'drafts', 'tea.json');
    const root = JSON.parse(fs.readFileSync(file, 'utf8')) as Row;
    expect(root.wip).toBe(true);
    expect(root.op).toBe('seq');
    expect(root.license).toBe('CC-BY-4.0'); // 与 new 的空骨架同一份默认条款
    expect(Array.isArray(root.children)).toBe(true);
    expect((root.children as unknown[]).length).toBe(1);
    const status = await pop(home, ['wip', 'tea']);
    expect(json(status.stdout)).toMatchObject({ wip: true });
    const lint = await pop(home, ['lint', 'tea']);
    expect(lint.code, `stdout=${lint.stdout}`).toBe(0);
  });

  it('--from + --wip：practice 文档根带 wip；单步 action 拒绝（E_LOCAL）', async () => {
    const home = tempDataDir();
    await init(home);
    const p = writeDoc(path.join(home, 'seed'), 'p.json', PRACTICE_DOC);
    const ok = await pop(home, ['new', 'tea', '--from', p, '--wip']);
    expect(ok.code, `stderr=${ok.stderr}`).toBe(0);
    const root = JSON.parse(fs.readFileSync(path.join(home, 'drafts', 'tea.json'), 'utf8')) as Row;
    expect(root.wip).toBe(true);

    const a = writeDoc(path.join(home, 'seed'), 'a.json', ACTION_DOC);
    const refused = await pop(home, ['new', 'solo', '--from', a, '--wip']);
    expect(refused.code).toBe(1);
    expect(json(refused.stdout).error.code).toBe('E_LOCAL');
    expect(json(refused.stdout).error.message).toMatch(/single action with no steps/);
  });

  it('不带 --wip 行为不变：--from practice 的根不带 wip 键', async () => {
    const home = await draftFromPractice('tea');
    const root = JSON.parse(fs.readFileSync(path.join(home, 'drafts', 'tea.json'), 'utf8')) as Row;
    expect('wip' in root).toBe(false);
  });
});

describe('show 与 push 对过渡态的说明', () => {
  it('show <hash>：文档根带 wip 时 stderr 出说明行；不带 wip 的文档不出', async () => {
    resetHub();
    const dir = tempDataDir();
    await init(dir);
    useHubUrl(baseUrl); // 从没登录过的配置家 → 匿名读
    const r = await pop(dir, ['show', parseDocument(WIP_DOC).rootHash]);
    expect(r.code, `stdout=${r.stdout}`).toBe(0);
    expect(r.stderr).toContain(SHOW_NOTE);
    expect(json(r.stdout)).toMatchObject({ name: 'Half-done' });

    const plain = { type: 'action', name: 'Plain step', description: 'a finished step', content: 'Do the plain step of the work carefully.', outputs: [{ name: 'done', spec: 'exists' }] };
    docs.set(parseDocument(plain).rootHash, plain);
    const quiet = await pop(dir, ['show', parseDocument(plain).rootHash]);
    expect(quiet.code).toBe(0);
    expect(quiet.stderr).toBe('');
  });

  it('push：推根带 wip 的工作稿成功后，stderr 带过渡态那句；发出去的文档根带 wip', async () => {
    resetHub();
    const home = await hubHome();
    const seed = writeDoc(path.join(home, 'seed'), 'tea.json', PRACTICE_DOC);
    await pop(home, ['new', 'tea', '--from', seed, '--wip']);
    revisionPosts = [];
    const r = await pop(home, ['push', 'tea']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain(PUSH_NOTE);
    expect(json(r.stdout)).toMatchObject({ action: 'create', practice: `${OWNER}/tea` });
    expect(revisionPosts).toHaveLength(1);
    expect((revisionPosts[0]!.body.document as Row).wip).toBe(true);
  });

  it('推到不认识 wip 的 hub：E_SCHEMA 退出 1，hint 认出未完成字段', async () => {
    resetHub();
    const home = await hubHome();
    const seed = writeDoc(path.join(home, 'seed'), 'tea.json', PRACTICE_DOC);
    await pop(home, ['new', 'tea', '--from', seed, '--wip']);
    failNextRevision = { status: 422, body: { code: 'E_SCHEMA', message: '$.wip: unknown field "wip" (allowed: name, description, …)' } };
    const r = await pop(home, ['push', 'tea']);
    expect(r.code).toBe(1);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_SCHEMA');
    expect(body.hint).toContain(OLD_HUB_HINT);
    expect(body.hint).toContain('practi wip off');
  });
});
