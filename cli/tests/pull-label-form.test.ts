import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * pull / new --from 的书写形式落盘（2026-12-24）：hub 存储形态的 inputs[].from 是哈希，
 * 产出步骤一改哈希就变、下游接线全断（E_FLOW_FROM）。落盘前过一遍 SDK toLabelForm——
 * 文档内的哈希接线改写成 "@<步骤名>"（根哈希不变），文档外与同名歧义的接线保持哈希。
 */

/* 标签形式的两步夹具：Boil water 产出 hot water，Pour 消费它 */
const STEP_BOIL = { type: 'action', name: 'Boil water', content: 'Heat until boiling.', outputs: [{ name: 'hot water', spec: 'rolling boil' }] };
const STEP_POUR = { type: 'action', name: 'Pour', content: 'Pour along the wall to 70% full.', inputs: [{ name: 'hot water', from: '@Boil water' }] };
/** 文档按导出形态书写（带 type——真实 hub 上的文档就是 exportSubtree 形态） */
const DOC_LABEL = { type: 'practice', name: 'Wired tea', op: 'seq', children: [STEP_BOIL, STEP_POUR] };

/** 存储形态：接线是文档内哈希（两种写法同一根哈希——resolveLabels 把标签还原成它） */
const boilHash = [...parseDocument(DOC_LABEL).nodeHashes.entries()].find(([, n]) => n.name === 'Boil water')![0];
const DOC_HASHED = {
  type: 'practice', name: 'Wired tea', op: 'seq',
  children: [STEP_BOIL, { ...STEP_POUR, inputs: [{ name: 'hot water', from: boilHash }] }],
};

/** 同名歧义夹具：两个 Warm up 内容不同，接线指向其一（哈希保留），另一条名字唯一（改写） */
const WARM_A = { type: 'action', name: 'Warm up', content: 'Warm the pot first.', outputs: [{ name: 'warm pot' }] };
const WARM_B = { type: 'action', name: 'Warm up', content: 'Warm the cup instead.', outputs: [{ name: 'warm cup' }] };
const ambHashes = parseDocument({ type: 'practice', name: 'Ambiguous tea', op: 'seq', children: [WARM_A, WARM_B, STEP_BOIL] }).nodeHashes;
const warmHash = [...ambHashes.entries()].find(([, n]) => n.name === 'Warm up')![0];
const ambBoilHash = [...ambHashes.entries()].find(([, n]) => n.name === 'Boil water')![0];
const DOC_AMBIGUOUS = {
  type: 'practice', name: 'Ambiguous tea', op: 'seq',
  children: [
    WARM_A, WARM_B, STEP_BOIL,
    { type: 'action', name: 'Serve tray', content: 'Carry both to the table.', inputs: [{ name: 'warm pot', from: warmHash }, { name: 'hot water', from: ambBoilHash }] },
  ],
};

const rWired = parseDocument(DOC_HASHED).rootHash;
const rAmbiguous = parseDocument(DOC_AMBIGUOUS).rootHash;

const OWNER = 'tester';
const NAME = 'wired';
const AMB_NAME = 'ambiguous';
const HEX_WIRED = rWired.slice('sha256:'.length);

interface Revision {
  seq: number;
  root_hash: string;
  parent_hash: string | null;
  message: string;
  created_at: string;
  status: string;
}

let server: http.Server;
let baseUrl: string;
/** 按哈希可读的文档（pop/<hash> 与 revisions/<hash> 共用一张表） */
const docs = new Map<string, unknown>([
  [rWired, DOC_HASHED],
  [rAmbiguous, DOC_AMBIGUOUS],
]);
const instances = new Map<string, Revision[]>();

const rev = (seq: number, root: string, parent: string | null, message: string): Revision => ({
  seq,
  root_hash: root,
  parent_hash: parent,
  message,
  created_at: '2026-12-24T10:00:00.000Z',
  status: 'PRIVATE',
});

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  const port = await freePort();
  instances.set(`${OWNER}/${NAME}`, [rev(1, rWired, null, 'first revision')]);
  instances.set(`${OWNER}/${AMB_NAME}`, [rev(1, rAmbiguous, null, 'first revision')]);
  server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer mock-')) {
      respond(res, 401, { error: 'unauthorized' });
      return;
    }
    const p = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;

    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (revMatch && req.method === 'GET') {
      const [, owner, name, hash] = revMatch;
      const doc = instances.has(`${owner}/${name}`) ? docs.get(decodeURIComponent(hash)) : undefined;
      if (doc !== undefined) respond(res, 200, { root_hash: decodeURIComponent(hash), document: doc, status: 'PRIVATE' });
      else respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
      return;
    }
    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)$/.exec(p);
    if (instMatch && req.method === 'GET') {
      const [, owner, name] = instMatch;
      const chain = instances.get(`${owner}/${name}`);
      if (!chain) {
        respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
        return;
      }
      respond(res, 200, {
        name: decodeURIComponent(name),
        description: 'Served by the label-form mock hub',
        visibility: 'PRIVATE',
        owner: { account: owner },
        branches: [{ name: 'main', head_hash: chain[0]?.root_hash ?? null, is_default: true }],
        branch: 'main',
        branch_head_hash: chain[0]?.root_hash ?? null,
        revisions: chain,
      });
      return;
    }
    const popMatch = /^\/api\/v1\/pop\/([^/]+)$/.exec(p);
    if (popMatch && req.method === 'GET') {
      const hash = decodeURIComponent(popMatch[1]!);
      const doc = docs.get(hash);
      if (doc !== undefined) respond(res, 200, { root_hash: hash, document: doc, status: 'PRIVATE', ref_count: 0 });
      else respond(res, 404, { code: 'E_NOT_FOUND', message: 'Document not found or not readable' });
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

/** mock hub + 已登录凭据的配置家（同 drafts.test.ts 的 hubHome） */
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

const draftFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.json`);
const readDraft = (home: string, name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(draftFile(home, name), 'utf8')) as Record<string, unknown>;
/** 文档里第 i 个子节点的 inputs[].from 值（夹具形状固定，直取） */
const childFrom = (doc: Record<string, unknown>, child: number, input: number): unknown =>
  ((doc.children as Record<string, unknown>[])[child]!.inputs as Record<string, unknown>[])[input]!.from;

describe('practi pull：落盘成书写形式', () => {
  it('实例源：hub 回哈希接线 → 草稿里是 "@<节点名>"；base.root_hash 照记原文的根；lint 同根无错误', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout);
    expect(body.action).toBe('created');
    expect(body.base).toEqual({ seq: 1, root_hash: rWired }); // 根哈希不变
    const draft = readDraft(home, NAME);
    expect(childFrom(draft, 1, 0)).toBe('@Boil water'); // 落盘的是标签，不是哈希
    expect(parseDocument(draft).rootHash).toBe(rWired);

    const lint = await pop(home, ['lint', NAME]);
    expect(lint.code, `stdout=${lint.stdout} stderr=${lint.stderr}`).toBe(0);
    const report = json(lint.stdout);
    expect(report.root_hash).toBe(rWired);
    expect(report.errors).toEqual([]);
  });

  it('哈希源同路：pop/<哈希> 拉下来的草稿也是标签接线', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', HEX_WIRED]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).base).toEqual({ seq: null, root_hash: rWired });
    expect(childFrom(readDraft(home, HEX_WIRED.slice(0, 8)), 1, 0)).toBe('@Boil water');
  });

  it('改掉产出步骤的 content 再 lint：不报 E_FLOW_FROM（这次改动的全部意义）', async () => {
    const home = await hubHome();
    expect((await pop(home, ['pull', `${OWNER}/${NAME}`])).code).toBe(0);
    // 产出步骤被编辑 → 它的哈希变了；哈希接线下必断，标签接线不受影响
    const edited = {
      ...DOC_LABEL,
      children: [{ ...STEP_BOIL, content: 'Heat with a kettle until it rolls.' }, STEP_POUR],
    };
    fs.writeFileSync(draftFile(home, NAME), `${JSON.stringify(edited, null, 2)}\n`, 'utf8');
    const lint = await pop(home, ['lint', NAME]);
    expect(lint.code, `stdout=${lint.stdout} stderr=${lint.stderr}`).toBe(0);
    const report = json(lint.stdout);
    expect(report.errors).toEqual([]);
    expect(report.errors.some((e: { code: string }) => e.code === 'E_FLOW_FROM')).toBe(false);
  });

  it('同一份数据再 pull 一次 → unchanged（三态逻辑不受改写影响）', async () => {
    const home = await hubHome();
    expect((await pop(home, ['pull', `${OWNER}/${NAME}`])).code).toBe(0);
    const before = fs.readFileSync(draftFile(home, NAME), 'utf8');
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('unchanged');
    expect(json(out.stdout).base).toEqual({ seq: 1, root_hash: rWired });
    expect(fs.readFileSync(draftFile(home, NAME), 'utf8')).toBe(before); // 文件没被重写
  });

  it('同名不同内容的两个节点：指向它们的接线保持哈希，名字唯一的照改', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', `${OWNER}/${AMB_NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).base).toEqual({ seq: 1, root_hash: rAmbiguous });
    const draft = readDraft(home, AMB_NAME);
    expect(childFrom(draft, 3, 0)).toBe(warmHash); // "@Warm up" 会歧义——保持哈希
    expect(childFrom(draft, 3, 1)).toBe('@Boil water'); // 名字唯一——照改
  });
});

describe('practi new --from：落盘成书写形式', () => {
  it('哈希形式的文件 → 草稿里是标签；解析不了的文档（缺 name）→ 与文件原样一致', async () => {
    const home = tempDataDir();
    const src = path.join(tempDataDir(), 'seed.json');
    fs.writeFileSync(src, JSON.stringify(DOC_HASHED), 'utf8');
    const seeded = await pop(home, ['new', 'seeded', '--from', src]);
    expect(seeded.code, `stderr=${seeded.stderr}`).toBe(0);
    const draft = readDraft(home, 'seeded');
    expect(childFrom(draft, 1, 0)).toBe('@Boil water');
    expect(parseDocument(draft).rootHash).toBe(rWired);

    const brokenSrc = path.join(tempDataDir(), 'broken.json');
    const broken = { title: 'not a pop document' }; // JSON 对象但缺 name——parseDocument 拒，原样落盘
    fs.writeFileSync(brokenSrc, JSON.stringify(broken), 'utf8');
    const junk = await pop(home, ['new', 'broken', '--from', brokenSrc]);
    expect(junk.code, `stderr=${junk.stderr}`).toBe(0);
    expect(readDraft(home, 'broken')).toEqual(broken);
  });
});
