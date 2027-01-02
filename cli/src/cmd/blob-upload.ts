import { readBlob } from '@arshdelight/pop-sdk';
import { authedFetch } from '../client.js';
import { fetchUrl } from '../net.js';
import { CliError, EXIT, hubErrorMessage } from '../cli/errors.js';
import { hint } from '../cli/output.js';
import type { PendingBlob } from '../drafts.js';

/**
 * 附件上传（push 第 6 步，2027-01-02 上传会话三步）：hub 不再收单口 PUT 字节，附件按
 * 会话走三步——
 *  1. 发起 `POST /api/v1/blobs/uploads`（带凭据，body 是 { hash, size, mime }），hub 回
 *     短时直传链接（`upload.url` / `upload.method` / `upload.headers`，预签名绑定了
 *     Content-Type，请求头要原样带上）；
 *  2. 直传：对 `upload.url` 发一个 PUT，请求体是附件字节。**绝不带 Authorization**——
 *     url 在 OSS 域上，把 hub 的 Bearer 发过去等于泄露凭据；这一步走 net.ts#fetchUrl
 *     （系统代理通道），不走 authedFetch。链接被拒（签名不符 403 等）或网络失败 →
 *     E_BLOB_UPLOAD；
 *  3. 完成 `POST /api/v1/blobs/uploads/<upload_id>/complete`（带凭据，无 body）：hub
 *     重算哈希验真后才登记。E_BLOB_UPLOAD／E_BLOB_UPLOAD_MISSING（暂存字节不在了）／
 *     E_BLOB_CORRUPT（字节与哈希不符）都是“没传完”——重跑 push。
 * 本地没有字节的现有 E_BLOB_MISSING 与 hint 原样保留（在发起之前拦，零请求）。
 * `exists: true` 只是告知行已在架，客户端流程不变。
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

/** 上传一个附件（三步全走完才返回）。输出是完成应答的读法；失败一律 throw CliError。 */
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

  /* 第 1 步：发起上传会话（带凭据） */
  const init = await authedFetch(dataDir, '/api/v1/blobs/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hash: blob.hash, size: blob.size, mime: blob.mime }),
  });
  const initBody = (await init.json().catch(() => ({}))) as Record<string, unknown>;
  if (!init.ok) throw hubStepFailure(init.status, initBody, blob.name, draft);
  const link = uploadLinkOf(initBody);
  if (link === null) {
    throw new CliError(
      'E_HUB_ERROR',
      `attachment "${blob.name}" — the hub accepted the upload session but issued no upload link`,
      EXIT.FAILED,
      undefined,
      init.status,
    );
  }

  /* 第 2 步：直传（OSS 域，绝不带 Authorization；请求头照签发的原样带上）。
   *  fetchUrl 接不了流式 body（代理路径按完整 body 算 content-length、非代理路径不带
   *  duplex），附件 ≤10MB 有界——整包字节发送。 */
  let direct;
  try {
    direct = await fetchUrl(link.url, { method: link.method, headers: link.headers, body: new Uint8Array(bytes) });
  } catch (e) {
    throw new CliError(
      'E_BLOB_UPLOAD',
      `attachment "${blob.name}" — the direct upload failed (${(e as Error).message})`,
      EXIT.FAILED,
      undefined,
      undefined,
      DIRECT_HINT,
    );
  }
  if (!direct.ok) {
    throw new CliError(
      'E_BLOB_UPLOAD',
      `attachment "${blob.name}" — the direct upload was refused by the storage service (HTTP ${direct.status})`,
      EXIT.FAILED,
      undefined,
      direct.status,
      DIRECT_HINT,
    );
  }

  /* 第 3 步：完成（带凭据，无 body；hub 重算哈希验真后才登记） */
  const done = await authedFetch(dataDir, `/api/v1/blobs/uploads/${encodeURIComponent(link.uploadId)}/complete`, {
    method: 'POST',
  });
  const doneBody = (await done.json().catch(() => ({}))) as Record<string, unknown>;
  if (!done.ok) throw hubStepFailure(done.status, doneBody, blob.name, draft);
  return {
    stored: doneBody.stored === true,
    hash: text(doneBody.hash) ?? blob.hash,
    bytes: typeof doneBody.bytes === 'number' ? doneBody.bytes : null,
    format: text(doneBody.format),
  };
}
