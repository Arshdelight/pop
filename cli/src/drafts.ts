import fs from 'node:fs';
import path from 'node:path';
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

/** 来源：null（new 出来的）｜实例地址｜裸哈希（按哈希拉的） */
export interface DraftSourceInstance {
  kind: 'instance';
  owner: string;
  name: string;
  branch: string;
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
    source: null,
    base: null,
    last_push: null,
    pending_blobs: [],
  };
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
  const source = isSource(r.source) ? r.source : null;
  const base = isBase(r.base) ? r.base : null;
  const lastPush = isLastPush(r.last_push) ? r.last_push : null;
  const pendingBlobs = Array.isArray(r.pending_blobs) ? r.pending_blobs.filter(isPendingBlob) : [];
  return {
    version: 1,
    name: typeof r.name === 'string' ? r.name : name,
    created_at: typeof r.created_at === 'string' ? r.created_at : '',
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

/** 一份工作稿的当前状态：valid（是不是合法 POP 文档）、root_hash、changed（改没改） */
export interface DraftStatus {
  valid: boolean;
  root_hash: string | null;
  changed: boolean;
}

/**
 * 改没改（规格第 1 节）：base 非空时＝当前根哈希 ≠ base.root_hash；base 为空恒为 true。
 * 文件不是合法 JSON 或不是合法文档时按「改过」处理，root_hash 记 null、valid: false。
 */
export function readDraftStatus(dataDir: string, name: string): DraftStatus {
  const base = loadDraftMeta(dataDir, name)?.base ?? null;
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(draftFile(dataDir, name), 'utf8'));
  } catch {
    return { valid: false, root_hash: null, changed: true };
  }
  try {
    const root = parseDocument(doc).rootHash;
    return { valid: true, root_hash: root, changed: base === null ? true : root !== base.root_hash };
  } catch {
    return { valid: false, root_hash: null, changed: true };
  }
}
