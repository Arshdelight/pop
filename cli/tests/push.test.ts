import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, init, json, pop, tempDataDir, useHubUrl, restoreHubUrl } from './helpers.js';

/**
 * practi push <稿名>（practi 1.0 第 1b-2 步，规格 2.6）：预检 → 落点（--to / meta.source /
 * 新建）→ 实例视图（隐式建支／新建）→ 基准解析（--base 优先，否则 meta.base；≠支头本地拒）
 * → 自动 origin（两份展开文档 diff，origin 回填作者文档的内联节点，引用保持引用）→ 待传
 * 附件先 PUT 再写 → 追加／新建／--amend／--force。成功后写回工作稿、更新 meta。
 * mock hub 打桩照真 hub：POST /instances（E_DUPLICATE、alias/org 落点与 owner_kind）、
 * 实例视图（E_INSTANCE_NOT_FOUND / E_BRANCH_NOT_FOUND）、POST branches（from_hash 必须
 * 已登记）、POST revisions（parent_hash 409、附件缺 400 E_BLOB_MISSING、?force=1 链校验、
 * 应答可带 blocked_by——审核闸门用例）、
 * GET revisions/<hash>（origin 的 diff 基准）、GET pop/<hash>（引用解析）、blob 上传会话
 * 三步（POST /blobs/uploads 发起 → PUT /oss-mock/:id 直传（无 Bearer 通道）→ POST …/complete）。
 * 配置家用临时目录，全部走 127.0.0.1，不碰真实 ~/.practi。
 */

/* 文档按导出形态书写；内容都够长（不触发 W_THIN_CONTENT），带 description 与带 spec 的产出 */
const DOC1 = {
  type: 'action', name: 'Brew tea', description: 'how a good cup is brewed',
  content: 'The first revision body with enough prose to pass the quality bar easily.',
  outputs: [{ name: 'tea', spec: 'exists' }],
};
const DOC2 = {
  type: 'action', name: 'Brew tea', description: 'how a good cup is brewed',
  content: 'The second revision body with enough prose to pass the quality bar easily.',
  outputs: [{ name: 'tea', spec: 'exists' }],
};
const DOC3 = {
  type: 'action', name: 'Brew tea', description: 'how a good cup is brewed',
  content: 'The third revision body with enough prose to pass the quality bar easily.',
  outputs: [{ name: 'tea', spec: 'exists' }],
};
/** 从没上过实例的独立文档（哈希源 pull 与「base 未登记」用例） */
const DOC_LOOSE = {
  type: 'action', name: 'Loose doc', description: 'a loose document',
  content: 'A loose document body with enough prose to pass the quality bar easily.',
  outputs: [{ name: 'loose', spec: 'exists' }],
};
const LEAF_DOC = {
  type: 'action', name: 'Leaf step', description: 'a leaf step',
  content: 'Do the leaf thing carefully and verify the per-file result before moving on.',
  outputs: [{ name: 'leaf done', spec: 'exists' }],
};
/** 实例头：展开形态的复合文档（leaf 内联）——hub 落库只存展开树 */
const P_DOC = { type: 'practice', name: 'Composite', description: 'a composite practice', op: 'seq', children: [LEAF_DOC] };
/** E_ 级：未知字段（预检就地拒） */
const DOC_E = { type: 'action', name: 'Broken', content: 'Unknown field present.', bogus: 1 };
const BLOB_BYTES = Buffer.from('fake png bytes for the push suite');
const FIG_HASH = `sha256:${createHash('sha256').update(BLOB_BYTES).digest('hex')}`;

const r1 = parseDocument(DOC1).rootHash;
const r2 = parseDocument(DOC2).rootHash;
const r3 = parseDocument(DOC3).rootHash;
const rLoose = parseDocument(DOC_LOOSE).rootHash;
const rLeaf = parseDocument(LEAF_DOC).rootHash;
const rP = parseDocument(P_DOC).rootHash;

const OWNER = 'tester';
const ALIAS = 'quill';
const ORG = 'acme';

interface Revision {
  seq: number;
  root_hash: string;
  parent_hash: string | null;
  message: string;
  created_at: string;
  status: string;
}

interface InstanceState {
  branches: Map<string, Revision[]>;
}

let server: http.Server;
let baseUrl: string;

/* ── mock 状态（每个测试 resetHub） ── */
/** 地址 key `${owner}/${name}` → 支链（新的在先） */
let instances: Map<string, Map<string, Revision[]>>;
/** 匿名实例：key `anonymous/<name>/<seq>` → 支链（新的在先）——匿名落点（--to / meta.source 的 seq）用 */
let anonInstances: Map<string, Map<string, Revision[]>>;
/** 全局文档表（revisions/<hash> 与 pop/<hash> 共用；hub 落库只存展开树） */
let docs: Map<string, unknown>;
let aliasList: string[];
let instancePosts: Record<string, unknown>[];
let branchPosts: Record<string, unknown>[];
let revisionPosts: { owner: string; name: string; branch: string; force: boolean; body: Record<string, unknown> }[];
/** 已登记的 blob 字节（hash → bytes；完成步代 hub 登记——POST revisions 的 E_BLOB_MISSING 查它） */
let blobWrites: Map<string, Buffer>;
/** 写请求顺序（instances / aliases / branch / revision / blob-upload / blob-oss / blob-complete） */
let requestLog: string[];
/** 发起步记下的请求体（一贴一） */
let uploadPosts: Record<string, unknown>[];
/** upload_id → 发起的请求体（完成步的应答从这里取 hash） */
let uploadSessions: Map<string, { hash: string; size: number; mime: string | undefined }>;
/** 直传记录：upload_id → 字节与请求头（断言「不带 Authorization、带 upload.headers」） */
let ossUploads: Map<string, { bytes: Buffer; headers: Record<string, string | string[] | undefined> }>;
/** 完成步记下的 upload_id（断言三步顺序、直传失败后不再发完成） */
let completePosts: string[];
/** 下一次发起／完成强制的应答、下一次直传回的状态码（null＝照常放行；各用一贴） */
let uploadFailOnce: { status: number; body: Record<string, unknown> } | null;
let ossFailOnce: number | null;
let completeFailOnce: { status: number; body: Record<string, unknown> } | null;
let failNextRevision: { status: number; body: Record<string, unknown> } | null;
/** POST revisions（非 force）的 201 应答附加键（blocked_by 用例用；null=不带） */
let revisionReplyExtra: Record<string, unknown> | null;
/** POST /instances 的覆写应答（模拟视图取到与创建之间被并发建走的竞态） */
let createReplyOverride: { status: number; body: Record<string, unknown> } | null;
/** 实例视图的权限位覆写（`owner/name` → writable/manageable/privileged；缺省＝主人 true/true/true） */
let viewAccess: Map<string, { writable: boolean; manageable: boolean; privileged: boolean }>;
/** 视图带 fork.mirror_on = true 的实例（10.2 第 6 条的退出镜像提示用） */
let forkMirrorOn: Set<string>;
/** 视图应答改报的现用名（模拟账号／实例改名后旧地址仍可达） */
let viewRename: { account?: string; name: string } | null;
/** 第 N 次取实例视图时往该支塞一条并发修订（amend 复查用） */
let swapHeadOnViewNo: number;
let viewFetches: number;
/** 实例视图的可见性覆写（`owner/name` → PRIVATE/PUBLIC/ANONYMOUS；缺省 PRIVATE）——--public 用例用 */
let viewVisibility: Map<string, string>;
/** PATCH visibility 的记录（--public 收口）与「下一次 PATCH 强制 403」开关 */
let visibilityPatches: { owner: string; name: string; body: Record<string, unknown> }[];
let failNextVisibilityPatch: boolean;

const rev = (seq: number, root: string, parent: string | null, message: string): Revision => ({
  seq, root_hash: root, parent_hash: parent, message, created_at: '2026-12-19T00:00:00.000Z', status: 'PRIVATE',
});

function seedInstance(key: string, chain: { doc: unknown; message: string }[]): void {
  const branches = new Map<string, Revision[]>([['main', []]]);
  instances.set(key, branches);
  let parent: string | null = null;
  let seq = 1;
  for (const entry of chain) {
    const root = parseDocument(entry.doc).rootHash;
    docs.set(root, entry.doc);
    branches.get('main')!.unshift(rev(seq, root, parent, entry.message));
    parent = root;
    seq += 1;
  }
}

/** 匿名实例（三段地址）：chain 落到 main 支；hubRefPath 的三段形按 `${name}/${seq}` 建键 */
function seedAnon(name: string, seq: number, chain: { doc: unknown; message: string }[]): void {
  const branches = new Map<string, Revision[]>([['main', []]]);
  anonInstances.set(`${name}/${seq}`, branches);
  let parent: string | null = null;
  let n = 1;
  for (const entry of chain) {
    const root = parseDocument(entry.doc).rootHash;
    docs.set(root, entry.doc);
    branches.get('main')!.unshift(rev(n, root, parent, entry.message));
    parent = root;
    n += 1;
  }
}

function seedDoc(doc: unknown): string {
  const root = parseDocument(doc).rootHash;
  docs.set(root, doc);
  return root;
}

function resetHub(opts: { aliases?: string[] } = {}): void {
  instances = new Map();
  anonInstances = new Map();
  docs = new Map();
  aliasList = opts.aliases ?? [ALIAS];
  instancePosts = [];
  branchPosts = [];
  revisionPosts = [];
  blobWrites = new Map();
  requestLog = [];
  uploadPosts = [];
  uploadSessions = new Map();
  ossUploads = new Map();
  completePosts = [];
  uploadFailOnce = null;
  ossFailOnce = null;
  completeFailOnce = null;
  failNextRevision = null;
  revisionReplyExtra = null;
  createReplyOverride = null;
  viewAccess = new Map();
  forkMirrorOn = new Set();
  viewRename = null;
  swapHeadOnViewNo = 0;
  viewFetches = 0;
  viewVisibility = new Map();
  visibilityPatches = [];
  failNextVisibilityPatch = false;
}

/** {hash} 子引用就地展开（hub 落库前自己展开——mock 同款） */
function expandDoc(doc: unknown): unknown {
  if (Array.isArray(doc)) return doc.map(expandDoc);
  if (doc === null || typeof doc !== 'object') return doc;
  const rec = doc as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rec };
  if (Array.isArray(rec.children)) {
    out.children = (rec.children as unknown[]).map((c) => {
      if (c !== null && typeof c === 'object' && !Array.isArray(c)) {
        const keys = Object.keys(c as Record<string, unknown>);
        if (keys.length === 1 && keys[0] === 'hash') {
          const target = docs.get((c as { hash: string }).hash);
          if (target !== undefined) return expandDoc(target);
        }
      }
      return expandDoc(c);
    });
  }
  return out;
}

function attachmentHashes(node: unknown, out: Set<string> = new Set()): Set<string> {
  if (node === null || typeof node !== 'object') return out;
  const n = node as { attachments?: { hash?: unknown }[]; children?: unknown[] };
  for (const a of n.attachments ?? []) if (typeof a.hash === 'string' && a.hash !== '') out.add(a.hash);
  for (const c of n.children ?? []) attachmentHashes(c, out);
  return out;
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const p = url.pathname;

    // OSS 直传 mock（预签名通道）：放在 Bearer 检查之前——直传绝不带 Authorization，
    // 请求头原样记下供用例断言
    const ossMatch = /^\/oss-mock\/([^/]+)$/.exec(p);
    if (ossMatch && req.method === 'PUT') {
      const id = decodeURIComponent(ossMatch[1]!);
      requestLog.push('blob-oss');
      if (ossFailOnce !== null) {
        const status = ossFailOnce;
        ossFailOnce = null;
        respond(res, status, { code: 'E_SIGNATURE_MISMATCH', message: 'the request signature does not match' });
        return;
      }
      ossUploads.set(id, { bytes: await readBodyBuffer(req), headers: { ...req.headers } });
      respond(res, 200, { ok: true });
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

    // 发起上传会话（照 hub 契约）：记请求体，回短时直传链接（指向本 hub 的 /oss-mock/:id）
    if (p === '/api/v1/blobs/uploads' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      requestLog.push('blob-upload');
      uploadPosts.push(body);
      if (uploadFailOnce !== null) {
        const r = uploadFailOnce;
        uploadFailOnce = null;
        respond(res, r.status, r.body);
        return;
      }
      const id = randomBytes(16).toString('hex');
      uploadSessions.set(id, {
        hash: typeof body.hash === 'string' ? body.hash : '',
        size: typeof body.size === 'number' ? body.size : 0,
        mime: typeof body.mime === 'string' ? body.mime : undefined,
      });
      respond(res, 200, {
        upload_id: id,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        exists: false,
        upload: { url: `${baseUrl}/oss-mock/${id}`, method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' } },
      });
      return;
    }

    // 完成上传会话：代 hub 登记（hash → 直传收到的字节），应答照契约
    const completeMatch = /^\/api\/v1\/blobs\/uploads\/([^/]+)\/complete$/.exec(p);
    if (completeMatch && req.method === 'POST') {
      const id = decodeURIComponent(completeMatch[1]!);
      requestLog.push('blob-complete');
      completePosts.push(id);
      if (completeFailOnce !== null) {
        const r = completeFailOnce;
        completeFailOnce = null;
        respond(res, r.status, r.body);
        return;
      }
      const session = uploadSessions.get(id);
      if (session === undefined) {
        respond(res, 400, { code: 'E_BLOB_UPLOAD', message: 'no such upload session' });
        return;
      }
      const bytes = ossUploads.get(id)?.bytes ?? Buffer.alloc(0);
      blobWrites.set(session.hash, bytes);
      respond(res, 200, {
        stored: true,
        hash: session.hash,
        bytes: bytes.length,
        format: 'png',
        url: `${baseUrl}/api/v1/blobs/${encodeURIComponent(session.hash)}`,
      });
      return;
    }

    if (p === '/api/v1/aliases' && req.method === 'GET') {
      requestLog.push('aliases');
      respond(res, 200, { aliases: aliasList.map((name) => ({ name })) });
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

    if (p === '/api/v1/instances' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      instancePosts.push(body);
      requestLog.push('instances');
      if (createReplyOverride !== null) {
        respond(res, createReplyOverride.status, createReplyOverride.body);
        return;
      }
      // 落点主体（照 resolvePopDest 的顺序：org 查无 404 → 非成员 403；别名查无 400）
      let owner: string;
      let ownerKind = 'profile';
      if (typeof body.org === 'string') {
        if (body.org === ORG) {
          owner = ORG;
          ownerKind = 'org';
        } else {
          respond(res, 404, { code: 'E_ORG_NOT_FOUND', message: 'the organization does not exist' });
          return;
        }
      } else if (typeof body.alias === 'string' && body.alias !== '') {
        if (!aliasList.includes(body.alias)) {
          respond(res, 400, { code: 'E_ALIAS_NOT_FOUND', message: `no alias '${body.alias}' under this account` });
          return;
        }
        owner = body.alias;
      } else {
        owner = OWNER;
      }
      const key = `${owner}/${body.name as string}`;
      if (instances.has(key)) {
        respond(res, 409, { code: 'E_DUPLICATE', message: `You already have an instance named "${body.name as string}"` });
        return;
      }
      instances.set(key, new Map([['main', []]]));
      respond(res, 201, { id: 'inst-push', name: body.name, visibility: body.visibility ?? 'PRIVATE', owner, owner_kind: ownerKind });
      return;
    }

    // 匿名三段地址（practi 1.0 第 2 步：push --to / meta.source 的 seq 走三段路径）
    const anonRevGet = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)\/revisions\/([^/]+)$/.exec(p);
    if (anonRevGet && req.method === 'GET') {
      const ref = decodeURIComponent(anonRevGet[3]!);
      const doc = docs.get(ref);
      if (doc !== undefined) respond(res, 200, { root_hash: ref, document: doc, status: 'ANONYMOUS', source: null });
      else respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
      return;
    }
    const anonMatch = /^\/api\/v1\/instances\/anonymous\/([^/]+)\/(\d+)(\/branches\/([^/]+)\/revisions)?$/.exec(p);
    if (anonMatch) {
      const [, anonName, seqStr, anonRevSeg, anonBranch] = anonMatch;
      const branches = anonInstances.get(`${anonName}/${seqStr}`);
      if (!anonRevSeg) {
        if (!branches) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const wanted = url.searchParams.get('branch') ?? 'main';
        const chain = branches.get(wanted);
        if (chain === undefined) {
          respond(res, 404, { error: `Branch "${wanted}" not found`, code: 'E_BRANCH_NOT_FOUND' });
          return;
        }
        viewFetches += 1;
        respond(res, 200, {
          name: anonName,
          description: 'anonymous instance from the push mock hub',
          visibility: 'ANONYMOUS',
          owner: { account: 'anonymous' },
          branches: [...branches.entries()].map(([b, ch]) => ({ name: b, head_hash: ch[0]?.root_hash ?? null, is_default: b === 'main' })),
          branch: wanted,
          branch_head_hash: chain[0]?.root_hash ?? null,
          revisions: chain,
          fork: null,
          issues_enabled: true,
          // 权限位照 hub：这里按「请求者就是匿名化的主人」建模（append 用例要过本地预检）
          writable: true,
          manageable: true,
          privileged: true,
        });
        return;
      }
      if (req.method === 'POST') {
        if (!branches) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const target = decodeURIComponent(anonBranch!);
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        requestLog.push('revision');
        revisionPosts.push({ owner: 'anonymous', name: anonName, branch: target, force: false, body });
        if (failNextRevision) {
          const r = failNextRevision;
          failNextRevision = null;
          respond(res, r.status, r.body);
          return;
        }
        const chain = branches.get(target);
        if (chain === undefined) {
          respond(res, 404, { error: `Branch "${target}" not found`, code: 'E_BRANCH_NOT_FOUND' });
          return;
        }
        const head = chain[0]?.root_hash ?? null;
        const given = body.parent_hash;
        if (given !== undefined && given !== head) {
          respond(res, 409, { code: 'E_HEAD_MOVED', message: `parent_hash ${given as string} is not the current head (${head})` });
          return;
        }
        const expanded = expandDoc(body.document);
        const missing = [...attachmentHashes(expanded)].filter((h) => !blobWrites.has(h));
        if (missing.length > 0) {
          respond(res, 400, { code: 'E_BLOB_MISSING', message: `${missing.length} attachment byte(s) missing`, missing });
          return;
        }
        const root = parseDocument(expanded).rootHash;
        docs.set(root, expanded);
        const effectiveParent = given !== undefined ? (given as string | null) : head;
        chain.unshift(rev((chain[0]?.seq ?? 0) + 1, root, effectiveParent, typeof body.message === 'string' ? body.message : ''));
        respond(res, 201, { seq: chain[0]!.seq, root_hash: root, ...(revisionReplyExtra ?? {}) });
        return;
      }
    }

    const instMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)(\/branches(\/([^/]+)\/revisions)?)?$/.exec(p);
    if (instMatch) {
      const [, owner, name, branchSeg, , branchName] = instMatch;
      const key = `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;
      const branches = instances.get(key);
      if (!branchSeg && req.method === 'GET') {
        if (!branches) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const wanted = url.searchParams.get('branch') ?? 'main';
        const chain = branches.get(wanted);
        if (chain === undefined) {
          respond(res, 404, { error: `Branch "${wanted}" not found`, code: 'E_BRANCH_NOT_FOUND' });
          return;
        }
        viewFetches += 1;
        if (swapHeadOnViewNo === viewFetches && chain.length > 0) {
          const head = chain[0]!.root_hash;
          const rival = parseDocument({ ...DOC3, content: 'A rival revision pushed concurrently.' }).rootHash;
          docs.set(rival, { ...DOC3, content: 'A rival revision pushed concurrently.' });
          chain.unshift(rev((chain[0]!.seq ?? 0) + 1, rival, head, 'rival push'));
        }
        const viewKey = `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;
        // 权限位照 hub 的 getInstance（owner true/true/true；用例可覆写成 editor/viewer/旁人）
        const access = viewAccess.get(viewKey) ?? { writable: true, manageable: true, privileged: true };
        respond(res, 200, {
          name: viewRename?.name ?? decodeURIComponent(name),
          description: 'Served by the push mock hub',
          visibility: viewVisibility.get(viewKey) ?? 'PRIVATE',
          owner: { account: viewRename?.account ?? decodeURIComponent(owner) },
          branches: [...branches.entries()].map(([b, ch]) => ({ name: b, head_hash: ch[0]?.root_hash ?? null, is_default: b === 'main' })),
          branch: wanted,
          branch_head_hash: chain[0]?.root_hash ?? null,
          revisions: chain,
          fork: forkMirrorOn.has(viewKey)
            ? { upstream_available: true, upstream: { owner: 'upstream', name: 'orig', ref: 'upstream/orig' }, mirror_on: true, upstream_lost: false, can_mirror: true }
            : null,
          issues_enabled: true,
          writable: access.writable,
          manageable: access.manageable,
          privileged: access.privileged,
        });
        return;
      }
      // PATCH visibility（practi visibility 命令与 push --public 的收口）：记下并真改视图态
      if (req.method === 'PATCH' && !branchSeg) {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const patchKey = `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;
        if (!instances.has(patchKey)) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        if (failNextVisibilityPatch) {
          failNextVisibilityPatch = false;
          respond(res, 403, {
            code: 'E_PUBLISH_NOT_ALLOWED',
            message: `Alias "${decodeURIComponent(owner)}" cannot publish public content`,
          });
          return;
        }
        visibilityPatches.push({ owner: decodeURIComponent(owner), name: decodeURIComponent(name), body });
        viewVisibility.set(patchKey, typeof body.visibility === 'string' ? body.visibility : 'PRIVATE');
        requestLog.push('visibility');
        respond(res, 200, { ok: true, changes: { fields: ['visibility'] } });
        return;
      }
      if (branchSeg === '/branches' && req.method === 'POST') {
        if (!branches) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const body = JSON.parse(await readBody(req)) as { name: string; from_hash?: string };
        branchPosts.push(body);
        requestLog.push('branch');
        if (branches.has(body.name)) {
          respond(res, 409, { code: 'E_DUPLICATE', message: `branch "${body.name}" already exists` });
          return;
        }
        const main = branches.get('main')!;
        if (body.from_hash !== undefined) {
          // 照真 hub：显式 from_hash 必须是实例已登记版本（E_NOT_FOUND）
          if (!docs.has(body.from_hash) || !main.some((r) => r.root_hash === body.from_hash)) {
            respond(res, 404, { code: 'E_NOT_FOUND', message: 'from_hash must be a revision registered on this instance' });
            return;
          }
          const idx = main.findIndex((r) => r.root_hash === body.from_hash);
          branches.set(body.name, main.slice(idx).map((r) => ({ ...r })));
        } else {
          branches.set(body.name, main.map((r) => ({ ...r })));
        }
        respond(res, 201, { name: body.name, head_hash: branches.get(body.name)![0]?.root_hash ?? null, is_default: false });
        return;
      }
      if (branchName && branchSeg === `/branches/${branchName}/revisions` && req.method === 'POST') {
        if (!branches) {
          respond(res, 404, { error: 'Instance not found', code: 'E_INSTANCE_NOT_FOUND' });
          return;
        }
        const target = decodeURIComponent(branchName);
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        if (url.searchParams.get('force') === '1') {
          requestLog.push('revision');
          revisionPosts.push({ owner: decodeURIComponent(owner), name: decodeURIComponent(name), branch: target, force: true, body });
          // 照真 hub 的 forceRewriteBranch（hub 仓 instances.ts 4188–4503）：整实例重建——
          // parent 缺失 400 E_SCHEMA、stable 排序重编号 1..n、支表对齐（缺席的非默认支删、
          // 默认支挪到新链头）、应答 { ok, instance_id, head, dropped, commits }
          const commits = body.commits as { root_hash: string; parent_hash: string | null; message: string }[];
          if (!Array.isArray(commits) || commits.length === 0) {
            respond(res, 400, { code: 'E_SCHEMA', message: 'force push must carry a non-empty `commits` array' });
            return;
          }
          const seenRoots = new Set<string>();
          for (const c of commits) {
            if (seenRoots.has(c.root_hash)) {
              respond(res, 400, { code: 'E_SCHEMA', message: 'the chain carries the same root twice (§9.1: one row per root)' });
              return;
            }
            seenRoots.add(c.root_hash);
          }
          const rootsInCommits = new Set(commits.map((c) => c.root_hash));
          const broken = commits.find((c) => c.parent_hash !== null && !rootsInCommits.has(c.parent_hash));
          if (broken) {
            respond(res, 400, { code: 'E_SCHEMA', message: 'the chain is broken (a parent is missing from `commits`)' });
            return;
          }
          const sorted = [...commits].sort((a, b) => (a.parent_hash === null ? -1 : b.parent_hash === null ? 1 : 0));
          const placed = new Set<string | null>([null]);
          const ordered: { root_hash: string; parent_hash: string | null; message: string; seq: number }[] = [];
          while (ordered.length < sorted.length) {
            const next = sorted.find((c) => placed.has(c.parent_hash) && !placed.has(c.root_hash));
            if (!next) {
              respond(res, 400, { code: 'E_SCHEMA', message: 'the chain is broken (a parent is missing from `commits`)' });
              return;
            }
            ordered.push({ ...next, seq: ordered.length + 1 });
            placed.add(next.root_hash);
          }
          const newRoots = new Set(ordered.map((c) => c.root_hash));
          const pointers = { ...((body.branches ?? {}) as Record<string, string | null>) };
          const dangling = Object.entries(pointers).find(([, r]) => r !== null && !newRoots.has(r));
          if (dangling) {
            respond(res, 400, { code: 'E_SCHEMA', message: `branch "${dangling[0]}" points at ${dangling[1]}, which is not on the new chain` });
            return;
          }
          // 缺席的目标支（这条路径上的默认）落新链头——practi 的改写计划恒带目标支指针，
          // 这里只是 mock 的兜底（placements 的末位只在单链改写时恰好是新头）
          if (!(target in pointers)) pointers[target] = ordered[ordered.length - 1]!.root_hash;
          // 照真 hub 的 forceRewriteBranch：应答的 head＝全部提交按链序排放后的最后一条（ordered 末位），
          // 不是目标支的头——别的支的历史接在 commits 后面时，末位是别的支的头（2026-12-31 真 CLI e2e
          // 抓到 practi 1.3.4 把它当目标支的头；此前 mock 把它写成目标支指针，和真 hub 不一致）
          const head = ordered[ordered.length - 1]!.root_hash;
          for (const d of (body.documents as { root_hash: string; document: unknown }[] | undefined) ?? []) {
            docs.set(d.root_hash, d.document);
          }
          const seqByRoot = new Map(ordered.map((c) => [c.root_hash, c.seq]));
          const byRoot = new Map(ordered.map((c) => [c.root_hash, c]));
          const historyFrom = (headRoot: string | null): Revision[] => {
            const path: { root_hash: string; parent_hash: string | null; message: string }[] = [];
            for (let cur = headRoot; cur !== null; ) {
              const c = byRoot.get(cur)!;
              path.push(c);
              cur = c.parent_hash;
            }
            return path.map((c) => rev(seqByRoot.get(c.root_hash)!, c.root_hash, c.parent_hash, c.message));
          };
          const oldRoots = new Set<string>();
          for (const ch of branches.values()) for (const r of ch) oldRoots.add(r.root_hash);
          const next = new Map<string, Revision[]>();
          for (const [b, headRoot] of Object.entries(pointers)) next.set(b, historyFrom(headRoot));
          // 缺席的默认支（main）不删——挪到新链头；其余缺席的支随重建消失
          if (!next.has('main')) next.set('main', historyFrom(head));
          instances.set(key, next);
          const dropped = [...oldRoots].filter((r) => !newRoots.has(r)).length;
          respond(res, 200, { ok: true, instance_id: 'inst-force', head, dropped, commits: ordered.length });
          return;
        }
        requestLog.push('revision');
        revisionPosts.push({ owner: decodeURIComponent(owner), name: decodeURIComponent(name), branch: target, force: false, body });
        if (failNextRevision) {
          const r = failNextRevision;
          failNextRevision = null;
          respond(res, r.status, r.body);
          return;
        }
        const chain = branches.get(target);
        if (chain === undefined) {
          respond(res, 404, { error: `Branch "${target}" not found`, code: 'E_BRANCH_NOT_FOUND' });
          return;
        }
        const head = chain[0]?.root_hash ?? null;
        const given = body.parent_hash;
        if (given !== undefined && given !== head) {
          respond(res, 409, { code: 'E_HEAD_MOVED', message: `parent_hash ${given as string} is not the current head (${head})` });
          return;
        }
        const expanded = expandDoc(body.document);
        const missing = [...attachmentHashes(expanded)].filter((h) => !blobWrites.has(h));
        if (missing.length > 0) {
          respond(res, 400, { code: 'E_BLOB_MISSING', message: `${missing.length} attachment byte(s) missing`, missing });
          return;
        }
        const root = parseDocument(expanded).rootHash;
        docs.set(root, expanded);
        const effectiveParent = given !== undefined ? (given as string | null) : head;
        chain.unshift(rev((chain[0]?.seq ?? 0) + 1, root, effectiveParent, typeof body.message === 'string' ? body.message : ''));
        respond(res, 201, { seq: chain[0]!.seq, root_hash: root, ...(revisionReplyExtra ?? {}) });
        return;
      }
    }

    const revMatch = /^\/api\/v1\/instances\/([^/]+)\/([^/]+)\/revisions\/([^/]+)$/.exec(p);
    if (revMatch && req.method === 'GET') {
      const ref = decodeURIComponent(revMatch[3]!);
      const doc = docs.get(ref);
      if (doc !== undefined) respond(res, 200, { root_hash: ref, document: doc, status: 'PRIVATE', source: null });
      else respond(res, 404, { error: 'Revision not found', code: 'E_REVISION_NOT_FOUND' });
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

/** mock hub + 已登录凭据的配置家 */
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
      scope: 'practice:read practice:write practice:delete profile:write',
      client_name: 'practi cli',
      access_token: 'mock-access',
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
  return dir;
}

const draftFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.json`);
const metaFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.meta.json`);
const readMeta = (home: string, name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(metaFile(home, name), 'utf8')) as Record<string, unknown>;
const readDraft = (home: string, name: string): unknown => JSON.parse(fs.readFileSync(draftFile(home, name), 'utf8'));
const hexOf = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** 编辑工作稿（原样改内容，文档仍是合法 POP） */
function editDraft(home: string, name: string, doc: unknown): void {
  fs.writeFileSync(draftFile(home, name), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

/** 手写 meta（摆 pending_blobs 等用） */
function writeMeta(home: string, name: string, patch: Record<string, unknown>): void {
  fs.writeFileSync(
    metaFile(home, name),
    `${JSON.stringify({ version: 1, name, created_at: '2026-12-19T00:00:00.000Z', file_hash: null, source: null, base: null, last_push: null, pending_blobs: [], ...patch }, null, 2)}\n`,
    'utf8',
  );
}

describe('push：新建实例', () => {
  it('不带 --to 的裸稿：POST instances（alias ""）→ main 落首版（parent null）；stdout action create；stderr 指 visibility；meta 全记', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(instancePosts).toEqual([{ name: 'tea', visibility: 'PRIVATE', alias: '' }]);
    expect(revisionPosts).toHaveLength(1);
    expect(revisionPosts[0]!.body.parent_hash).toBeNull();
    expect(revisionPosts[0]!.body.message).toBe('Brew tea'); // 缺省说明＝文档名
    expect(requestLog).toEqual(['instances', 'revision']);
    expect(json(out.stdout)).toEqual({
      practice: 'tester/tea',
      branch: 'main',
      action: 'create',
      seq: 1,
      root_hash: r3,
      message: 'Brew tea',
    });
    expect(out.stderr).toMatch(/practi visibility tester\/tea public/);
    // 新建成功那行带现成的网页地址（/u/ 不能少，卡点 10）；跟着配置的 hub 地址走，不写死
    expect(out.stderr).toMatch(/page: http:\/\/127\.0\.0\.1:\d+\/u\/tester\/tea/);
    const meta = readMeta(home, 'tea');
    expect(meta.source).toEqual({ kind: 'instance', owner: OWNER, name: 'tea', branch: 'main', seq: null });
    expect(meta.base).toEqual({ seq: 1, root_hash: r3 });
    expect(meta.last_push).toMatchObject({ owner: OWNER, name: 'tea', branch: 'main', seq: 1, root_hash: r3 });
    expect(meta.file_hash).toBe(hexOf(draftFile(home, 'tea'))); // 同步点
    expect(meta.pending_blobs).toEqual([]);
  });

  it('署名是别名（PRACTI_ALIAS）→ 创建请求带那个别名、owner 回填别名空间', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea'], { env: { PRACTI_ALIAS: ALIAS } });
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(instancePosts[0]).toMatchObject({ name: 'tea', alias: ALIAS });
    expect(json(out.stdout).practice).toBe(`${ALIAS}/tea`);
    expect(readMeta(home, 'tea').source).toEqual({ kind: 'instance', owner: ALIAS, name: 'tea', branch: 'main', seq: null });
  });

  it('--to 我的账号：主体键都不带；--to 别名：带 alias（aliases 清单查证）；--to 组织：带 org、owner_kind org', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });

    const mine = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea-x`]);
    expect(mine.code, `stdout=${mine.stdout} stderr=${mine.stderr}`).toBe(0);
    expect(instancePosts[0]).toEqual({ name: 'tea-x', visibility: 'PRIVATE' }); // alias/org 键都不带
    expect(json(mine.stdout).practice).toBe(`${OWNER}/tea-x`);

    const aliasPush = await pop(home, ['push', 'tea', '--to', `${ALIAS}/tea-y`]);
    expect(aliasPush.code, `stdout=${aliasPush.stdout} stderr=${aliasPush.stderr}`).toBe(0);
    expect(instancePosts[1]).toEqual({ name: 'tea-y', visibility: 'PRIVATE', alias: ALIAS });
    expect(json(aliasPush.stdout).practice).toBe(`${ALIAS}/tea-y`);

    const orgPush = await pop(home, ['push', 'tea', '--to', `${ORG}/tea-z`]);
    expect(orgPush.code, `stdout=${orgPush.stdout} stderr=${orgPush.stderr}`).toBe(0);
    expect(instancePosts[2]).toEqual({ name: 'tea-z', visibility: 'PRIVATE', org: ORG });
    expect(json(orgPush.stdout).practice).toBe(`${ORG}/tea-z`);
    expect(readMeta(home, 'tea').source).toEqual({ kind: 'instance', owner: ORG, name: 'tea-z', branch: 'main', seq: null });
  });

  it('--to 组织查无（三不靠）→ 原码透传 + 「neither your account…」的 hint', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea', '--to', 'ghost-org/tea']);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_ORG_NOT_FOUND');
    expect(err.hint).toMatch(/neither your account, nor one of your aliases, nor an organization you belong to/);
    expect(err.hint).toContain('practi alias create');
    expect(revisionPosts).toHaveLength(0);
  });

  it('重名（E_DUPLICATE，视图 404 后创建时撞名——并发竞态形态）→ hint 指 practi pull 或 --to 换名；零 revision 请求', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first' }]);
    const home = await hubHome();
    await pop(home, ['new', 'other', '--from', '-'], { input: JSON.stringify(DOC3) });
    // 视图对 other 地址 404（实例不在），创建时撞上已有同名——mock 用覆写应答模拟这个竞态
    createReplyOverride = { status: 409, body: { code: 'E_DUPLICATE', message: 'You already have an instance named "other"' } };
    const out = await pop(home, ['push', 'other', '--to', `${OWNER}/other`]);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_DUPLICATE');
    expect(err.hint).toContain('practi pull tester/other');
    expect(err.hint).toContain('--to');
    expect(requestLog).toEqual(['instances']);
    expect(revisionPosts).toHaveLength(0);
  });
});

describe('push：--public（推完确保公开；2026-12-19）', () => {
  it('新建 + --public：hub 只肯建私有（POST 仍 PRIVATE），落完首版 PATCH 成公开；stdout 带 visibility；stderr 是审核提示、不再指 visibility 命令', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea', '--public']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(instancePosts).toEqual([{ name: 'tea', visibility: 'PRIVATE', alias: '' }]); // 创建期一律私有（hub 口径）
    expect(visibilityPatches).toEqual([{ owner: OWNER, name: 'tea', body: { visibility: 'PUBLIC' } }]);
    expect(requestLog).toEqual(['instances', 'revision', 'visibility']);
    expect(json(out.stdout)).toEqual({
      practice: 'tester/tea',
      branch: 'main',
      action: 'create',
      seq: 1,
      root_hash: r3,
      message: 'Brew tea',
      visibility: { from: 'PRIVATE', to: 'PUBLIC' },
    });
    expect(out.stderr).toMatch(/review of the head version is queued/);
    expect(out.stderr).not.toMatch(/request publication with/);
  });

  it('已有私有实例追加 + --public：推完 PATCH 公开（等价于推完顺手 visibility public）', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC1) });
    await pop(home, ['push', 'tea']);
    expect(visibilityPatches).toHaveLength(0); // 不带 --public 照旧私有
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--public']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(visibilityPatches).toEqual([{ owner: OWNER, name: 'tea', body: { visibility: 'PUBLIC' } }]);
    expect(json(out.stdout).action).toBe('commit');
    expect(json(out.stdout).visibility).toEqual({ from: 'PRIVATE', to: 'PUBLIC' });
    // PATCH 真改了视图态：再推一次 --public 就是空转（已是公开，不再 PATCH）
    editDraft(home, 'tea', { ...DOC3, content: 'The fourth revision body with enough prose to pass the quality bar easily.' });
    const again = await pop(home, ['push', 'tea', '--public']);
    expect(again.code, `stdout=${again.stdout} stderr=${again.stderr}`).toBe(0);
    expect(visibilityPatches).toHaveLength(1);
    expect(json(again.stdout).visibility).toBeUndefined();
  });

  it('已公开／匿名实例 + --public：原样不动（匿名不该被悄悄拉回实名），零 PATCH', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC1) });
    viewVisibility.set(`${OWNER}/tea`, 'PUBLIC');
    await pop(home, ['new', 'anon', '--from', '-'], { input: JSON.stringify(DOC2) });
    viewVisibility.set(`${OWNER}/anon`, 'ANONYMOUS');
    const pub = await pop(home, ['push', 'tea', '--public']);
    expect(pub.code, `stdout=${pub.stdout} stderr=${pub.stderr}`).toBe(0);
    const anon = await pop(home, ['push', 'anon', '--public']);
    expect(anon.code, `stdout=${anon.stdout} stderr=${anon.stderr}`).toBe(0);
    expect(visibilityPatches).toEqual([]);
    expect(requestLog).toEqual(['instances', 'revision', 'instances', 'revision']);
    expect(json(pub.stdout).visibility).toBeUndefined();
    expect(json(anon.stdout).visibility).toBeUndefined();
  });

  it('PATCH 被拒（403 E_PUBLISH_NOT_ALLOWED）→ 非 0 退出、内容已上 hub 的状态说清 + 补救命令', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    failNextVisibilityPatch = true;
    const out = await pop(home, ['push', 'tea', '--public']);
    expect(out.code).not.toBe(0);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_PUBLISH_NOT_ALLOWED');
    expect(err.hint).toMatch(/the push itself landed/);
    expect(err.hint).toMatch(/practi visibility tester\/tea public/);
    expect(revisionPosts).toHaveLength(1); // 内容已落
  });
});

describe('push：追加', () => {
  it('拉来的稿推回去：基准=meta.base==支头、说明缺省 update、meta 更新到新头', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(revisionPosts).toHaveLength(1);
    expect(revisionPosts[0]!.body.parent_hash).toBe(r2);
    expect(revisionPosts[0]!.body.message).toBe('update'); // 追加的缺省说明
    expect(revisionPosts[0]!.body.document).toEqual(DOC3);
    expect(json(out.stdout)).toEqual({ practice: 'tester/tea', branch: 'main', action: 'commit', seq: 3, root_hash: r3, message: 'update' });
    const meta = readMeta(home, 'tea');
    expect(meta.source).toEqual({ kind: 'instance', owner: OWNER, name: 'tea', branch: 'main', seq: null });
    expect(meta.base).toEqual({ seq: 3, root_hash: r3 });
    expect(meta.last_push).toMatchObject({ seq: 3, root_hash: r3 });
    expect(meta.file_hash).toBe(hexOf(draftFile(home, 'tea')));
  });

  it('--base vN／哈希（前缀）显式声明基准；--base 不是支头 → 本地拒 E_HEAD_MOVED（hint 三条路），零写请求', async () => {
    resetHub();
    const chain = [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }];
    seedInstance(`${OWNER}/tea`, chain);
    seedInstance(`${OWNER}/tea2`, chain);
    seedInstance(`${OWNER}/tea3`, chain);
    const home = await hubHome();
    await pop(home, ['new', 'fresh', '--from', '-'], { input: JSON.stringify(DOC3) });

    const vBase = await pop(home, ['push', 'fresh', '--to', `${OWNER}/tea`, '--base', 'v2', '--no-origin']);
    expect(vBase.code, `stdout=${vBase.stdout} stderr=${vBase.stderr}`).toBe(0);
    expect(revisionPosts[0]!.body.parent_hash).toBe(r2);

    await pop(home, ['new', 'fresh2', '--from', '-'], { input: JSON.stringify(DOC3) });
    const byHash = await pop(home, ['push', 'fresh2', '--to', `${OWNER}/tea2`, '--base', r2.slice(0, 19), '--no-origin']);
    expect(byHash.code, `stdout=${byHash.stdout} stderr=${byHash.stderr}`).toBe(0);
    expect(revisionPosts[1]!.body.parent_hash).toBe(r2);

    await pop(home, ['new', 'stale', '--from', '-'], { input: JSON.stringify(DOC3) });
    const moved = await pop(home, ['push', 'stale', '--to', `${OWNER}/tea3`, '--base', 'v1']);
    expect(moved.code).toBe(1);
    const err = json(moved.stdout).error;
    expect(err.code).toBe('E_HEAD_MOVED');
    expect(err.hint).toMatch(/practi pull tester\/tea3@main/);
    expect(err.hint).toMatch(/practi push stale --to tester\//);
    expect(err.hint).toContain('@<new-branch>');
    // 10.2 第 2 条：ref 自带 @支 时不再拼出两个 @（旧话是 tester/tea3@main@<new-branch>）
    expect(err.hint).toMatch(/practi push stale --to tester\/tea3@<new-branch>/);
    expect(err.hint).not.toContain('@main@');
    expect(revisionPosts).toHaveLength(2); // 前两次成功，本地拒零请求
  });

  it('支头在本地基准之后动了（pull 后 hub 又走了）→ E_HEAD_MOVED 零写请求；缺基准（无 --base 也无可用 meta.base）→ 用法错 64', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    // hub 头往前走了（本地稿还基于 v2）
    const branches = instances.get(`${OWNER}/tea`)!;
    branches.get('main')!.unshift(rev(3, r3, r2, 'third revision'));
    docs.set(r3, DOC3);
    editDraft(home, 'tea', DOC3);
    const moved = await pop(home, ['push', 'tea']);
    expect(moved.code).toBe(1);
    expect(json(moved.stdout).error.code).toBe('E_HEAD_MOVED');
    expect(requestLog).toEqual([]); // 零写请求

    const noBase = await pop(home, ['new', 'fresh', '--from', '-'], { input: JSON.stringify(DOC3) });
    expect(noBase.code).toBe(0);
    const usage = await pop(home, ['push', 'fresh', '--to', `${OWNER}/tea`, '--no-origin']);
    expect(usage.code).toBe(64);
    expect(json(usage.stdout).error.code).toBe('E_USAGE');
    expect(json(usage.stdout).error.message).toMatch(/declare what you based it on with --base, or pull it first/);
    expect(requestLog).toEqual([]);
  });

  it('文档根 == 支头 → action none、零写请求；meta 记同步点（base/last_push/file_hash）', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    const out = await pop(home, ['push', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({
      practice: 'tester/tea',
      branch: 'main',
      action: 'none',
      root_hash: r2,
      message: `nothing to push — the draft matches tester/tea@main v2 (${r2.slice('sha256:'.length, 'sha256:'.length + 12)})`,
    });
    expect(requestLog).toEqual([]);
    const meta = readMeta(home, 'tea');
    expect(meta.base).toEqual({ seq: 2, root_hash: r2 });
    expect(meta.last_push).toMatchObject({ seq: 2, root_hash: r2 });
    expect(meta.file_hash).toBe(hexOf(draftFile(home, 'tea')));
  });

  it('hub 回 409 E_HEAD_MOVED → 同款 hint；hub 回 E_BLOB_MISSING → 不自动重试，hint 指 blob add', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);

    failNextRevision = { status: 409, body: { code: 'E_HEAD_MOVED', message: 'branch head moved' } };
    const conflict = await pop(home, ['push', 'tea', '--no-origin']);
    expect(conflict.code).toBe(1);
    const moved = json(conflict.stdout).error;
    expect(moved.code).toBe('E_HEAD_MOVED');
    expect(moved.status).toBe(409);
    expect(moved.hint).toContain('@<new-branch>');
    expect(revisionPosts).toHaveLength(1);

    const attached = { ...DOC3, attachments: [{ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length }] };
    editDraft(home, 'tea', attached);
    const missing = await pop(home, ['push', 'tea', '--no-origin']);
    expect(missing.code).toBe(1);
    const blobErr = json(missing.stdout).error;
    expect(blobErr.code).toBe('E_BLOB_MISSING');
    expect(blobErr.hint).toMatch(/practi blob add tea <file> --at <node>, then push again/);
    expect(revisionPosts).toHaveLength(2); // 只试了一次，不自动重试
  });

  it('预检不过（E_ 级文档）→ E_LOCAL（details 带 findings）、零请求；稿不存在 → E_DRAFT_NOT_FOUND；未登录 → 退出 2', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }]);
    const home = await hubHome();
    await pop(home, ['new', 'broken', '--from', '-'], { input: JSON.stringify(DOC_E) });
    const bad = await pop(home, ['push', 'broken']);
    expect(bad.code).toBe(1);
    const err = json(bad.stdout).error;
    expect(err.code).toBe('E_LOCAL');
    expect(err.details[0]!.code).toBe('E_SCHEMA');
    expect(err.hint).toMatch(/practi lint broken/);
    expect(requestLog).toEqual([]);

    const ghost = await pop(home, ['push', 'ghost']);
    expect(ghost.code).toBe(1);
    expect(json(ghost.stdout).error.code).toBe('E_DRAFT_NOT_FOUND');
    expect(json(ghost.stdout).error.hint).toContain('practi ls');

    const bare = tempDataDir();
    await init(bare);
    useHubUrl(baseUrl);
    await pop(bare, ['new', 'lonely']);
    const anon = await pop(bare, ['push', 'lonely']);
    expect(anon.code).toBe(2);
    expect(json(anon.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });
});

describe('push：匿名落点（1.0 第 9 节的先行修复）', () => {
  const DOC4 = {
    type: 'action', name: 'Brew tea', description: 'how a good cup is brewed',
    content: 'The fourth revision body with enough prose to pass the quality bar easily.',
    outputs: [{ name: 'tea', spec: 'exists' }],
  };
  const r4 = parseDocument(DOC4).rootHash;

  it('meta.source 的匿名 seq 在 finish 里保留（landing.seq）：下一次不带 --to 的 push 仍走三段地址', async () => {
    resetHub();
    seedAnon('tea', 3, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', 'anonymous/tea/3']);
    expect(readMeta(home, 'tea').source).toEqual({ kind: 'instance', owner: 'anonymous', name: 'tea', branch: 'main', seq: 3 });
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect((json(out.stdout) as { practice: string }).practice).toBe('anonymous/tea');
    // 修复点：finish 写 meta.source.seq = landing.seq（曾恒为 null，下一次 push 找不到实例）
    expect(readMeta(home, 'tea').source).toEqual({ kind: 'instance', owner: 'anonymous', name: 'tea', branch: 'main', seq: 3 });
    editDraft(home, 'tea', DOC4);
    const again = await pop(home, ['push', 'tea', '--no-origin']);
    expect(again.code, `stdout=${again.stdout} stderr=${again.stderr}`).toBe(0);
    expect(revisionPosts).toHaveLength(2);
    expect(revisionPosts[1]!.body.parent_hash).toBe(r3);
    expect(revisionPosts[1]!.owner).toBe('anonymous');
  });

  it('--to anonymous/<name>/<seq>：追加到已存在的匿名实例（匿名地址不能新建，这里只测追加）', async () => {
    resetHub();
    seedAnon('tea2', 5, [{ doc: DOC1, message: 'first revision' }]);
    const home = await hubHome();
    await pop(home, ['new', 'fresh', '--from', '-'], { input: JSON.stringify(DOC2) });
    const out = await pop(home, ['push', 'fresh', '--to', 'anonymous/tea2/5', '--base', 'v1', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({ practice: 'anonymous/tea2', branch: 'main', action: 'commit', seq: 2, root_hash: r2, message: 'update' });
    expect(revisionPosts[0]).toMatchObject({ owner: 'anonymous', name: 'tea2', branch: 'main' });
    expect(revisionPosts[0]!.body.parent_hash).toBe(r1);
    expect(readMeta(home, 'fresh').source).toEqual({ kind: 'instance', owner: 'anonymous', name: 'tea2', branch: 'main', seq: 5 });
  });

  it('--to 匿名地址查无 → E_INSTANCE_NOT_FOUND，不能新建（零 POST /instances）', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'lone', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'lone', '--to', 'anonymous/tea3/9']);
    expect(out.code).toBe(1);
    const body = json(out.stdout).error;
    expect(body.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(body.message).toContain('anonymous/tea3/9 does not exist');
    expect(body.message).toContain('cannot be created by push');
    expect(requestLog).not.toContain('instances');
    expect(revisionPosts).toHaveLength(0);
  });
});

describe('push：隐式建支', () => {
  it('基准已登记 → POST branches 带 from_hash=base.root_hash，首版接在它后面', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea@dev`, '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(branchPosts).toEqual([{ name: 'dev', from_hash: r2 }]);
    expect(requestLog).toEqual(['branch', 'revision']);
    expect(revisionPosts[0]!.branch).toBe('dev');
    expect(revisionPosts[0]!.body.parent_hash).toBe(r2);
    expect(json(out.stdout)).toMatchObject({ practice: 'tester/tea', branch: 'dev', action: 'commit', seq: 3 });
    expect(readMeta(home, 'tea').source).toEqual({ kind: 'instance', owner: OWNER, name: 'tea', branch: 'dev', seq: null });
  });

  it('基准未登记 → 建支不带 from_hash（默认支头起步）；--base vN 与支头对上后照常追加', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    seedDoc(DOC_LOOSE);
    const home = await hubHome();
    const loose = await pop(home, ['pull', rLoose]);
    expect(loose.code).toBe(0);
    const draft = json(loose.stdout).draft as string;
    editDraft(home, draft, DOC3);
    const out = await pop(home, ['push', draft, '--to', `${OWNER}/tea@dev`, '--base', 'v2', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(branchPosts).toEqual([{ name: 'dev' }]); // from_hash 键不出现
    expect(revisionPosts[0]!.body.parent_hash).toBe(r2);
    expect(json(out.stdout)).toMatchObject({ branch: 'dev', action: 'commit', seq: 3 });
  });
});

describe('push：附件先传再写（上传会话三步）', () => {
  /** 一份引用 fig.png 的稿：pull 到 tea、写引用与 attachments、meta 记 pending；
   *  withBytes=false 时不往本地附件库放字节（E_BLOB_MISSING 用例） */
  async function attachmentHome(opts: { withBytes: boolean }): Promise<string> {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    const attached = { ...DOC3, content: 'See ![fig](fig.png) in detail, then steep as described at length here.', attachments: [{ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length }] };
    editDraft(home, 'tea', attached);
    writeMeta(home, 'tea', { source: { kind: 'instance', owner: OWNER, name: 'tea', branch: 'main', seq: null }, base: { seq: 2, root_hash: r2 }, file_hash: hexOf(draftFile(home, 'tea')), pending_blobs: [{ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length }] });
    if (opts.withBytes) {
      fs.mkdirSync(path.join(home, 'blobs', FIG_HASH.slice(7, 9)), { recursive: true });
      fs.writeFileSync(path.join(home, 'blobs', FIG_HASH.slice(7, 9), FIG_HASH.slice(7)), BLOB_BYTES);
    }
    return home;
  }

  it('三步顺序正确（发起→直传→完成→写文档）；发起 body 的 hash/size/mime 对；直传请求体等于本地文件、不带 Authorization、带 upload.headers；stderr 一行一件；成功后 pending 清空、stdout 带 uploaded_blobs', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    // 作者先写引用（此刻媒体引用悬空、没有 attachments 表），再用 blob add --at 挂上
    editDraft(home, 'tea', {
      ...DOC3,
      content: 'See ![fig](fig.png) for the pouring diagram, then steep as described at length here.',
    });
    const bytesFile = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(bytesFile, BLOB_BYTES);
    const added = await pop(home, ['blob', 'add', 'tea', bytesFile, '--at', 'Brew tea']);
    expect(added.code, `stdout=${added.stdout} stderr=${added.stderr}`).toBe(0);

    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(requestLog).toEqual(['blob-upload', 'blob-oss', 'blob-complete', 'revision']); // 三步传完才写文档
    expect(uploadPosts).toEqual([{ hash: FIG_HASH, size: BLOB_BYTES.length, mime: 'image/png' }]);
    expect(ossUploads.size).toBe(1);
    const [ossId, oss] = [...ossUploads.entries()][0]!;
    expect(oss.bytes.equals(BLOB_BYTES)).toBe(true); // 直传的请求体＝本地文件字节
    expect(oss.headers.authorization).toBeUndefined(); // 直传绝不带凭据
    expect(oss.headers['content-type']).toBe('application/octet-stream'); // upload.headers 原样带上
    expect(completePosts).toEqual([ossId]);
    expect(out.stderr).toMatch(new RegExp(`uploading fig\\.png \\(${BLOB_BYTES.length} bytes\\)`));
    expect(blobWrites.get(FIG_HASH)!.equals(BLOB_BYTES)).toBe(true);
    expect(revisionPosts[0]!.body.parent_hash).toBe(r2);
    const body = json(out.stdout) as { uploaded_blobs?: string[] };
    expect(body.uploaded_blobs).toEqual(['fig.png']);
    expect(readMeta(home, 'tea').pending_blobs).toEqual([]); // 已上传的条目移除
  });

  it('本地缺字节 → E_BLOB_MISSING（hint 指 blob add），零写请求（发起之前就拦）；发起被拒 400 E_BLOB_REJECTED → 原码透传、hub 的 hint 带出；完成步 422 E_BLOB_TYPE 带两条出路', async () => {
    const home = await attachmentHome({ withBytes: false });

    const missing = await pop(home, ['push', 'tea', '--no-origin']);
    expect(missing.code).toBe(1);
    const err = json(missing.stdout).error;
    expect(err.code).toBe('E_BLOB_MISSING');
    expect(err.hint).toMatch(/practi blob add tea <file> --at <node>, then push again/);
    expect(requestLog).toEqual([]); // 零写请求

    // 字节在、发起被拒：原码 + hub 的 message；hub 应答体里的 hint 兜底带出（没有更具体的提示时）
    fs.mkdirSync(path.join(home, 'blobs', FIG_HASH.slice(7, 9)), { recursive: true });
    fs.writeFileSync(path.join(home, 'blobs', FIG_HASH.slice(7, 9), FIG_HASH.slice(7)), BLOB_BYTES);
    uploadFailOnce = { status: 400, body: { code: 'E_BLOB_REJECTED', message: 'rejected by the moderation gate', hint: 'the hub refused this attachment' } };
    const rejected = await pop(home, ['push', 'tea', '--no-origin']);
    expect(rejected.code).toBe(1);
    const rejErr = json(rejected.stdout).error;
    expect(rejErr.code).toBe('E_BLOB_REJECTED');
    expect(rejErr.message).toContain('rejected by the moderation gate');
    expect(rejErr.hint).toContain('the hub refused this attachment');
    expect(revisionPosts).toHaveLength(0);

    // hub 只收图片与 UTF-8 文本（形状超标的在完成步拒，422 E_BLOB_TYPE）：hint 把出路都写到
    completeFailOnce = { status: 422, body: { code: 'E_BLOB_TYPE', message: 'Only png/jpeg/webp/gif images are accepted' } };
    const wrongType = await pop(home, ['push', 'tea', '--no-origin']);
    expect(wrongType.code).toBe(1);
    const typeErr = json(wrongType.stdout).error;
    expect(typeErr.code).toBe('E_BLOB_TYPE');
    expect(typeErr.hint).toMatch(/fenced code block/);
    expect(typeErr.hint).toMatch(/UTF-8 text files up to 50000 characters/);
    expect(typeErr.hint).toMatch(/oversized one has to be shrunk/);
  });

  it('完成回 400 E_BLOB_CORRUPT（完成时字节与哈希不符）→ 失败、hint 建议重跑 push；零 revision、条目留在待传清单', async () => {
    const home = await attachmentHome({ withBytes: true });
    completeFailOnce = { status: 400, body: { code: 'E_BLOB_CORRUPT', message: 'bytes do not match the declared hash' } };
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_BLOB_CORRUPT');
    expect(err.hint).toMatch(/the upload did not complete — run push again/);
    expect(err.hint).toMatch(/practi blob add tea <file> --at <node>/);
    expect(revisionPosts).toHaveLength(0);
    expect(readMeta(home, 'tea').pending_blobs).toHaveLength(1);
  });

  it('完成回 404 E_BLOB_UPLOAD_MISSING（暂存字节不在了）→ 同款 hint', async () => {
    const home = await attachmentHome({ withBytes: true });
    completeFailOnce = { status: 404, body: { code: 'E_BLOB_UPLOAD_MISSING', message: 'the staged bytes are gone (expired or never uploaded)' } };
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_BLOB_UPLOAD_MISSING');
    expect(err.hint).toMatch(/the upload did not complete — run push again/);
    expect(err.hint).toMatch(/practi blob add tea <file> --at <node>/);
    expect(revisionPosts).toHaveLength(0);
  });

  it('OSS 直传回 403（签名不符）→ E_BLOB_UPLOAD、hint 说链接被拒或网络失败；完成步不再发', async () => {
    const home = await attachmentHome({ withBytes: true });
    ossFailOnce = 403;
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code).toBe(1);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_BLOB_UPLOAD');
    expect(err.message).toMatch(/the direct upload was refused by the storage service \(HTTP 403\)/);
    expect(err.hint).toBe('upload link rejected or network failed; run push again');
    expect(completePosts).toHaveLength(0);
    expect(revisionPosts).toHaveLength(0);
  });
});

describe('push：自动 origin（diff 在展开文档上做，回填内联节点，引用保持引用）', () => {
  it('改动节点带上 origin=[旧根]：POST 的 document 与写回的工作稿都有 origin、root_hash 是应用后的根；W_* 提示照出', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    // 根从动作变成实践（名字不变、内容大改）→ 根写 origin；新步骤写得很薄 → W_THIN_CONTENT／W_NO_VERIFY
    const thin = {
      type: 'practice',
      name: 'Brew tea',
      description: 'how a good cup is brewed, with a step',
      op: 'seq',
      children: [{ type: 'action', name: 'Boil', content: 'short' }],
    };
    editDraft(home, 'tea', thin);
    const out = await pop(home, ['push', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toMatch(/origin written to 1 node\(s\)/);
    // 回填 origin 之后 W_* 提示照出（按最终上传的那份文档算——拿回填前的工作台查会一条都不出）
    expect(out.stderr).toMatch(/quality hints — /);
    expect(out.stderr).toContain('W_NO_VERIFY');
    expect(out.stderr).toContain('refuse a push (nothing is sent)');
    const withOrigin = { ...thin, origin: [r2] };
    const appliedRoot = parseDocument(withOrigin).rootHash;
    expect(revisionPosts[0]!.body.document).toEqual(withOrigin);
    expect(json(out.stdout).root_hash).toBe(appliedRoot);
    // 工作稿写回：带 origin 的那份
    expect(JSON.parse(fs.readFileSync(draftFile(home, 'tea'), 'utf8'))).toEqual(withOrigin);
    expect(readMeta(home, 'tea').base).toEqual({ seq: 3, root_hash: appliedRoot });
    expect(readMeta(home, 'tea').file_hash).toBe(hexOf(draftFile(home, 'tea')));
  });

  it('带 {hash} 引用的稿：origin 只回填到内联节点，子引用原样保留；与 --no-origin 对照', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: P_DOC, message: 'composite head' }]);
    seedDoc(LEAF_DOC);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    // 作者把子树换成引用、再改根的描述——根因此真的变了（否则推出去是 none）
    editDraft(home, 'tea', { type: 'practice', name: 'Composite', description: 'a composite practice, refined by hand', op: 'seq', children: [{ hash: rLeaf }] });
    const out = await pop(home, ['push', 'tea']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toMatch(/origin written to 1 node\(s\)/);
    const posted = revisionPosts[0]!.body.document as Record<string, unknown>;
    expect(posted.children).toEqual([{ hash: rLeaf }]); // 引用保持引用
    expect(posted.origin).toEqual([rP]);
    // 写回的工作稿同样：引用是引用、根带 origin
    const saved = JSON.parse(fs.readFileSync(draftFile(home, 'tea'), 'utf8')) as Record<string, unknown>;
    expect(saved.children).toEqual([{ hash: rLeaf }]);
    expect(saved.origin).toEqual([rP]);
    // hub 侧展开后的根 = preflight 算出的根（stdout 的 root_hash）
    expect(json(out.stdout).root_hash).toBe(parseDocument(expandDoc({ ...saved })).rootHash);
  });

  it('引用子树不被写 origin、哈希不重算（2026-12-30 修）：children 仍是 {hash}，meta 记 hub 应答的根，再推不撞 E_HEAD_MOVED', async () => {
    // 生产撞到的形状：基准版本里是同名内联副本（没有 license），工作稿换成带 license 的
    // {hash} 引用并改了根的 content——同名 diff 会把引用子树判成「own fields 变了」，
    // 给它们写 origin 并重算哈希，造出 hub 上不存在的根
    const GOV_CHILD_A = {
      type: 'action', name: 'Provision bucket', description: 'a governed step',
      content: 'Create the bucket with versioning on and log the settings for the audit trail.',
      license: 'CC-BY-4.0',
      outputs: [{ name: 'bucket ready', spec: 'exists' }],
    };
    const GOV_CHILD_B = {
      type: 'action', name: 'Attach policy', description: 'a governed step',
      content: 'Attach the least-privilege policy and record the policy document id in the log.',
      license: 'CC-BY-4.0',
      outputs: [{ name: 'policy attached', spec: 'exists' }],
    };
    const GOV_BASE = {
      type: 'practice', name: 'Jsonld governance', description: 'a governance practice', op: 'seq',
      children: [
        { type: 'action', name: 'Provision bucket', description: 'a governed step', content: 'Create the bucket with versioning on and log the settings for the audit trail.', outputs: [{ name: 'bucket ready', spec: 'exists' }] },
        { type: 'action', name: 'Attach policy', description: 'a governed step', content: 'Attach the least-privilege policy and record the policy document id in the log.', outputs: [{ name: 'policy attached', spec: 'exists' }] },
      ],
    };
    const rGovBase = parseDocument(GOV_BASE).rootHash;
    const rA = parseDocument(GOV_CHILD_A).rootHash;
    const rB = parseDocument(GOV_CHILD_B).rootHash;
    resetHub();
    seedInstance(`${OWNER}/gov`, [{ doc: GOV_BASE, message: 'first revision' }]);
    docs.set(rA, GOV_CHILD_A);
    docs.set(rB, GOV_CHILD_B);
    const home = await hubHome();
    await pop(home, ['new', 'gov', '--from', '-'], {
      input: JSON.stringify({
        type: 'practice', name: 'Jsonld governance', description: 'a governance practice', op: 'seq',
        content: 'Wire the two governed steps and keep the license terms of the sources intact.',
        children: [{ hash: rA }, { hash: rB }],
      }),
    });
    writeMeta(home, 'gov', {
      file_hash: hexOf(draftFile(home, 'gov')),
      source: { kind: 'instance', owner: OWNER, name: 'gov', branch: 'main', seq: null },
      base: { seq: 1, root_hash: rGovBase },
    });
    const out = await pop(home, ['push', 'gov']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toMatch(/origin written to 1 node\(s\)/); // 只有根——引用子树不写
    const posted = revisionPosts[0]!.body.document as Record<string, unknown>;
    expect(posted.children).toEqual([{ hash: rA }, { hash: rB }]); // 引用原样（没有重算过的新哈希）
    expect(posted.origin).toEqual([rGovBase]); // origin 只落在根上
    // meta 与 stdout 的根＝假 hub 存下来的根（展开文档 parseDocument 的根），不是本地重算的
    const hubRoot = parseDocument(expandDoc(posted)).rootHash;
    expect(json(out.stdout).root_hash).toBe(hubRoot);
    expect(readMeta(home, 'gov').base).toEqual({ seq: 2, root_hash: hubRoot });
    expect(readMeta(home, 'gov').last_push).toMatchObject({ seq: 2, root_hash: hubRoot });
    // 紧接着再推一次（只改根 content）：基准对得上，不撞 E_HEAD_MOVED
    editDraft(home, 'gov', {
      type: 'practice', name: 'Jsonld governance', description: 'a governance practice', op: 'seq',
      content: 'Rewired again with the same two governed steps and their license terms intact.',
      children: [{ hash: rA }, { hash: rB }],
    });
    const again = await pop(home, ['push', 'gov']);
    expect(again.code, `stdout=${again.stdout} stderr=${again.stderr}`).toBe(0);
    expect(revisionPosts[1]!.body.parent_hash).toBe(hubRoot);
    expect(revisionPosts[1]!.body.document.children).toEqual([{ hash: rA }, { hash: rB }]);
  });
});

describe('push：--amend 与 --force', () => {
  it('--amend：force 请求体（旧头换成新根、说明沿用、其他版本带齐、documents 只带新文档）；stdout action amend', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--amend']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const post = revisionPosts[0]!;
    expect(post.force).toBe(true);
    const withOrigin = { ...DOC3, origin: [r1] }; // amend 的 diff 基准＝被替换那版的父文档 DOC1
    const appliedRoot = parseDocument(withOrigin).rootHash;
    expect(post.body.commits).toEqual([
      { root_hash: appliedRoot, parent_hash: r1, message: 'second revision' }, // 说明沿用被替换那版
      { root_hash: r1, parent_hash: null, message: 'first revision' },
    ]);
    expect(post.body.documents).toEqual([{ root_hash: appliedRoot, document: withOrigin }]);
    expect(post.body.branches).toEqual({ main: appliedRoot });
    expect(json(out.stdout)).toEqual({ practice: 'tester/tea', branch: 'main', action: 'amend', seq: 2, root_hash: appliedRoot, message: 'second revision' });
    expect(readMeta(home, 'tea').base).toEqual({ seq: 2, root_hash: appliedRoot });
  });

  it('--amend 复查支头被动 → E_HEAD_MOVED 中止零写请求；空支上 --amend → 报错「没有可替换的版本」', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    swapHeadOnViewNo = 5; // pull 占 #1；push 初取视图 #2、planRewrite 的默认视图 #3、逐支 #4、sendRewrite 复查 #5
    const out = await pop(home, ['push', 'tea', '--amend']);
    expect(out.code).toBe(1);
    expect(json(out.stdout).error.code).toBe('E_HEAD_MOVED');
    expect(json(out.stdout).error.message).toMatch(/moved while the rewrite was being prepared/);
    expect(json(out.stdout).error.hint).toContain('run the command again');
    expect(revisionPosts).toHaveLength(0);
    expect(requestLog).toEqual([]);

    const fresh = await hubHome();
    seedInstance(`${OWNER}/blank`, []); // 实例在、main 空链
    await pop(fresh, ['new', 'empty', '--from', '-'], { input: JSON.stringify(DOC3) });
    const empty = await pop(fresh, ['push', 'empty', '--to', `${OWNER}/blank`, '--amend']);
    expect(empty.code).toBe(1);
    expect(json(empty.stdout).error.message).toMatch(/has no revisions to amend/);
  });

  it('--force：单条提交 parent null、支表只留目标支、dropped 回传；meta.base 落新头 seq 1', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--force']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const post = revisionPosts[0]!;
    expect(post.force).toBe(true);
    expect(post.body.commits).toEqual([{ root_hash: r3, parent_hash: null, message: 'Brew tea' }]); // force 不写 origin；说明缺省=文档名
    expect(post.body.documents).toEqual([{ root_hash: r3, document: DOC3 }]);
    expect(post.body.branches).toEqual({ main: r3 });
    expect(json(out.stdout)).toEqual({ practice: 'tester/tea', branch: 'main', action: 'force', seq: 1, root_hash: r3, message: 'Brew tea', dropped: 2 });
    expect(readMeta(home, 'tea').base).toEqual({ seq: 1, root_hash: r3 });
  });

  it('用法错：--amend 与 --force 互斥、与 --base 同给都是 64、新建模式上 --amend/--force 也是 64', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });

    const both = await pop(home, ['push', 'tea', '--amend', '--force']);
    expect(both.code).toBe(64);
    expect(json(both.stdout).error.code).toBe('E_USAGE');
    expect(json(both.stdout).error.message).toMatch(/mutually exclusive/);
    expect(requestLog).toEqual([]);

    const amendBase = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea`, '--amend', '--base', 'v1']);
    expect(amendBase.code).toBe(64);
    expect(json(amendBase.stdout).error.message).toMatch(/--base does not combine with --amend/);

    const forceBase = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea`, '--force', '--base', 'v1']);
    expect(forceBase.code).toBe(64);
    expect(json(forceBase.stdout).error.message).toMatch(/--base does not combine with --force/);

    const amendCreate = await pop(home, ['push', 'tea', '--to', `${OWNER}/nowhere`, '--amend']);
    expect(amendCreate.code).toBe(64);
    expect(json(amendCreate.stdout).error.message).toMatch(/needs an existing practice/);
    expect(instancePosts).toHaveLength(0); // 没有建出实例
    expect(requestLog).toEqual([]);
  });
});

describe('push：历史改写统一（3a）——别的支够得着的版本一律留下', () => {
  it('--force 之后别的支还在：支表带齐它们的头，历史以那支的链留在这份实例里；dropped 只算谁也够不着的', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    // dev 支从 main 的整条链分出（照 mock 建支路由的语义）
    const main = instances.get(`${OWNER}/tea`)!.get('main')!;
    instances.get(`${OWNER}/tea`)!.set('dev', main.map((r) => ({ ...r })));
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--force']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const post = revisionPosts[0]!;
    expect(post.force).toBe(true);
    // 目标支新链在先，dev 的历史接后（r1、r2 仍被 dev 够得着 → 留下）
    expect(post.body.commits).toEqual([
      { root_hash: r3, parent_hash: null, message: 'Brew tea' },
      { root_hash: r2, parent_hash: r1, message: 'second revision' },
      { root_hash: r1, parent_hash: null, message: 'first revision' },
    ]);
    expect(post.body.branches).toEqual({ main: r3, dev: r2 });
    const state = instances.get(`${OWNER}/tea`)!;
    expect(state.get('main')!.map((r) => r.root_hash)).toEqual([r3]);
    expect(state.get('dev')!.map((r) => r.root_hash)).toEqual([r2, r1]); // dev 原样
    expect(json(out.stdout)).toMatchObject({ action: 'force', root_hash: r3, dropped: 0 });
    // hub 应答的 head 是 ordered 末位＝dev 的头 r2（见 mock）：stdout 与草稿 base 都不能跟它走；seq 照 hub 的编号
    expect(readMeta(home, 'tea').base.root_hash).toBe(r3);
    expect(readMeta(home, 'tea').base.seq).toBe(json(out.stdout).seq);
  });

  it('空支上 --force 没有意义：走普通首版（不是 force 端点），照常出 commit', async () => {
    resetHub();
    seedInstance(`${OWNER}/blank`, []); // 实例在、main 空链
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea', '--to', `${OWNER}/blank`, '--force']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(revisionPosts).toHaveLength(1);
    expect(revisionPosts[0]!.force).toBe(false); // 普通写入门，不是 ?force=1
    expect(revisionPosts[0]!.body.parent_hash).toBeNull();
    expect(json(out.stdout)).toMatchObject({ practice: `${OWNER}/blank`, action: 'commit', seq: 1, root_hash: r3 });
  });

  it('新实例＋@非 main 的支 → 用法错（不建实例、不建支，指到默认支与建支的路）', async () => {
    resetHub();
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });
    const out = await pop(home, ['push', 'tea', '--to', `${OWNER}/brand-new@dev`]);
    expect(out.code).toBe(64);
    const err = json(out.stdout).error;
    expect(err.code).toBe('E_USAGE');
    expect(err.message).toMatch(/a new practice's first version goes to its default branch/);
    expect(err.message).toContain(`practi push tea --to ${OWNER}/brand-new@dev`);
    expect(instancePosts).toHaveLength(0);
    expect(branchPosts).toHaveLength(0);
    expect(revisionPosts).toHaveLength(0);
  });
});

describe('push：3a 顺手修', () => {
  it('按哈希拉的稿：不带 --to 用法错；带 --to 照常新建且带 origin（diff 基准＝meta.base 的文档）', async () => {
    resetHub();
    seedDoc(DOC1);
    const home = await hubHome();
    const pulled = await pop(home, ['pull', r1]);
    expect(pulled.code).toBe(0);
    const draft = json(pulled.stdout).draft as string;

    const noTo = await pop(home, ['push', draft]);
    expect(noTo.code).toBe(64);
    const err = json(noTo.stdout).error;
    expect(err.code).toBe('E_USAGE');
    expect(err.message).toMatch(/this draft was pulled by hash — say where it goes/);
    expect(err.message).toContain(`practi push ${draft} --to <owner>/<name>`);
    expect(requestLog).toEqual([]); // 用法错零请求

    // 改内容不改名（autoOrigin 按名字匹配——改名不写 origin）
    editDraft(home, draft, DOC3);
    const out = await pop(home, ['push', draft, '--to', `${OWNER}/from-hash`]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const withOrigin = { ...DOC3, origin: [r1] }; // diff 基准＝meta.base（r1）的文档
    expect(revisionPosts[0]!.body.document).toEqual(withOrigin);
    expect(json(out.stdout)).toMatchObject({ practice: `${OWNER}/from-hash`, action: 'create', root_hash: parseDocument(withOrigin).rootHash });
    expect(readMeta(home, draft).source).toEqual({ kind: 'instance', owner: OWNER, name: 'from-hash', branch: 'main', seq: null });
  });

  it('pull 空实践给骨架稿，改完 push 落回那条支（parent null、commit）', async () => {
    resetHub();
    seedInstance(`${OWNER}/empty-practice`, []);
    const home = await hubHome();
    const pl = await pop(home, ['pull', `${OWNER}/empty-practice`]);
    expect(pl.code, `stdout=${pl.stdout} stderr=${pl.stderr}`).toBe(0);
    expect(json(pl.stdout).action).toBe('created');
    expect(json(pl.stdout).base).toBeNull();
    expect(readDraft(home, 'empty-practice')).toEqual({ name: 'empty-practice', description: '', license: 'CC-BY-4.0' });
    expect(readMeta(home, 'empty-practice').source).toEqual({ kind: 'instance', owner: OWNER, name: 'empty-practice', branch: 'main', seq: null });
    expect(pl.stderr).toMatch(/this practice has no versions yet — the next practi push empty-practice lands here/);

    editDraft(home, 'empty-practice', DOC1);
    const out = await pop(home, ['push', 'empty-practice', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(revisionPosts[0]!.body.parent_hash).toBeNull();
    expect(json(out.stdout)).toMatchObject({ practice: `${OWNER}/empty-practice`, action: 'commit', seq: 1 });
    expect(readMeta(home, 'empty-practice').base).toEqual({ seq: 1, root_hash: r1 });
  });

  it('view.writable === false → 本地 E_FORBIDDEN 退出 3 零写请求（viewer 措辞；旁人没有那句）', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }]);
    const home = await hubHome();
    await pop(home, ['new', 'tea', '--from', '-'], { input: JSON.stringify(DOC3) });

    // viewer 协作者：可读（privileged 在列）但不可写
    viewAccess.set(`${OWNER}/tea`, { writable: false, manageable: false, privileged: true });
    const viewer = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea`, '--base', 'v1']);
    expect(viewer.code).toBe(3);
    const err = json(viewer.stdout).error;
    expect(err.code).toBe('E_FORBIDDEN');
    expect(err.message).toMatch(/this practice is not yours to write — tester\/tea belongs to someone else/);
    expect(err.message).toContain('you are a viewer on it');
    expect(err.hint).toMatch(/practi fork tester\/tea/);
    expect(err.hint).toMatch(/practi collaborator invite tester\/tea <account> --role editor/);
    expect(revisionPosts).toHaveLength(0);
    expect(instancePosts).toHaveLength(0);

    // 旁人（对公开行）：没有 viewer 那句
    seedInstance(`${OWNER}/open`, [{ doc: DOC1, message: 'first revision' }]);
    viewAccess.set(`${OWNER}/open`, { writable: false, manageable: false, privileged: false });
    const stranger = await pop(home, ['push', 'tea', '--to', `${OWNER}/open`, '--base', 'v1']);
    expect(stranger.code).toBe(3);
    expect(json(stranger.stdout).error.code).toBe('E_FORBIDDEN');
    expect(json(stranger.stdout).error.message).not.toContain('viewer');
    expect(revisionPosts).toHaveLength(0);
  });

  it('view.manageable === false → --amend／--force 本地 E_FORBIDDEN 退出 3 零写请求（editor 协作者）', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    viewAccess.set(`${OWNER}/tea`, { writable: true, manageable: false, privileged: true }); // editor：能推不能改历史
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);

    const amend = await pop(home, ['push', 'tea', '--amend']);
    expect(amend.code).toBe(3);
    const err = json(amend.stdout).error;
    expect(err.code).toBe('E_FORBIDDEN');
    expect(err.message).toMatch(/rewriting history needs the owner or an organization admin — collaborators cannot/);
    expect(err.hint).toMatch(/practi fork tester\/tea/);
    expect(revisionPosts).toHaveLength(0);

    const force = await pop(home, ['push', 'tea', '--force']);
    expect(force.code).toBe(3);
    expect(json(force.stdout).error.message).toMatch(/rewriting history needs the owner or an organization admin/);
    expect(revisionPosts).toHaveLength(0);
  });

  it('镜像实例上 push 成功 → stderr 一行「退出镜像」提示；非镜像没有', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    forkMirrorOn.add(`${OWNER}/tea`);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toContain('this practice stopped mirroring its upstream — it now has a version of its own');
  });

  it('meta.source 与视图现用名不同 → 「moved on the hub」一行，meta 记新坐标；下一次不再出', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    // 模拟实例改名：旧地址仍可达（两个键同一份状态），视图应答现用名 tea-new
    instances.set(`${OWNER}/tea-new`, instances.get(`${OWNER}/tea`)!);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]); // 此时稿子记的还是 tea
    expect(readMeta(home, 'tea').source).toMatchObject({ name: 'tea' });
    viewRename = { account: OWNER, name: 'tea-new' };
    editDraft(home, 'tea', DOC3);

    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toContain('this practice moved on the hub (tester/tea → tester/tea-new) — the draft now records the new address');
    expect(json(out.stdout).practice).toBe('tester/tea-new');
    expect(readMeta(home, 'tea').source).toMatchObject({ owner: OWNER, name: 'tea-new' });

    const again = await pop(home, ['push', 'tea']); // 文档已是支头 → none；坐标已是新名 → 没有提示
    expect(again.code).toBe(0);
    expect(json(again.stdout).action).toBe('none');
    expect(again.stderr).not.toContain('moved on the hub');
  });

  it('实例在别处改了名（旧地址 404）：hint 给「ls me 找现用名 → push --to 新地址」；照做一条命令接回去', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    // 别处（网页、另一台机器）把实例改了名：旧名字在 hub 上不再解析
    instances.set(`${OWNER}/tea-renamed`, instances.get(`${OWNER}/tea`)!);
    instances.delete(`${OWNER}/tea`);
    docs.set(r3, DOC3);
    editDraft(home, 'tea', DOC3);

    const stale = await pop(home, ['push', 'tea', '--no-origin']);
    expect(stale.code).toBe(1);
    const err = json(stale.stdout).error;
    expect(err.code).toBe('E_INSTANCE_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(err.hint).toBe(
      'it may have been deleted, or it is not readable by this credential (the hub answers 404 for both) — if you are sure it exists, find its current address with practi ls me (or practi ls --shared for practices others shared with you), then push to it: practi push tea --to tester/<new-name>; if it was deleted, push it as a new practice: practi push tea --to tester/tea',
    );
    expect(requestLog).toEqual([]);

    // 稿子记的基准（v2）是新地址那实践的一版 → 不用 --base 就接得上；快进检查照旧
    const reattached = await pop(home, ['push', 'tea', '--to', `${OWNER}/tea-renamed`, '--no-origin']);
    expect(reattached.code, `stdout=${reattached.stdout} stderr=${reattached.stderr}`).toBe(0);
    expect(json(reattached.stdout)).toMatchObject({ practice: `${OWNER}/tea-renamed`, action: 'commit', seq: 3, root_hash: r3 });
    expect(reattached.stderr).toContain('this draft now follows tester/tea-renamed (it was pulled from tester/tea) — the next practi push tea lands there');
    expect(readMeta(home, 'tea').source).toMatchObject({ owner: OWNER, name: 'tea-renamed' });
    expect(instances.get(`${OWNER}/tea-renamed`)!.get('main')!.map((r) => r.root_hash)).toEqual([r3, r2, r1]);

    const again = await pop(home, ['push', 'tea']); // 稿子已改记新地址：直接推得上去
    expect(again.code).toBe(0);
    expect(json(again.stdout).action).toBe('none');
    expect(again.stderr).not.toContain('now follows');
  });

  it('稿子记的基准不是目标实践的一版 → 仍要 --base（用法错 64，零请求）', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }]);
    seedInstance(`${OWNER}/other`, [{ doc: DOC3, message: 'unrelated practice' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC2);
    const usage = await pop(home, ['push', 'tea', '--to', `${OWNER}/other`, '--no-origin']);
    expect(usage.code).toBe(64);
    expect(json(usage.stdout).error.message).toMatch(/declare what you based it on with --base, or pull it first/);
    expect(requestLog).toEqual([]);
  });
});

describe('push：blocked_by（hub 版审核闸门，2026-12-19）', () => {
  it('追加应答带 blocked_by → stderr 说出被挡的版本与 practi history drop；stdout JSON 带 blocked_by', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }, { doc: DOC2, message: 'second revision' }]);
    const home = await hubHome();
    await pop(home, ['pull', `${OWNER}/tea`]);
    editDraft(home, 'tea', DOC3);
    revisionReplyExtra = { blocked_by: { seq: 2, root_hash: r2 } };
    const out = await pop(home, ['push', 'tea', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).toContain(
      'this revision sits behind rejected revision v2 and will not be reviewed — remove that version with practi history drop tester/tea@main 2; if the same step is rejected again, change it and push --amend',
    );
    expect(json(out.stdout)).toEqual({
      practice: 'tester/tea',
      branch: 'main',
      action: 'commit',
      seq: 3,
      root_hash: r3,
      message: 'update',
      blocked_by: { seq: 2, root_hash: r2 },
    });
    revisionReplyExtra = null;
  });

  it('应答不带 blocked_by → 没有提示、stdout 无此键', async () => {
    resetHub();
    seedInstance(`${OWNER}/tea`, [{ doc: DOC1, message: 'first revision' }]);
    const home = await hubHome();
    await pop(home, ['new', 'fresh', '--from', '-'], { input: JSON.stringify(DOC2) });
    const out = await pop(home, ['push', 'fresh', '--to', `${OWNER}/tea`, '--base', 'v1', '--no-origin']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(out.stderr).not.toContain('sits behind rejected revision');
    expect(json(out.stdout)).toEqual({ practice: 'tester/tea', branch: 'main', action: 'commit', seq: 2, root_hash: r2, message: 'update' });
  });
});
