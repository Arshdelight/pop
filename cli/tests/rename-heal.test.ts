import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, runIn, tempDataDir, chainOf, workingFile, writeDoc, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * 账号改名后实践文件夹的自愈（2026-12-07）：hub 的实例视图应答里 owner.account 是现用
 * 账号名；本地 chain.json 记的还是改名前旧名时，push 与 pull 取到视图后自动把链文件改记
 * 新名（落盘）并 stderr 一行提示，本次输出与后续请求都用新名。本地假 hub 只实现视图、
 * 追加修订、修订读取三类端点，记下每个请求的路径；名字相同（含大小写不同）、视图没有
 * owner.account、account 是 anonymous 时不自愈——链文件不动、无提示。全部走 127.0.0.1。
 */

const DOC = { name: 'Heal doc', content: 'Content for the rename heal tests.' };
const DOC2 = { name: 'Second pop', content: 'Another pop for the heal practice.' };
const HINT = 'this practice moved on the hub (liz → liz2); the practice folder now records the new owner';

interface MockRequest {
  method: string;
  path: string;
}

let server: http.Server;
let baseUrl: string;
/** hub 侧的现用账号名（视图应答 owner.account 与 ref 都用它；mock 里改名仲裁简化成这一个变量） */
let currentAccount: string;
/** 视图应答是否带 owner 键（旧版 hub 不给这个键的形态用） */
let includeOwner: boolean;
/** hub 侧 main 链（[0] 视为 tip；[] = 空实例） */
let hubChain: { seq: number; root_hash: string; parent_hash: string | null }[];
let remoteDocs: Map<string, unknown>;
let requests: MockRequest[];
/** 在 hub 上已不解析的实例视图路径（改署名、删别名回迁后旧地址的真实形态：404 E_INSTANCE_NOT_FOUND） */
let goneAddresses: Set<string>;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function resetHub(account: string): void {
  currentAccount = account;
  includeOwner = true;
  hubChain = [];
  remoteDocs = new Map();
  requests = [];
  goneAddresses = new Set();
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', baseUrl);
      const p = url.pathname;
      const auth = req.headers.authorization ?? '';
      requests.push({ method: req.method ?? '', path: p });
      if (!auth.startsWith('Bearer mock-')) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      // 实例视图（被测应答）：旧地址照常解析，owner.account 回现用账号名；匿名三段坐标回 anonymous
      const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)(?:\/(\d+))?$/.exec(p);
      if (instMatch && req.method === 'GET') {
        // 改署名／删别名回迁后的旧地址：hub 不保留它（别名不标归属），视图 404
        if (goneAddresses.has(p)) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const name = decodeURIComponent(instMatch[2]!);
        const anonSeq = instMatch[3] !== undefined ? Number(instMatch[3]) : undefined;
        respond(res, 200, {
          name,
          ref: anonSeq !== undefined ? `anonymous/${name}/${anonSeq}` : `${currentAccount}/${name}`,
          ...(includeOwner
            ? { owner: { account: anonSeq !== undefined ? 'anonymous' : currentAccount } }
            : {}),
          visibility: 'PRIVATE',
          branch: url.searchParams.get('branch') ?? 'main',
          branch_head_hash: hubChain[0]?.root_hash ?? null,
          revisions: hubChain.map((c) => ({ ...c, message: `v${c.seq}`, created_at: '2026-12-07T00:00:00Z', status: 'PRIVATE', missing: false })),
        });
        return;
      }
      // 单修订（pull / clone 拉修订用）
      const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)(?:\/(\d+))?\/revisions\/([^/]+)$/.exec(p);
      if (revMatch && req.method === 'GET') {
        const doc = remoteDocs.get(decodeURIComponent(revMatch[4]!));
        if (doc === undefined) {
          respond(res, 404, { error: 'not found' });
          return;
        }
        respond(res, 200, { document: doc, status: 'PRIVATE' });
        return;
      }
      // 追加修订（push 用）
      const postMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/branches\/([^/]+)\/revisions$/.exec(p);
      if (postMatch && req.method === 'POST') {
        const body = JSON.parse(bodyText) as { document: unknown; parent_hash?: string | null };
        const root = parseDocument(body.document).rootHash;
        hubChain = [{ seq: (hubChain[0]?.seq ?? 0) + 1, root_hash: root, parent_hash: body.parent_hash ?? null }, ...hubChain];
        respond(res, 201, { root_hash: root, status: 'PRIVATE', seq: hubChain[0]!.seq });
        return;
      }
      respond(res, 404, { error: `no route: ${req.method} ${p}` });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

/** mock hub + 已登录凭据（access_token mock-access）的配置家 */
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

/** 带一篇首版修订的实例文件夹；owner 给了就写进链文件（模拟改名前 clone/push 过的旧文件夹） */
async function practiceWithOwner(home: string, owner: string | null): Promise<{ repo: string; root: string }> {
  const parent = tempDataDir();
  const file = writeDoc(parent, 'seed-doc.json', DOC);
  const created = await runIn(parent, home, ['new', 'p', '--base', file]);
  if (created.code !== 0) throw new Error(`new failed: ${created.stdout}\n${created.stderr}`);
  const repo = path.join(parent, 'p');
  if (owner !== null) {
    const chainFile = path.join(repo, '.practi', 'chain.json');
    fs.writeFileSync(chainFile, JSON.stringify({ ...chainOf(repo), owner }, null, 2) + '\n', 'utf8');
  }
  return { repo, root: chainOf(repo).commits[0]!.root };
}

describe('push：改名自愈', () => {
  it('链文件记旧名、视图回新名：链文件改记 liz2、practice 用新名、stderr 提示、POST 走新名路径', async () => {
    const home = await hubHome();
    resetHub('liz2');
    const { repo } = await practiceWithOwner(home, 'liz');
    const out = await runIn(repo, home, ['push']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toMatchObject({ practice: 'liz2/p', action: 'pushed', revisions: 1 });
    expect(out.stderr).toContain(HINT);
    expect(chainOf(repo).owner).toBe('liz2');
    // 视图先按旧地址取，之后的追加修订走新名路径
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/instances/liz/p' });
    expect(requests.some((q) => q.method === 'POST' && q.path === '/api/v1/instances/liz2/p/branches/main/revisions')).toBe(true);
    expect(requests.some((q) => q.path.startsWith('/api/v1/instances/liz/p/branches'))).toBe(false);
    // 再推：owner 已就位，up-to-date 且无第二次提示
    const again = await runIn(repo, home, ['push']);
    expect(again.code).toBe(0);
    expect(json(again.stdout)).toMatchObject({ practice: 'liz2/p', action: 'up-to-date', revisions: 0 });
    expect(again.stderr).not.toContain('moved on the hub');
  });

  it('名字相同（owner=liz、视图回 liz）：链文件不动、无提示', async () => {
    const home = await hubHome();
    resetHub('liz');
    const { repo } = await practiceWithOwner(home, 'liz');
    const out = await runIn(repo, home, ['push']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('liz/p');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(chainOf(repo).owner).toBe('liz');
    expect(requests.some((q) => q.path === '/api/v1/instances/liz/p/branches/main/revisions')).toBe(true);
  });

  it('改署名或删别名回迁后的旧地址（视图 404）：不自愈，退出 1 带提示去查现坐标；链文件不动', async () => {
    // 2026-12-12 审查修正：hub 不保留旧署名地址（别名不标归属，不往主名跳），旧克隆的 push 拿不到
    // 视图——改名自愈只对账号改名成立（视图 200 才走得到）。之前这条用例的假 hub 让旧地址照常
    // 回 200，是真实 hub 给不出的应答
    const home = await hubHome();
    resetHub('liz');
    goneAddresses.add('/api/v1/instances/happy/p');
    const { repo } = await practiceWithOwner(home, 'happy');
    const out = await runIn(repo, home, ['push']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(1);
    const error = json(out.stdout).error as { code: string; status?: number; hint?: string };
    expect(error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(error.status).toBe(404);
    expect(error.hint).toContain('practi ls --remote');
    expect(error.hint).toContain('practi set --alias');
    // 没有可依据的新名：链文件不动，也没有自愈提示；只发了一次视图请求
    expect(chainOf(repo).owner).toBe('happy');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(requests).toHaveLength(1);
  });
});

describe('pull：改名自愈', () => {
  it('改署名或删别名回迁后的旧地址（视图 404）：不自愈，退出 1 带提示去查现坐标；链文件不动', async () => {
    const home = await hubHome();
    resetHub('liz');
    goneAddresses.add('/api/v1/instances/happy/p');
    const { repo } = await practiceWithOwner(home, 'happy');
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(1);
    const error = json(out.stdout).error as { code: string; status?: number; hint?: string };
    expect(error.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(error.hint).toContain('practi ls --remote');
    expect(chainOf(repo).owner).toBe('happy');
    expect(out.stderr).not.toContain('moved on the hub');
  });
  it('无新修订也落盘：up-to-date 输出新名、链文件改记 liz2、stderr 提示', async () => {
    const home = await hubHome();
    resetHub('liz2');
    const { repo, root } = await practiceWithOwner(home, 'liz');
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toMatchObject({ practice: 'liz2/p', action: 'up-to-date', documents: 0, revisions: 0 });
    expect(out.stderr).toContain(HINT);
    expect(chainOf(repo).owner).toBe('liz2');
    // 旧地址取视图，且没有按旧地址再发后续请求
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/instances/liz/p' });
    expect(requests).toHaveLength(1);
  });

  it('有新修订：修订按新名路径拉取，链与工作文件跟上', async () => {
    const home = await hubHome();
    resetHub('liz2');
    const { repo, root: root1 } = await practiceWithOwner(home, 'liz');
    const root2 = parseDocument(DOC2).rootHash;
    remoteDocs.set(root2, DOC2);
    hubChain = [
      { seq: 2, root_hash: root2, parent_hash: root1 },
      { seq: 1, root_hash: root1, parent_hash: null },
    ];
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toMatchObject({ practice: 'liz2/p', action: 'pulled', documents: 1, revisions: 1 });
    expect(out.stderr).toContain(HINT);
    const chain = chainOf(repo);
    expect(chain.owner).toBe('liz2');
    expect(chain.commits).toHaveLength(2);
    expect(chain.branches.main).toBe(root2);
    expect((JSON.parse(fs.readFileSync(workingFile(repo), 'utf8')) as { name: string }).name).toBe(DOC2.name);
    expect(requests.some((q) => q.method === 'GET' && q.path === `/api/v1/instances/liz2/p/revisions/${encodeURIComponent(root2)}`)).toBe(true);
    expect(requests.some((q) => q.path.startsWith('/api/v1/instances/liz/p/revisions/'))).toBe(false);
  });
});

describe('clone：改名自愈', () => {
  it('经旧名克隆：链文件记现用名、stderr 提示、修订按新名路径拉取', async () => {
    const home = await hubHome();
    resetHub('liz2');
    const root = parseDocument(DOC).rootHash;
    remoteDocs.set(root, DOC);
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const parent = tempDataDir();
    const out = await runIn(parent, home, ['clone', 'liz/p']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('liz2/p');
    expect(out.stderr).toContain('this practice moved on the hub (liz → liz2); the practice folder now records the new owner');
    const chain = chainOf(path.join(parent, 'p'));
    expect(chain.owner).toBe('liz2');
    expect(chain.commits[0]!.message).toBe('cloned from liz2/p');
    // 视图按旧地址取，修订按新名路径拉
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/instances/liz/p' });
    expect(requests.some((q) => q.method === 'GET' && q.path === `/api/v1/instances/liz2/p/revisions/${encodeURIComponent(root)}`)).toBe(true);
  });

  it('名字相同：无提示；匿名三段坐标不动（owner 仍 anonymous、无提示）', async () => {
    const home = await hubHome();
    resetHub('liz');
    const root = parseDocument(DOC).rootHash;
    remoteDocs.set(root, DOC);
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const parent = tempDataDir();
    const out = await runIn(parent, home, ['clone', 'liz/p']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('liz/p');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(chainOf(path.join(parent, 'p')).owner).toBe('liz');

    resetHub('anonymous');
    remoteDocs.set(root, DOC);
    const anonParent = tempDataDir();
    const anon = await runIn(anonParent, home, ['clone', 'anonymous/p/1']);
    expect(anon.code, `stdout=${anon.stdout} stderr=${anon.stderr}`).toBe(0);
    expect(json(anon.stdout).practice).toBe('anonymous/p/1');
    expect(anon.stderr).not.toContain('moved on the hub');
    const anonChain = chainOf(path.join(anonParent, 'p'));
    expect(anonChain.owner).toBe('anonymous');
    expect((anonChain as { seq?: number }).seq).toBe(1);
  });
});

describe('不自愈：链文件不动、无提示', () => {
  it('大小写不同视为同名（owner=Liz、视图回 liz）', async () => {
    const home = await hubHome();
    resetHub('liz');
    const { repo, root } = await practiceWithOwner(home, 'Liz');
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('Liz/p');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(chainOf(repo).owner).toBe('Liz');
  });

  it('视图没有 owner.account（旧版 hub）：链文件不动、无提示', async () => {
    const home = await hubHome();
    resetHub('liz2');
    includeOwner = false;
    const { repo, root } = await practiceWithOwner(home, 'liz');
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('liz/p');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(chainOf(repo).owner).toBe('liz');
  });

  it('owner.account 是 anonymous：不把链文件改记成 anonymous', async () => {
    const home = await hubHome();
    resetHub('anonymous');
    const { repo, root } = await practiceWithOwner(home, 'liz');
    hubChain = [{ seq: 1, root_hash: root, parent_hash: null }];
    const out = await runIn(repo, home, ['pull']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).practice).toBe('liz/p');
    expect(out.stderr).not.toContain('moved on the hub');
    expect(chainOf(repo).owner).toBe('liz');
  });
});
