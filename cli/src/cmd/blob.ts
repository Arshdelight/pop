import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildPlannedNode, plan, storeBlob, type Planned, type Workspace } from '@arshdelight/pop-sdk';
import { fetchUrl } from '../net.js';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { normalizeHashRef } from '../client.js';
import {
  collectChildRefs,
  draftExists,
  draftFile,
  loadDraftMeta,
  newDraftMeta,
  saveDraftDocument,
  saveDraftMeta,
  validateDraftName,
} from '../drafts.js';

export interface BlobOpts {
  positional: string[];
  /** --name <n>：附件名（缺省＝文件基名） */
  name?: string;
  /** --at <节点名>：把条目挂到工作稿里唯一的内联节点上 */
  at?: string;
  dataDir?: string;
}

/** 算好的附件条目（待粘贴进文档的 attachments） */
export interface BlobEntry {
  name: string;
  hash: string;
  mime: string;
  size: number;
}

const BLOB_USAGE = 'blob add [<draft>] <file-or-url> [--name <n>] [--at <node-name>]';

const MAX_URL_BYTES = 25 * 1024 * 1024;

/** hub 只收这四种图、单件 10MB（blobs 正门）——暂存不拦，push 时 hub 会拒 */
const HUB_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const HUB_BLOB_MAX = 10 * 1024 * 1024;

/**
 * practi blob add [<稿名>] <文件或URL> [--name <n>] [--at <节点名>]（practi 1.0，规格 2.5）：
 * 字节存进本地附件库（<配置家>/blobs/，内容寻址，所有工作稿共用）——不联网上传（URL 抓取
 * 除外）。两个位置参数且第一个是工作稿名＝挂接模式：条目记进 meta 的 pending_blobs（按哈希
 * 去重）；给了 --at 再把条目追加到那个节点的 attachments 并原子写回工作稿（不记 file_hash）。
 * mime 不是 png/jpeg/webp/gif、或超过 10MB → stderr 一行提醒，不拦。
 * stdout 只有一个 JSON 值：条目 + storage: local（挂接时多 draft 与 node）。
 */
export async function runBlobAdd(opts: BlobOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (opts.positional.length === 0) {
    throw new UsageError('blob add needs a file or URL', BLOB_USAGE);
  }
  const target = opts.positional[opts.positional.length - 1]!;
  // 两个位置参数＝挂接模式：第一个必须是现存工作稿名（规格 2.5）；否则只暂存
  if (opts.positional.length === 2) {
    const raw = opts.positional[0]!;
    const checked = validateDraftName(raw);
    if (!checked.ok) {
      throw new UsageError(`the first argument is not a draft name — attach mode is \`practi blob add <draft> <file-or-url>\` (got "${raw}")`, BLOB_USAGE);
    }
    if (!draftExists(dataDir, checked.name)) {
      throw new CliError('E_DRAFT_NOT_FOUND', `no draft named "${raw}"`, EXIT.FAILED, undefined, undefined, 'list drafts with practi ls');
    }
    const { entry, bytes } = await readTarget(target, opts.name);
    warnIfUnfittable(entry);
    store(entry, bytes, dataDir);
    return attach(dataDir, checked.name, target, entry, opts.at);
  }
  const { entry, bytes } = await readTarget(target, opts.name);
  warnIfUnfittable(entry);
  store(entry, bytes, dataDir);
  hint(`paste this object into an action's "attachments", or attach it with: practi blob add <draft> ${target} --at <node>`);
  printJson({ ...entry, storage: 'local' });
  return 0;
}

/** 读文件或抓 URL，算条目（cmd/blob.ts 的既有算法；不联网上传——URL 抓取除外） */
async function readTarget(target: string, nameOpt: string | undefined): Promise<{ entry: BlobEntry; bytes: Buffer }> {
  return /^https?:\/\//i.test(target) ? entryFromUrl(target, nameOpt) : entryFromFile(target, nameOpt);
}

function entryFromFile(target: string, name: string | undefined): { entry: BlobEntry; bytes: Buffer } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(target);
  } catch (e) {
    throw new CliError('E_LOCAL', `cannot read ${target} (${(e as Error).message})`, EXIT.FAILED);
  }
  const base = path.basename(target);
  return { entry: { name: name ?? base, hash: sha256(bytes), mime: mimeFromName(base), size: bytes.length }, bytes };
}

async function entryFromUrl(url: string, name: string | undefined): Promise<{ entry: BlobEntry; bytes: Buffer }> {
  // 走 net.ts 而不是全局 fetch：有系统代理的机器上 fetch 会直接 "fetch failed"（实测故障）
  let res;
  try {
    res = await fetchUrl(url, { maxBytes: MAX_URL_BYTES });
  } catch (e) {
    throw new CliError('E_LOCAL', `cannot fetch ${url} (${(e as Error).message})`, EXIT.FAILED);
  }
  if (!res.ok) throw new CliError('E_LOCAL', `cannot fetch ${url} (HTTP ${res.status})`, EXIT.FAILED);
  const contentType = res.contentType;
  const bytes = res.bytes;
  let base = '';
  try {
    base = path.posix.basename(new URL(url).pathname);
  } catch {
    base = '';
  }
  const mimeExt = mimeFromName(base);
  return {
    entry: {
      name: name ?? (base && base !== '/' ? safeDecode(base) : 'attachment'),
      hash: sha256(bytes),
      mime: contentType && contentType !== 'application/octet-stream' ? contentType : mimeExt,
      size: bytes.length,
    },
    bytes,
  };
}

/** hub 的形状提醒（不拦）：mime 不在四种图里、或超过 10MB，各占半句 */
function warnIfUnfittable(entry: BlobEntry): void {
  const badMime = !HUB_IMAGE_MIMES.has(entry.mime);
  const tooBig = entry.size > HUB_BLOB_MAX;
  if (!badMime && !tooBig) return;
  const parts: string[] = [];
  if (badMime) parts.push(`mime "${entry.mime}" is not one of png/jpeg/webp/gif`);
  if (tooBig) parts.push(`${entry.size} bytes is over the 10MB cap`);
  hint(`note: the hub only accepts png/jpeg/webp/gif blobs up to 10MB per file — ${parts.join(' and ')}; it may be refused at push`);
}

/** 存进本地附件库（<配置家>/blobs/，storeBlob 自己拼内容寻址布局；幂等）；不联网上传 */
function store(entry: BlobEntry, bytes: Buffer, dataDir: string): void {
  const stored = storeBlob(dataDir, bytes);
  if (stored !== entry.hash) throw new Error('internal error: stored blob hash mismatch');
}

/** 挂接模式：条目记进 meta 的 pending_blobs（按哈希去重）；给了 --at 再挂到节点上 */
async function attach(dataDir: string, name: string, target: string, entry: BlobEntry, at: string | undefined): Promise<number> {
  const meta = loadDraftMeta(dataDir, name) ?? newDraftMeta(name);
  if (!meta.pending_blobs.some((p) => p.hash === entry.hash)) {
    meta.pending_blobs = [...meta.pending_blobs, { name: entry.name, hash: entry.hash, mime: entry.mime, size: entry.size }];
  }
  // 哈希在文档含 @标签时算不出最终值——那种情况只给 name（规格 2.5 / 第 9 节）
  let node: { name: string; hash?: string } | undefined;
  if (at !== undefined) {
    const file = draftFile(dataDir, name);
    let doc: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('E_JSON', `${file} is not a JSON object — a pop document is needed to attach to`, EXIT.FAILED);
      }
      doc = parsed as Record<string, unknown>;
    } catch (e) {
      if (e instanceof CliError) throw e;
      // 文件之前不是合法 JSON → E_JSON、不写（规格 2.5）
      throw new CliError('E_JSON', `${file}: ${(e as Error).message}`, EXIT.FAILED);
    }
    const planned = planOffline(doc);
    const matches = collectMatches(planned, doc, at);
    if (matches.length === 0) {
      throw new CliError('E_NODE_NOT_FOUND', `no node named "${at}" in draft "${name}"`, EXIT.FAILED, undefined, undefined, 'the draft is a plain JSON file — read it to see the node names');
    }
    if (matches.length > 1) {
      throw new CliError(
        'E_DUP_NAME',
        `--at "${at}" matches ${matches.length} nodes — node names must be unique within a draft`,
        EXIT.FAILED,
        matches.map((m) => ({
          code: 'E_DUP_NAME',
          message: m.parent === null ? 'this node matches the name (it is the document root)' : `this node matches the name (under "${m.parent}")`,
          hash: buildPlannedNode(m.planned).hash,
          parent: m.parent,
        })),
        undefined,
        'rename one of them in the draft, or pick a name that matches exactly one node',
      );
    }
    const match = matches[0]!;
    if (match.planned.isPractice) {
      // 挂上去会让文档非法（attachments 只许出现在叶子动作上，sdk/src/doc.ts）——就地拒
      throw new CliError('E_SCHEMA', `node "${at}" is a practice node — attachments belong on action nodes`, EXIT.FAILED, undefined, undefined, 'pick an action node (a step without children)');
    }
    const atts = match.node.attachments;
    if (Array.isArray(atts) && atts.some((a) => a !== null && typeof a === 'object' && (a as { name?: unknown }).name === entry.name)) {
      throw new CliError(
        'E_BLOB_DUP_NAME',
        `attachment "${entry.name}" already exists on node "${at}"`,
        EXIT.FAILED,
        undefined,
        undefined,
        'attachment names must be unique within a node — pick another with --name',
      );
    }
    const item = { name: entry.name, hash: entry.hash, mime: entry.mime, size: entry.size };
    match.node.attachments = Array.isArray(atts) ? [...atts, item] : [item];
    // 原子写回（不记 file_hash——挂了附件的工作稿相对基准确实变了，规格第 1 节）
    saveDraftDocument(dataDir, name, doc);
    // node 的哈希按改写后的文档重算（走 SDK 的 plan/build，与协议同源）。
    // 文档含 @标签（inputs[].from 以 "@" 开头）时 plan() 不解析标签（resolveLabels 在
    // parseDocument 内部）——算出的哈希不是最终值，省略 node.hash 这个键（node.name 照给）
    if (docHasFromLabel(doc)) {
      node = { name: at };
    } else {
      const replanned = planOffline(doc);
      const rematches = collectMatches(replanned, doc, at);
      if (rematches.length === 1) node = { name: at, hash: buildPlannedNode(rematches[0]!.planned).hash };
    }
  }
  saveDraftMeta(dataDir, meta);
  if (node !== undefined) {
    hint(`referenced in content as ![caption](${entry.name})`);
  } else {
    hint(`paste this object into an action's "attachments", or attach it with: practi blob add ${name} ${target} --at <node>`);
  }
  printJson({
    ...entry,
    storage: 'local',
    draft: name,
    ...(node !== undefined ? { node } : {}),
  });
  return 0;
}

/** 文档里有没有 @标签（inputs[].from 以 "@" 开头——hub 落库前由 hub 自己解析成节点哈希） */
function docHasFromLabel(doc: Record<string, unknown>): boolean {
  const walk = (node: Record<string, unknown>): boolean => {
    const inputs = node.inputs;
    if (Array.isArray(inputs)) {
      for (const item of inputs) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const from = (item as { from?: unknown }).from;
          if (typeof from === 'string' && from.startsWith('@')) return true;
        }
      }
    }
    const children = node.children;
    if (Array.isArray(children)) {
      return children.some(
        (c) => c !== null && typeof c === 'object' && !Array.isArray(c) && walk(c as Record<string, unknown>),
      );
    }
    return false;
  };
  return walk(doc);
}

/**
 * 离线解析作者文档（挂接找点与节点哈希用）：plan() 要求 {hash} 引用已存在 ws.nodes——本地
 * 没有那些字节，塞占位节点满足存在性检查（占位不进树的哈希：pin 只带哈希串）。注意这条路
 * 不跑 SDK 的 from-label 解析（resolveLabels 在 parseDocument 内部）——带 "@name" 标签的
 * 文档算出的节点哈希不是最终值（标签未解析）；含标签的文档由调用方省略 node.hash，不影响写入。
 */
function planOffline(doc: Record<string, unknown>): Planned {
  const ws: Workspace = { root: '', config: { name: '', schema: 1 }, nodes: new Map(), parseIssues: [], texts: new Map() };
  for (const raw of collectChildRefs(doc)) {
    const h = normalizeHashRef(raw);
    if (h !== null && !ws.nodes.has(h)) {
      ws.nodes.set(h, { type: 'action', name: 'referenced content', content: '' });
    }
  }
  return plan({ ws }, doc, '$');
}

/** 按名字找内联节点（plan 树与文档 JSON 并行走，children 一一对应）；parent＝最近的外层节点名 */
interface NodeMatch {
  planned: Planned;
  node: Record<string, unknown>;
  parent: string | null;
}

function collectMatches(planned: Planned, doc: Record<string, unknown>, target: string): NodeMatch[] {
  const matches: NodeMatch[] = [];
  const walk = (p: Planned, json: Record<string, unknown>, parent: string | null): void => {
    if (p.name === target) matches.push({ planned: p, node: json, parent });
    const children = json.children;
    if (p.isPractice && Array.isArray(children)) {
      p.children.forEach((entry, i) => {
        const childJson = children[i];
        if (entry.kind === 'inline' && childJson !== null && typeof childJson === 'object' && !Array.isArray(childJson)) {
          walk(entry.node, childJson as Record<string, unknown>, p.name);
        }
      });
    }
  };
  walk(planned, doc, null);
  return matches;
}

/** decodeURIComponent 的 URIError 兜底：a%zz 这类坏转义用原名 */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function sha256(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon',
  bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf',
  md: 'text/markdown', txt: 'text/plain', json: 'application/json',
  csv: 'text/csv', zip: 'application/zip', gz: 'application/gzip',
  yaml: 'text/yaml', yml: 'text/yaml', wasm: 'application/wasm',
};

function mimeFromName(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}
