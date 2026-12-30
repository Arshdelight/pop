import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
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

  it('旧版 CLI 落的哈希接线稿（未改过、根未变）→ pull 把文件改写成 @标签：action 仍 unchanged、base 不变、file_hash 重记', async () => {
    const home = await hubHome();
    // 旧稿占位：哈希接线落盘，meta 记它的指纹（changed=false）、base 指向同一版
    fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
    fs.writeFileSync(draftFile(home, NAME), `${JSON.stringify(DOC_HASHED, null, 2)}\n`, 'utf8');
    const oldFingerprint = createHash('sha256').update(fs.readFileSync(draftFile(home, NAME))).digest('hex');
    fs.writeFileSync(
      path.join(home, 'drafts', `${NAME}.meta.json`),
      JSON.stringify(
        {
          version: 1,
          name: NAME,
          created_at: '2026-12-24T10:00:00.000Z',
          file_hash: oldFingerprint,
          source: { kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null },
          base: { seq: 1, root_hash: rWired },
          last_push: null,
          pending_blobs: [],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('unchanged'); // 内容没变，action 不升级成 updated
    expect(json(out.stdout).base).toEqual({ seq: 1, root_hash: rWired }); // base 不动
    const draft = readDraft(home, NAME);
    expect(childFrom(draft, 1, 0)).toBe('@Boil water'); // 文件改写成了书写形式
    expect(parseDocument(draft).rootHash).toBe(rWired); // 根哈希不变
    const meta = JSON.parse(fs.readFileSync(path.join(home, 'drafts', `${NAME}.meta.json`), 'utf8')) as { file_hash: string | null; base: unknown };
    expect(meta.base).toEqual({ seq: 1, root_hash: rWired });
    expect(meta.file_hash).not.toBe(oldFingerprint); // 重记了
    expect(meta.file_hash).toBe(createHash('sha256').update(fs.readFileSync(draftFile(home, NAME))).digest('hex'));

    // 再 pull：已是新形式 → 文件不再动（改写收敛，不无限翻写）
    const before = fs.readFileSync(draftFile(home, NAME), 'utf8');
    const again = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(again.code, `stdout=${again.stdout} stderr=${again.stderr}`).toBe(0);
    expect(json(again.stdout).action).toBe('unchanged');
    expect(fs.readFileSync(draftFile(home, NAME), 'utf8')).toBe(before);
  });

  it('磁盘上的稿用 {hash} 引用组合（根未变）→ pull 不动文件：不把引用形式翻成展开后的内联副本', async () => {
    const home = await hubHome();
    // 引用形式与内联形式同一个根哈希：children 只贡献哈希（含引用的文档离线解析不了，根由 hub 给）
    const pourHash = [...parseDocument(DOC_HASHED).nodeHashes.entries()].find(([, n]) => n.name === 'Pour')![0];
    const docRefs = { type: 'practice', name: 'Wired tea', op: 'seq', children: [{ hash: boilHash }, { hash: pourHash }] };
    fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
    const text = `${JSON.stringify(docRefs, null, 2)}\n`;
    fs.writeFileSync(draftFile(home, NAME), text, 'utf8');
    fs.writeFileSync(
      path.join(home, 'drafts', `${NAME}.meta.json`),
      JSON.stringify(
        {
          version: 1,
          name: NAME,
          created_at: '2026-12-31T00:00:00.000Z',
          file_hash: createHash('sha256').update(text).digest('hex'),
          source: { kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null },
          base: { seq: 1, root_hash: rWired },
          last_push: null,
          pending_blobs: [],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('unchanged');
    expect(fs.readFileSync(draftFile(home, NAME), 'utf8')).toBe(text); // 引用形式原样保留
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

describe('practi pull：认出改名前 pull 的旧稿（2026-12-30）', () => {
  /** 手摆一份旧 slug 稿：文件名 <slug>，meta.source 指向 tester/<name>（本机 set --name 搬过地址的形状） */
  function writeOldSlugDraft(home: string, slug: string, doc: unknown, fileChanged = false): void {
    fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
    const file = draftFile(home, slug);
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    fs.writeFileSync(
      path.join(home, 'drafts', `${slug}.meta.json`),
      JSON.stringify(
        {
          version: 1,
          name: slug,
          created_at: '2026-12-30T10:00:00.000Z',
          // 改动过的稿：指纹故意记旧字节——pull 会当它有本地改动
          file_hash: fileChanged
            ? createHash('sha256').update('stale bytes').digest('hex')
            : createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
          source: { kind: 'instance', owner: OWNER, name: NAME, branch: 'main', seq: null },
          base: { seq: 1, root_hash: rWired },
          last_push: null,
          pending_blobs: [],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  }

  it('旧 slug 稿 + 实例现在的名字 → pull 沿用旧稿（action unchanged、不建新文件），stderr 提示', async () => {
    const home = await hubHome();
    writeOldSlugDraft(home, 'esa-config', DOC_LABEL);
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('unchanged');
    expect(json(out.stdout).draft).toBe('esa-config');
    expect(fs.existsSync(draftFile(home, NAME))).toBe(false); // 没有按实例名再建一份
    expect(out.stderr).toContain(
      'draft "esa-config" already tracks this practice (it was pulled under a former name) — updated it instead of creating "wired"',
    );

    // 显式给了稿名 → 行为不变（照旧新建，不沿用旧稿）
    const second = await pop(home, ['pull', `${OWNER}/${NAME}`, 'fresh-copy']);
    expect(second.code, `stdout=${second.stdout} stderr=${second.stderr}`).toBe(0);
    expect(json(second.stdout).action).toBe('created');
    expect(fs.existsSync(draftFile(home, 'fresh-copy'))).toBe(true);
  });

  it('旧稿有本地改动 → E_DRAFT_EXISTS（不覆盖别人的改动）', async () => {
    const home = await hubHome();
    writeOldSlugDraft(home, 'esa-config', { ...DOC_LABEL, description: 'locally edited description' }, true);
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code).toBe(1);
    const body = json(out.stdout).error;
    expect(body.code).toBe('E_DRAFT_EXISTS');
    expect(body.message).toContain('esa-config');
    expect(fs.existsSync(draftFile(home, NAME))).toBe(false);
  });

  it('没有指向同一实例的旧稿 → 照旧按实例名 created', async () => {
    const home = await hubHome();
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout).action).toBe('created');
    expect(json(out.stdout).draft).toBe(NAME);
    expect(fs.existsSync(draftFile(home, NAME))).toBe(true);
    expect(out.stderr).not.toContain('already tracks this practice');
  });

  it('两份旧稿都指向同一实例且没有与实例名同名的 → E_DRAFT_EXISTS 列出候选、不猜', async () => {
    const home = await hubHome();
    writeOldSlugDraft(home, 'esa-config-a', DOC_LABEL);
    writeOldSlugDraft(home, 'esa-config-b', DOC_LABEL);
    const out = await pop(home, ['pull', `${OWNER}/${NAME}`]);
    expect(out.code).toBe(1);
    const body = json(out.stdout).error;
    expect(body.code).toBe('E_DRAFT_EXISTS');
    expect(body.message).toContain('esa-config-a');
    expect(body.message).toContain('esa-config-b');
    const details = body.details as { code: string; message: string }[];
    expect(details).toHaveLength(2);
    expect(details.map((d) => d.message).join('\n')).toContain('esa-config-a');
    expect(details.map((d) => d.message).join('\n')).toContain('esa-config-b');
  });
});
