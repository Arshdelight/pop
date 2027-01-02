import { readBlob } from '@arshdelight/pop-sdk';
import { authedFetch } from '../client.js';
import { fetchUrl } from '../net.js';
import { CliError, EXIT, hubErrorMessage, hubFailure } from '../cli/errors.js';
import { hint } from '../cli/output.js';
import type { PendingBlob } from '../drafts.js';

/**
 * 上传会话三步（2027-01-02 起附件与头像走同一条通用流水线）：hub 不再收单口 PUT 字节，
 * 按会话走三步——
 *  1. 发起（带凭据，body 是 { hash, size, mime? }），hub 回短时直传链接（`upload.url` /
 *     `upload.method` / `upload.headers`，预签名绑定了 Content-Type，请求头要原样带上）；
 *  2. 直传：对 `upload.url` 发 `upload.method` 的请求，请求体是字节。**绝不带
 *     Authorization**——url 在 OSS 域上，把 hub 的 Bearer 发过去等于泄露凭据；这一步走
 *     net.ts#fetchUrl（系统代理通道），不走 authedFetch。链接被拒（签名不符 403 等）或
 *     网络失败 → E_UPLOAD_FAILED（附件经 directFailure 覆写回附件专用的 E_BLOB_UPLOAD）；
 *  3. 完成 `POST <发起地址>/<upload_id>/complete`（带凭据，无 body）：hub 重算哈希验真后
 *     才登记，完成应答原样交调用方读（附件读 stored/hash/bytes/format，头像读
 *     avatarUrl／avatar_url）。
 * 附件专用的错误出口（E_BLOB_UPLOAD／E_BLOB_UPLOAD_MISSING／E_BLOB_CORRUPT 与
 * incompleteHint、DIRECT_HINT）原样保留——push 的对外口径一个不变。
 */

export interface BlobUploadResult {
  stored: boolean;
  hash: string;
  /** hub 登记的字节数；应答没带 → null */
  bytes: number | null;
  /** hub 判出的格式（png/jpeg/webp/gif/text…）；应答没带 → null */
  format: string | null;
}

export interface BlobUploadInput {
  /** 配置家（本地附件库的 root，readBlob 自己拼 blobs/<2hex>/<hex> 布局） */
  dataDir: string;
  /** 工作稿名——报错 hint 里的重挂命令用 */
  draft: string;
  /** meta.pending_blobs 里的一条 */
  blob: PendingBlob;
}

/** E_BLOB_TYPE 的两条出路（原样沿用：既不是图也不是文本，或形状超标） */
const E_BLOB_TYPE_HINT =
  'the hub accepts png/jpeg/webp/gif images up to 10MB and UTF-8 text files up to 50000 characters (no NUL bytes) — a file that fits neither goes into the step\'s fenced code block (remove it from `attachments`); an oversized one has to be shrunk or trimmed; then push again';

/** 会话没走完（E_BLOB_UPLOAD／E_BLOB_UPLOAD_MISSING／E_BLOB_CORRUPT）的出路：重跑，反复失败就重挂 */
function incompleteHint(draft: string): string {
  return `the upload did not complete — run push again; if it keeps failing, re-add the attachment with practi blob add ${draft} <file> --at <node>, then push again`;
}

/** 直传那一步失败的出路（规格口径） */
const DIRECT_HINT = 'upload link rejected or network failed; run push again';

function text(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** hub 两步（发起／完成）非 2xx 的统一出口：code 取 body.code（没有就 E_HUB_ERROR）；
 *  退出码 401→NOT_LOGGED_IN、403→FORBIDDEN、其余 FAILED。E_BLOB_TYPE 的 hint 原样；
 *  三个“没传完”的码带 incompleteHint；都没有时 hub 应答体里的 hint 兜底原样带出。 */
function hubStepFailure(status: number, body: Record<string, unknown>, blobName: string, draft: string): CliError {
  const code = text(body.code) ?? 'E_HUB_ERROR';
  const hint =
    code === 'E_BLOB_TYPE'
      ? E_BLOB_TYPE_HINT
      : code === 'E_BLOB_UPLOAD' || code === 'E_BLOB_UPLOAD_MISSING' || code === 'E_BLOB_CORRUPT'
        ? incompleteHint(draft)
        : (text(body.hint) ?? undefined);
  return new CliError(
    code,
    `attachment "${blobName}" — ${hubErrorMessage(status, body)}`,
    status === 401 ? EXIT.NOT_LOGGED_IN : status === 403 ? EXIT.FORBIDDEN : EXIT.FAILED,
    undefined,
    status,
    hint,
  );
}

/** 发起应答里的直传链接：upload_id、url 都是字符串才认；headers 投影成 string→string
 *  （预签名绑定的 Content-Type 就在这里，直传时原样带上）。缺一样按 hub 应答残缺报 E_HUB_ERROR。 */
function uploadLinkOf(body: Record<string, unknown>): { uploadId: string; url: string; method: string; headers: Record<string, string> } | null {
  const uploadId = text(body.upload_id);
  const upload = typeof body.upload === 'object' && body.upload !== null ? (body.upload as Record<string, unknown>) : null;
  const url = upload !== null ? text(upload.url) : null;
  if (uploadId === null || url === null) return null;
  const rawHeaders = upload !== null && typeof upload.headers === 'object' && upload.headers !== null ? (upload.headers as Record<string, unknown>) : {};
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const value = text(v);
    if (value !== null) headers[k] = value;
  }
  return { uploadId, url, method: text(upload?.method) ?? 'PUT', headers };
}

/* ── 通用上传会话（2027-01-02 头像也走这条；附件经下面的 uploadBlobViaSession 套一层） ── */

/** 完成步的应答原样交调用方读：附件按非 2xx 走 hubStepFailure、按应答读
 *  stored/hash/bytes/format；头像非 2xx 走 hubFailure、按应答读 avatarUrl／avatar_url。 */
export interface UploadSessionComplete {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface UploadViaSessionInput {
  /** 配置家（凭据与基址都按它解析） */
  dataDir: string;
  /** 发起地址（带凭据的 POST 打这里；完成打 <initiatePath>/<upload_id>/complete） */
  initiatePath: string;
  /** 直传的字节（整包有界：附件 ≤10MB、头像 ≤5MB） */
  bytes: Uint8Array;
  /** 内容哈希（blobHash 的形：sha256:<64 位小写 hex>），进发起 body */
  hash: string;
  /** 发起 body 的 mime（可选；JSON.stringify 会把 undefined 的键丢掉） */
  mime?: string;
  /** 报错里称呼这次上传的名词（如 `attachment "a.png"`、`avatar`） */
  what: string;
  /** 直传失败的 code 与 hint 覆写：缺省 E_UPLOAD_FAILED + run the command again；
   *  附件路径传 E_BLOB_UPLOAD + DIRECT_HINT，把对外错误码与 hint 原样保住 */
  directFailure?: { code: string; hint: string };
  /** 发起（第 1 步）非 2xx 的抛错出口：调用方按自己命令的口径拼 CliError；缺省照
   *  hubFailure（头像错误体只有文案没有 code → E_HUB_ERROR 兜底） */
  initiateFailure?: (status: number, body: Record<string, unknown>) => CliError | Promise<CliError>;
}

/** 走完一个上传会话（发起 → 直传 → 完成），返回完成应答。发起非 2xx、直传失败或 hub 没给
 *  链接都 throw CliError；完成步的应答（含非 2xx）原样返回，怎么报错归调用方。 */
export async function uploadViaSession(input: UploadViaSessionInput): Promise<UploadSessionComplete> {
  const { dataDir, initiatePath, bytes, hash, what } = input;
  const directCode = input.directFailure?.code ?? 'E_UPLOAD_FAILED';
  const directHint = input.directFailure?.hint ?? 'run the command again';

  /* 第 1 步：发起上传会话（带凭据） */
  const init = await authedFetch(dataDir, initiatePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hash, size: bytes.length, mime: input.mime }),
  });
  const initBody = (await init.json().catch(() => ({}))) as Record<string, unknown>;
  if (!init.ok) {
    throw input.initiateFailure !== undefined
      ? await input.initiateFailure(init.status, initBody)
      : await hubFailure({ status: init.status, json: async () => initBody });
  }
  const link = uploadLinkOf(initBody);
  if (link === null) {
    throw new CliError(
      'E_HUB_ERROR',
      `${what} — the hub accepted the upload session but issued no upload link`,
      EXIT.FAILED,
      undefined,
      init.status,
    );
  }

  /* 第 2 步：直传（OSS 域，绝不带 Authorization；请求头照签发的原样带上）。
   *  fetchUrl 接不了流式 body（代理路径按完整 body 算 content-length、非代理路径不带
   *  duplex），这里的字节都有界（附件 ≤10MB、头像 ≤5MB）——整包发送。 */
  let direct;
  try {
    direct = await fetchUrl(link.url, { method: link.method, headers: link.headers, body: new Uint8Array(bytes) });
  } catch (e) {
    throw new CliError(
      directCode,
      `${what} — the direct upload failed (${(e as Error).message})`,
      EXIT.FAILED,
      undefined,
      undefined,
      directHint,
    );
  }
  if (!direct.ok) {
    throw new CliError(
      directCode,
      `${what} — the direct upload was refused by the storage service (HTTP ${direct.status})`,
      EXIT.FAILED,
      undefined,
      direct.status,
      directHint,
    );
  }

  /* 第 3 步：完成（带凭据，无 body；hub 重算哈希验真后才登记） */
  const done = await authedFetch(dataDir, `${initiatePath}/${encodeURIComponent(link.uploadId)}/complete`, {
    method: 'POST',
  });
  const doneBody = (await done.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: done.ok, status: done.status, body: doneBody };
}

/** 上传一个附件（三步全走完才返回）。输出是完成应答的读法；失败一律 throw CliError。
 *  三步走通用 uploadViaSession；对外错误码、hint、输出一字不变（E_BLOB_UPLOAD／
 *  E_BLOB_UPLOAD_MISSING／E_BLOB_CORRUPT 与 incompleteHint／DIRECT_HINT 原样）。 */
export async function uploadBlobViaSession(input: BlobUploadInput): Promise<BlobUploadResult> {
  const { dataDir, draft, blob } = input;
  // 本地没有字节：现有 E_BLOB_MISSING 与 hint（发起之前拦，零请求）
  const bytes = readBlob(dataDir, blob.hash);
  if (bytes === null) {
    throw new CliError(
      'E_BLOB_MISSING',
      `attachment "${blob.name}" (${blob.hash}) is recorded as pending but has no local bytes`,
      EXIT.FAILED,
      undefined,
      undefined,
      `practi blob add ${draft} <file> --at <node>, then push again`,
    );
  }
  hint(`uploading ${blob.name} (${blob.size} bytes)`);

  const done = await uploadViaSession({
    dataDir,
    initiatePath: '/api/v1/blobs/uploads',
    bytes,
    hash: blob.hash,
    mime: blob.mime,
    what: `attachment "${blob.name}"`,
    directFailure: { code: 'E_BLOB_UPLOAD', hint: DIRECT_HINT },
    initiateFailure: (status, body) => hubStepFailure(status, body, blob.name, draft),
  });
  if (!done.ok) throw hubStepFailure(done.status, done.body, blob.name, draft);
  return {
    stored: done.body.stored === true,
    hash: text(done.body.hash) ?? blob.hash,
    bytes: typeof done.body.bytes === 'number' ? done.body.bytes : null,
    format: text(done.body.format),
  };
}
