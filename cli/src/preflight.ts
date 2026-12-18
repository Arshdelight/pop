import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFromDoc,
  exportSubtree,
  loadWorkspace,
  validateWorkspace,
  PracticeError,
  type ValidationIssue,
  type Workspace,
} from '@arshdelight/pop-sdk';
import { authedFetch, grantedScopes, HubApiError, normalizeHashRef } from './client.js';
import { CliError, EXIT, hubErrorMessage, UsageError } from './cli/errors.js';
import { subtreeFiles } from './workspace.js';
import { collectChildRefs } from './drafts.js';
import { issuesToDetails } from './quality.js';

/**
 * 预检与引用解析（practi 1.0 第 1b 步，规格 2.4——lint 与 push 共用一份实现，commit/new
 * 的直写门也走它）：
 * 读文件或标准输入 → JSON.parse（E_JSON）→ 递归解析 children 上的 {hash} 子引用（逐个
 * GET /api/v1/pop/<哈希> 取回，取回的文档自己也可能带引用，递归到底；同一哈希一次预检
 * 只取一次；404 → E_DANGLING）→ 对根 createFromDoc → loadWorkspace → validateWorkspace，
 * 只看根子树内的问题、忽略 E_BLOB_MISSING（字节是否在 hub 由 hub 判，push 会先传本地
 * 待传的）。
 * 根哈希与两张派生清单在 expanded（展开后的完整文档）上算；push 上传的是 document（引用
 * 保持引用）——hub 落库时自己展开，两种写法根哈希相同（协议保证）。
 */

/** 引用取回的 404 话术：不泄露存在性（私密与不存在同答 404，AUDIT-022 口径） */
const REF_NOT_FOUND_HINT =
  'not found, or private to someone else (the hub answers 404 for both) — if you are sure it exists, practi login first';

function textOrNull(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** hub 不收附件指针 url（E_ATTACH_URL 整篇拒收）——预检产出前剥掉；url 不进哈希（§3.2 剥离），不影响根哈希 */
export function stripAttachmentUrls<T>(node: T): T {
  const out = { ...(node as Record<string, unknown>) };
  if (Array.isArray(out.attachments)) {
    out.attachments = (out.attachments as Record<string, unknown>[]).map(
      ({ url: _url, ...rest }) => rest,
    );
  }
  if (Array.isArray(out.children)) {
    out.children = (out.children as unknown[]).map(stripAttachmentUrls);
  }
  return out as unknown as T;
}

/** stageDoc 的产物：根哈希、重载后的 workspace、作者写的那份、展开后的完整文档、根子树的校验问题 */
export interface StageCore {
  root: string;
  ws: Workspace;
  /** 作者写的那份（引用保持引用，附件 url 已剥） */
  document: Record<string, unknown>;
  /** 展开后的完整文档（exportSubtree；引用已落进同一个临时工作台） */
  expanded: Record<string, unknown>;
  /** 根子树内的校验问题（E_BLOB_MISSING 不算——字节是否在 hub 由 hub 判） */
  issues: ValidationIssue[];
  dispose(): void;
}

/**
 * 读文档文件（- 读 stdin）、解析引用、落到临时 workspace。失败抛 CliError / SDK 的
 * PracticeError（E_JSON、E_DANGLING、E_SCHEMA 等；临时目录就地删掉）。校验问题不在这里
 * 抛——lint 把它们进 errors 清单、push 把它们变成 E_LOCAL，见 stageRemoteDoc。
 */
export async function stageDoc(file: string, dataDir: string): Promise<StageCore> {
  let text: string;
  try {
    text = file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new CliError('E_LOCAL', `cannot read ${file === '-' ? 'stdin' : file} (${(e as Error).message})`, EXIT.FAILED);
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    throw new CliError('E_JSON', (e as Error).message, EXIT.FAILED);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'practi-direct-'));
  try {
    const ws = loadWorkspace(tmp);

    // 引用解析：同一哈希一次预检只取一次（seen 贯穿整棵递归）
    const seen = new Set<string>();
    for (const raw of collectChildRefs(doc)) {
      const hash = normalizeHashRef(raw);
      if (hash === null || seen.has(hash)) continue; // 形状不合法的留给 createFromDoc 拒（E_HASH_FORMAT）
      seen.add(hash);
      await fetchRefInto(ws, hash, dataDir, seen);
    }

    // createFromDoc 的 PracticeError（E_SCHEMA 等）原样上抛（临时目录由下面的 catch 收拾）
    const root = createFromDoc(ws, doc).root;
    // createFromDoc 只落盘不回填内存索引——重载后再校验；展开文档在重载后的节点集上算
    const loaded = loadWorkspace(tmp);
    const mine = subtreeFiles(loaded, root);
    const issues = validateWorkspace(loaded).filter((i) => mine.has(i.file) && i.code !== 'E_BLOB_MISSING');
    const rootNode = loaded.nodes.get(root);
    if (rootNode === undefined) {
      throw new CliError('E_INTERNAL', `staged root ${root} vanished from the temp workspace`, EXIT.FAILED);
    }
    return {
      root,
      ws: loaded,
      document: stripAttachmentUrls(doc),
      expanded: exportSubtree(rootNode, loaded.nodes),
      issues,
      dispose: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** stageRemoteDoc 的产物（commit --file / new --file 的现行形状） */
export type StageRemote = Omit<StageCore, 'issues'>;

/**
 * 严格版：校验问题就地抛 E_LOCAL（details 带条目）——commit <ref> --file 与 new <name>
 * --file 共用的门，行为与 1a 之前一字不差（第 2 步退役）。lint/push 用 stageDoc 自己处置。
 */
export async function stageRemoteDoc(file: string, dataDir: string): Promise<StageRemote> {
  const staged = await stageDoc(file, dataDir);
  if (staged.issues.length > 0) {
    staged.dispose();
    throw new CliError('E_LOCAL', 'not committed — fix the document and try again', EXIT.FAILED, issuesToDetails(staged.issues));
  }
  return staged;
}

/**
 * 取一个 {hash} 引用指向的文档：GET /api/v1/pop/<哈希>（authedFetch；未登录在请求前就被
 * 拦下、exit 2）。404 → E_DANGLING（私密与不存在同答 404，不泄露存在性）。取回后先把
 * 它自己的引用递归取完，再 createFromDoc 落进同一个临时工作台。
 */
async function fetchRefInto(ws: Workspace, hash: string, dataDir: string, seen: Set<string>): Promise<void> {
  const res = await authedFetch(dataDir, `/api/v1/pop/${encodeURIComponent(hash)}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 404) {
      throw new CliError(
        'E_DANGLING',
        `child reference ${hash} — the hub has no readable document for it`,
        EXIT.FAILED,
        undefined,
        res.status,
        REF_NOT_FOUND_HINT,
      );
    }
    throw new HubApiError(res.status, textOrNull(body.code), hubErrorMessage(res.status, body), grantedScopes(dataDir));
  }
  if (body.document === undefined || body.document === null) {
    throw new CliError('E_HUB_ERROR', `${hash} — response missing document`, EXIT.FAILED);
  }
  const doc = body.document;
  for (const raw of collectChildRefs(doc)) {
    const child = normalizeHashRef(raw);
    if (child === null || seen.has(child)) continue;
    seen.add(child);
    await fetchRefInto(ws, child, dataDir, seen);
  }
  // 取回的文档按它的真实内容落盘（不做验根——根的 plan() 会查 ws.nodes.has(引用哈希)，
  // hub 给的东西名不副实时自然撞 E_DANGLING）
  createFromDoc(ws, doc);
  // createFromDoc 只落盘不回填内存索引（sdk/src/doc.ts persistTree→saveNode）——重载索引，
  // 后续引用的查重与根文档的 plan() 才看得见已取回的节点
  const refreshed = loadWorkspace(ws.root);
  ws.nodes = refreshed.nodes;
  ws.texts = refreshed.texts;
  ws.parseIssues = refreshed.parseIssues;
}

/* ── findings：lint 的报告式清单与 push 的 E_LOCAL details 共用一种条目形状 ── */

/** lint 的 errors/warnings 与 push 的 E_LOCAL details 每项（规格 2.4）；带索引签名——
 *  CliError 的 details 要求 Record<string, unknown> */
export type PreflightFinding = {
  code: string;
  message: string;
  hash?: string;
  name?: string;
  hint?: string;
} & Record<string, unknown>;

/** 校验问题（file 是 nodes/<hex>.md）→ finding：还原节点哈希，名字从 workspace 补 */
export function issueToFinding(ws: Workspace, i: ValidationIssue): PreflightFinding {
  const hex = path.basename(i.file).replace(/\.md$/, '');
  const hash = /^[0-9a-f]{64}$/.test(hex) ? `sha256:${hex}` : undefined;
  const name = hash !== undefined ? ws.nodes.get(hash)?.name : undefined;
  return {
    code: i.code,
    message: i.message,
    ...(hash !== undefined ? { hash } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(i.hint !== undefined ? { hint: i.hint } : {}),
  };
}

/** 预检途中抛出的错误（读不到文件、E_JSON、E_DANGLING、SDK 的 PracticeError……）→ finding。
 *  CliError / PracticeError 带各自的码与 hint；其余按 E_INTERNAL（message 只说事实）。 */
export function errorToFinding(e: unknown): PreflightFinding {
  if (e instanceof CliError) {
    return { code: e.code, message: e.message, ...(e.hint !== undefined ? { hint: e.hint } : {}) };
  }
  if (e instanceof PracticeError) {
    return { code: e.code, message: e.message, ...(e.hint !== undefined ? { hint: e.hint } : {}) };
  }
  return { code: 'E_INTERNAL', message: e instanceof Error ? e.message : String(e) };
}

/** 这两类错误不走报告式，原样上抛统一错误出口（规格 2.4）：用法错（64）、未登录与缺范围（2／3） */
export function isAuthOrUsageError(e: unknown): boolean {
  if (e instanceof UsageError) return true;
  return e instanceof CliError && (e.exitCode === EXIT.NOT_LOGGED_IN || e.exitCode === EXIT.FORBIDDEN);
}
