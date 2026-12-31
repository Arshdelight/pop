import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseDocument } from '@arshdelight/pop-sdk';
import { INSTANCE_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';
import { atomicWrite } from './credentials.js';

/**
 * 工作稿（draft）存储（practi 1.0，2026-12-19 定案）：本地只有「一份明文 POP 文档＋一行
 * 来历」，放在配置家 drafts/ 下——<稿名>.json 与 <稿名>.meta.json。工作稿是编辑的对象，
 * 不是仓库：没有提交链、没有节点池、没有分支。
 * 稿名沿用实例名规则（validateNameInput，1-40 码点），所以它日后可以直接当实例名、当文件名。
 * 写入一律原子（tmp + rename）并尽力收紧权限——照 credentials.ts 的现成手法（POSIX chmod
 * 600，Windows 依赖用户级目录权限）：工作稿可能装着 hub 上的私密内容，与凭据同一档对待。
 */

/* ── meta 的形状（规格第 1 节） ── */

/** 来源：null（new 出来的）｜实例地址（匿名三段的 seq 是那个序号，其余 null）｜裸哈希 */
export interface DraftSourceInstance {
  kind: 'instance';
  owner: string;
  name: string;
  branch: string;
  seq: number | null;
}

export interface DraftSourceHash {
  kind: 'hash';
  hash: string;
}

export type DraftSource = DraftSourceInstance | DraftSourceHash;

/** 基准（拉来那一版）；按裸哈希拉的 seq 为 null */
export interface DraftBase {
  seq: number | null;
  root_hash: string;
}

export interface DraftLastPush {
  at: string;
  owner: string;
  name: string;
  branch: string;
  seq: number;
  root_hash: string;
}

/** 已存进本地附件库、等 push 时随文档一起上传的附件（1b 起 blob add 写入） */
export interface PendingBlob {
  name: string;
  hash: string;
  mime: string;
  size: number;
}

export interface DraftMeta {
  version: 1;
  name: string;
  created_at: string;
  /** practi 最近一次写入工作稿文件时记的指纹（文件字节的 sha256，hex 不带前缀）；只有同步点写它 */
  file_hash: string | null;
  source: DraftSource | null;
  base: DraftBase | null;
  last_push: DraftLastPush | null;
  pending_blobs: PendingBlob[];
}

/* ── 目录与路径 ── */

export function draftsDir(dataDir: string): string {
  return path.join(dataDir, 'drafts');
}

/** 工作稿本体：明文 POP 文档 */
export function draftFile(dataDir: string, name: string): string {
  return path.join(draftsDir(dataDir), `${name}.json`);
}

/** 来历文件 */
export function draftMetaFile(dataDir: string, name: string): string {
  return path.join(draftsDir(dataDir), `${name}.meta.json`);
}

/* ── 稿名校验（实例名规则，归一值入库） ── */

export function validateDraftName(raw: string): { ok: true; name: string } | { ok: false } {
  const checked = validateNameInput(raw, { maxLength: INSTANCE_NAME_MAX });
  return checked.ok ? { ok: true, name: checked.value } : { ok: false };
}

/** 稿名不合法时的报错正文（与 hub 实例名同一套规则，说清规则本身） */
export function draftNameMessage(raw: string): string {
  return (
    `name: 1-${INSTANCE_NAME_MAX} characters — a Unicode letter or digit first, letters, digits, ` +
    `combining marks, hyphens or underscores inside, no hyphen or underscore at the end, ` +
    `no spaces or / ~ @ . % — got "${raw}"`
  );
}

/* ── 读写（原子写，权限照凭据收紧） ── */

/** 文档与 meta 都用两空格缩进＋末尾换行（工作稿是给人与 agent 直接改的明文文件） */
function draftJson(doc: unknown): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function newDraftMeta(name: string): DraftMeta {
  return {
    version: 1,
    name,
    created_at: new Date().toISOString(),
    file_hash: null,
    source: null,
    base: null,
    last_push: null,
    pending_blobs: [],
  };
}

/**
 * 工作稿文件字节的指纹（sha256，hex 不带前缀）；读不到 → null。
 * 写入工作稿的同步点（new/pull，将来的 push 写回）在写完文件后记进 meta 的 file_hash，
 * changed 由此判——不依赖 SDK，引用、坏 JSON 都适用。
 */
export function fileFingerprint(file: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

export function draftExists(dataDir: string, name: string): boolean {
  return fs.existsSync(draftFile(dataDir, name));
}

export function saveDraftDocument(dataDir: string, name: string, doc: unknown): void {
  atomicWrite(draftFile(dataDir, name), draftJson(doc));
}

export function saveDraftMeta(dataDir: string, meta: DraftMeta): void {
  atomicWrite(draftMetaFile(dataDir, meta.name), draftJson(meta));
}

/** 读 meta：文件不在或形状不对 → null（来历缺了不算错——文档照用，来历按空档默认） */
export function loadDraftMeta(dataDir: string, name: string): DraftMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(draftMetaFile(dataDir, name), 'utf8'));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const source = isSource(r.source) ? normalizeSource(r.source) : null;
  const base = isBase(r.base) ? r.base : null;
  const lastPush = isLastPush(r.last_push) ? r.last_push : null;
  const pendingBlobs = Array.isArray(r.pending_blobs) ? r.pending_blobs.filter(isPendingBlob) : [];
  return {
    version: 1,
    name: typeof r.name === 'string' ? r.name : name,
    created_at: typeof r.created_at === 'string' ? r.created_at : '',
    file_hash: typeof r.file_hash === 'string' && r.file_hash !== '' ? r.file_hash : null,
    source,
    base,
    last_push: lastPush,
    pending_blobs: pendingBlobs,
  };
}

function isSource(v: unknown): v is DraftSource {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  if (r.kind === 'hash' && typeof r.hash === 'string') return true;
  return (
    r.kind === 'instance' &&
    typeof r.owner === 'string' &&
    typeof r.name === 'string' &&
    typeof r.branch === 'string'
  );
}

/** 实例来源补上 seq（1a 的 meta 没有这个键——匿名序号之外的都按 null） */
function normalizeSource(s: DraftSource): DraftSource {
  if (s.kind !== 'instance') return s;
  return { kind: 'instance', owner: s.owner, name: s.name, branch: s.branch, seq: typeof s.seq === 'number' ? s.seq : null };
}

function isBase(v: unknown): v is DraftBase {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.root_hash === 'string' && (r.seq === null || typeof r.seq === 'number');
}

function isLastPush(v: unknown): v is DraftLastPush {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.at === 'string' &&
    typeof r.owner === 'string' &&
    typeof r.name === 'string' &&
    typeof r.branch === 'string' &&
    typeof r.seq === 'number' &&
    typeof r.root_hash === 'string'
  );
}

function isPendingBlob(v: unknown): v is PendingBlob {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.name === 'string' && typeof r.hash === 'string' && typeof r.mime === 'string' && typeof r.size === 'number';
}

/* ── 清点与状态 ── */

/** drafts/ 下的工作稿名（<稿名>.json，<稿名>.meta.json 不算），按稿名排序 */
export function listDrafts(dataDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(draftsDir(dataDir), { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json') || e.name.endsWith('.meta.json')) continue;
    names.push(e.name.slice(0, -'.json'.length));
  }
  return names.sort((a, b) => a.localeCompare(b));
}

/**
 * 实例搬家后把本机的工作稿改记新地址（`practi set --name`／`--alias` 成功后调）。改署名后的旧
 * 地址 hub 不再解析，不改这些稿子的下一次 push 会 404；改名后的旧地址 hub 仍解析到同一个实例
 * （2026-12-31 实例旧名表），改是为了让稿子直接记现地址、不必等 push 后自愈。来历（source）与
 * 上次推送（last_push）里记着旧地址的都改；返回改过的稿名（调用方逐个提示）。
 */
export function repointDrafts(
  dataDir: string,
  from: { owner: string; name: string },
  to: { owner: string; name: string },
): string[] {
  const same = (owner: string, name: string): boolean => owner.toLowerCase() === from.owner.toLowerCase() && name === from.name;
  const moved: string[] = [];
  for (const draft of listDrafts(dataDir)) {
    const meta = loadDraftMeta(dataDir, draft);
    if (meta === null) continue;
    let changed = false;
    if (meta.source !== null && meta.source.kind === 'instance' && same(meta.source.owner, meta.source.name)) {
      meta.source = { ...meta.source, owner: to.owner, name: to.name };
      changed = true;
    }
    if (meta.last_push !== null && same(meta.last_push.owner, meta.last_push.name)) {
      meta.last_push = { ...meta.last_push, owner: to.owner, name: to.name };
      changed = true;
    }
    if (changed) {
      saveDraftMeta(dataDir, meta);
      moved.push(draft);
    }
  }
  return moved;
}

/**
 * 一份工作稿的当前状态：
 * - valid 三态：true＝合法 POP 且不含 {hash} 子引用（给得出根哈希）；false＝JSON 或文档
 *   不合法（根哈希 null）；null＝文档含 { "hash": … } 子引用——离线算不出根哈希（根哈希
 *   null），practi lint 会解析引用后校验。
 * - changed 按文件指纹判（规格第 1 节）：当前文件字节的 sha256 ≠ meta.file_hash；没有
 *   file_hash 的旧工作稿按 true。刚 new / 刚 pull 的工作稿是 false。
 */
export interface DraftStatus {
  valid: boolean | null;
  root_hash: string | null;
  changed: boolean;
}

/** children 数组里的 {hash} 子引用（ChildRef 只许带 hash 一个键，sdk/src/doc.ts）；文档其余位置不算 */
export function isHashRef(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v as Record<string, unknown>);
  return keys.length === 1 && keys[0] === 'hash';
}

/** 递归收集文档里 children 上的 {hash} 引用（原样字符串；预检的取回与去重用它） */
export function collectChildRefs(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectChildRefs(v, into);
    return into;
  }
  if (value === null || typeof value !== 'object') return into;
  const obj = value as Record<string, unknown>;
  const children = obj.children;
  if (Array.isArray(children)) {
    for (const c of children) {
      if (isHashRef(c)) {
        const h = (c as { hash: unknown }).hash;
        if (typeof h === 'string' && h !== '') into.push(h);
        continue;
      }
      collectChildRefs(c, into);
    }
  }
  return into;
}

export function readDraftStatus(dataDir: string, name: string): DraftStatus {
  const file = draftFile(dataDir, name);
  const fingerprint = fileFingerprint(file);
  const fileHash = loadDraftMeta(dataDir, name)?.file_hash ?? null;
  const changed = fingerprint === null || fileHash === null ? true : fingerprint !== fileHash;
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { valid: false, root_hash: null, changed };
  }
  // parseDocument 对含 {hash} 引用的文档直接抛 E_DANGLING——含引用时离线判定不出，单独走三态的 null
  if (collectChildRefs(doc).length > 0) {
    return { valid: null, root_hash: null, changed };
  }
  try {
    const root = parseDocument(doc).rootHash;
    return { valid: true, root_hash: root, changed };
  } catch {
    return { valid: false, root_hash: null, changed };
  }
}
