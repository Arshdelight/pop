import fs from 'node:fs';
import { parseDocument, readBlob, type PNode, type ParsedDocument } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import {
  authedFetch,
  authedFetchSigned,
  collectAttachmentHashes,
  fetchDirectInstance,
  fetchDirectRevision,
  fetchMyUsername,
  fetchPopDocument,
  grantedScopes,
  hubRefPath,
  normalizeHashRef,
  requireIdentity,
  HubApiError,
  type ApiReply,
  type DirectInstanceView,
} from '../client.js';
import { CliError, EXIT, hubErrorMessage, hubFailure, UsageError } from '../cli/errors.js';
import { originRejectedHint, wipRejectedHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { printQualityHints } from '../quality.js';
import { shortHash } from '../render.js';
import { autoOrigin } from '../origin.js';
import { planRewrite, sendRewrite, type RewriteTarget } from '../rewrite.js';
import { resolveSigning, type Signing } from '../signature.js';
import { assertOrgLanding } from '../org.js';
import { parseCloneRef } from '../ref.js';
import {
  collectChildRefs,
  draftExists,
  draftFile,
  fileFingerprint,
  isHashRef,
  loadDraftMeta,
  newDraftMeta,
  saveDraftDocument,
  saveDraftMeta,
  validateDraftName,
  type DraftMeta,
} from '../drafts.js';
import {
  errorToFinding,
  isAuthOrUsageError,
  issueToFinding,
  stageDoc,
  type PreflightFinding,
  type StageCore,
} from '../preflight.js';

export interface PushOpts {
  positional: string[];
  /** --to <owner>/<name>[@branch]：落点地址；裸 <name>＝我自己的实例 */
  to?: string;
  /** --base <hash|vN>：声明这份稿子基于哪一版（追加模式的基准） */
  base?: string;
  /** --amend：替换支头那条（经 force 端点，更早的版本保留） */
  amend?: boolean;
  /** --force：用这份文档替换整条支链（之前的版本不可达） */
  force?: boolean;
  /** --no-origin：不做同名 diff，不给改过的节点写 origin */
  noOrigin?: boolean;
  /** -m <msg>：版本说明（缺省见规格 2.6 第 10 条） */
  message?: string;
  /** --public：推完确保公开——实例此刻是 PRIVATE 就 PATCH 成 PUBLIC（公开/匿名不动，
   *  --public 不把匿名实例拉回实名）。默认不带＝照 hub 口径落私有（hub 本就拒绝创建即公开） */
  public?: boolean;
  dataDir?: string;
}

const PUSH_USAGE =
  'push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--public] [--no-origin] [-m <msg>]';

/** hub E_BLOB_MISSING 应答里的缺失 hash 列表（body.missing；非该错误/无数组 → null）。
 *  push 与直写 commit（cmd/commit.ts，第 2 步退役）共用 */
export function missingBlobsOf(body: Record<string, unknown>): string[] | null {
  if (body.code !== 'E_BLOB_MISSING' || !Array.isArray(body.missing)) return null;
  const hashes = body.missing.filter((h): h is string => typeof h === 'string' && h !== '');
  return hashes.length > 0 ? hashes : null;
}

/** hub 写应答里的 blocked_by（2026-12-19；对象、seq 是数字、root_hash 是字符串才认，
 *  否则 null）：这一版排在被拒版本后面、不会被送审——finish() 把它说清楚 */
function blockedByOf(body: Record<string, unknown>): { seq: number; root_hash: string } | null {
  const raw = body.blocked_by;
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.seq !== 'number' || typeof rec.root_hash !== 'string') return null;
  return { seq: rec.seq, root_hash: rec.root_hash };
}

/** parseDocument 的宽容包装：解析不了（E_DANGLING 等）→ null——自动 origin 宁可少写，不因此挡推送 */
function tryParseDoc(doc: unknown): ParsedDocument | null {
  try {
    return parseDocument(doc);
  } catch {
    return null;
  }
}

/**
 * autoOrigin 写出的 origin 回填到作者文档的内联节点上（规格 2.6 第 5 步——引用保持引用，
 * 原样引用的子树本来就不该带 origin）。定位按「写 origin 前的哈希」（writes 的键）：
 * 在展开文档的 built 树（parseDocument 的产物，children 已是 pin）上走，节点对象在
 * nodeHashes 里全程同一份（buildPlannedNode 的 memo），按对象身份反查哈希。原地改写 doc。
 */
function backfillOrigin(doc: Record<string, unknown>, parsed: ParsedDocument, writes: ReadonlyMap<string, string[]>): void {
  const hashOf = new Map<PNode, string>();
  for (const [hash, node] of parsed.nodeHashes) hashOf.set(node, hash);
  const walk = (jsonNode: Record<string, unknown>, pNode: PNode): void => {
    const hash = hashOf.get(pNode);
    const origin = hash !== undefined ? writes.get(hash) : undefined;
    if (origin !== undefined) jsonNode.origin = origin;
    if (pNode.type === 'practice') {
      const children = jsonNode.children;
      if (!Array.isArray(children)) return;
      pNode.children.forEach((pin, i) => {
        const child = children[i];
        if (child === null || typeof child !== 'object' || Array.isArray(child)) return;
        if (isHashRef(child)) return; // {hash} 引用的子树不回填
        const childNode = parsed.nodeHashes.get(pin.hash);
        if (childNode !== undefined) walk(child as Record<string, unknown>, childNode);
      });
    }
  };
  walk(doc, parsed.root);
}

/** 落点（规格 2.6 第 2 步）：--to 的地址、meta.source 的实例地址、或新建意图（owner＝三级署名） */
interface Landing {
  owner: string;
  name: string;
  branch: string | undefined;
  /** true＝地址是照抄来的（--to 或 meta.source），实例不在场按规格报错或按 --to 新建；
   *  false＝新建意图（没有 --to、source 不是实例） */
  addressed: boolean;
  /** 匿名三段来源的 seq（实例视图与修订读取的坐标） */
  seq?: number;
}

/** --to 落点 owner 三不靠（组织查无／别名查无）时的 hint（规格 2.6 第 3 步） */
function neitherHint(owner: string): string {
  return `${owner} is neither your account, nor one of your aliases, nor an organization you belong to — practi alias create ${owner} first, or check the name`;
}

function ownerEquals(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * 10.2 第 8/9 条的本地 E_FORBIDDEN（退出 3，零写请求）：hub 对「可读而不可写」的写请求一律
 * 回 404 E_INSTANCE_NOT_FOUND（requireOwnedInstance，与不存在同口径）——不在本地先判的话，
 * 协作者 viewer 与「拉了别人的公开实践想推回去」看到的都是「实例不存在」。viewer 情形把
 * 话说准（加一句 you are a viewer on it）；hint 两条出路照 10.2 第 8 条。
 */
function forbiddenError(message: string, ref: string, viewerNote: boolean): CliError {
  return new CliError(
    'E_FORBIDDEN',
    viewerNote ? `${message} — you are a viewer on it` : message,
    EXIT.FORBIDDEN,
    undefined,
    undefined,
    `fork it and push to your own copy (practi fork ${ref}), or ask the owner to add you as an editor (practi collaborator invite ${ref} <account> --role editor)`,
  );
}

/**
 * practi push <稿名> [--to …] [--base …] [--amend] [--force] [--no-origin] [-m <msg>]
 * （practi 1.0，规格 2.6）：把一份工作稿推上 hub。预检（preflight，与 lint 共用）→ 定落点
 * （--to / meta.source / 新建）→ 实例视图（不在场按 --to 新建，支不在场隐式建支）→ 基准解析
 * （--base 优先，否则 meta.base，都没有是用法错；基准≠支头本地拒 E_HEAD_MOVED）→ 自动 origin
 * （diff 在两份展开文档上做，origin 回填到作者文档的内联节点）→ 待传附件逐个 PUT → 写
 * （追加 / 新建；--amend／--force 经 rewrite.ts 的整实例改写——别的支够得着的版本一律留下）。
 * 成功后把实际上传的那份写回工作稿并更新 meta
 * （source/base/last_push/file_hash，移除已上传的 pending_blobs）。失败一律 throw。
 */
export async function runPush(opts: PushOpts): Promise<number> {
  if (opts.amend === true && opts.force === true) {
    throw new UsageError('--amend and --force are mutually exclusive — amend replaces the head revision, --force replaces the whole chain', PUSH_USAGE);
  }
  if ((opts.amend === true || opts.force === true) && opts.base !== undefined) {
    throw new UsageError(
      `--base does not combine with ${opts.amend === true ? '--amend' : '--force'} — amend takes the head's own parent as its base, --force starts a fresh chain`,
      PUSH_USAGE,
    );
  }
  const raw = opts.positional[0];
  const checked = raw !== undefined ? validateDraftName(raw) : null;
  const name = checked !== null && checked.ok ? checked.name : null;
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 稿名不合法＝不可能有这份工作稿（我们只按合法名建）——按查无说话，不用法错
  if (name === null || !draftExists(dataDir, name)) {
    throw new CliError('E_DRAFT_NOT_FOUND', `no draft named "${raw ?? ''}"`, EXIT.FAILED, undefined, undefined, 'list drafts with practi ls');
  }
  const file = draftFile(dataDir, name);
  const meta: DraftMeta = loadDraftMeta(dataDir, name) ?? newDraftMeta(name);
  // 10.2 第 7 条的搬家比对要用改写前的来历——finish() 会把 meta.source 重写成落点坐标
  const pulledFrom = meta.source;
  const remote = hubUrl();
  // 写命令先验登录（零请求、退出码 2）：读路径没登录时会降级成匿名（readFetch），写不行——不先拦的话，
  // 来历是自己私密实例的稿会被匿名读成 404，报成“实例不存在”
  requireIdentity(dataDir);

  // 预检（规格 2.6 第 1 步）：文档本身的问题与根子树校验问题都变成 E_LOCAL（details 带 findings）
  let staged: StageCore;
  try {
    staged = await stageDoc(file, dataDir);
  } catch (e) {
    if (isAuthOrUsageError(e)) throw e;
    const finding = errorToFinding(e);
    throw new CliError('E_LOCAL', `not pushed — ${finding.message}`, EXIT.FAILED, [finding], undefined, `fix the document and check it with practi lint ${name}`);
  }
  try {
    if (staged.issues.length > 0) {
      const details: PreflightFinding[] = staged.issues.map((i) => issueToFinding(staged.ws, i));
      throw new CliError('E_LOCAL', `not pushed — the document has ${details.length} problem(s)`, EXIT.FAILED, details, undefined, `fix the document and check it with practi lint ${name}`);
    }

    /* ── 落点（第 2 步） ── */
    let landing: Landing;
    if (opts.to !== undefined) {
      const parsed = parseCloneRef(opts.to);
      // 匿名三段地址（seq）照收——指向已存在的匿名实例照常追加／amend／force（只是不能用它新建）
      if (parsed === null) {
        throw new UsageError('--to takes <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own', PUSH_USAGE);
      }
      const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
      landing = { owner, name: parsed.name, branch: parsed.branch, addressed: true, ...(parsed.seq !== undefined ? { seq: parsed.seq } : {}) };
    } else if (meta.source !== null && meta.source.kind === 'instance') {
      landing = {
        owner: meta.source.owner,
        name: meta.source.name,
        branch: meta.source.branch,
        addressed: true,
        ...(meta.source.seq !== null ? { seq: meta.source.seq } : {}),
      };
    } else if (meta.source !== null && meta.source.kind === 'hash') {
      // 10.2 第 3 条：按裸哈希拉的稿不猜落点——拿 8 位哈希当实例名新建会造出一个莫名其妙的实例
      throw new UsageError(`this draft was pulled by hash — say where it goes: practi push ${name} --to <owner>/<name>`, PUSH_USAGE);
    } else {
      // 新建意图：owner＝三级署名选法的当前结果（''＝主账号），实例名＝稿名
      const signing = resolveSigning(dataDir, undefined);
      landing = { owner: signing.name !== '' ? signing.name : await fetchMyUsername(dataDir, remote), name, branch: undefined, addressed: false };
    }

    /* ── 取实例视图（第 3 步）；支不在场先隐式建支；实例不在场按 --to 新建或报错 ── */
    let created = false;
    let view: DirectInstanceView;
    try {
      view = await fetchDirectInstance(dataDir, remote, landing.owner, landing.name, landing.seq, landing.branch);
    } catch (e) {
      if (!(e instanceof HubApiError)) throw e;
      if (e.code === 'E_BRANCH_NOT_FOUND' && landing.branch !== undefined) {
        // 隐式建支：from_hash 仅当 base.root_hash 是这个实例已登记的版本时带上（默认支视图查证）
        const baseRootOfMeta = meta.base?.root_hash ?? null;
        const def = await fetchDirectInstance(dataDir, remote, landing.owner, landing.name, landing.seq);
        // 10.2 第 9 条：建支也要写权限——本地先判，零写请求（hub 对可读不可写的写请求回 404）
        if (def.writable === false) {
          throw forbiddenError(
            `creating or deleting branches needs write access — ${landing.owner}/${landing.name}@${landing.branch} is not yours to write`,
            `${landing.owner}/${landing.name}`,
            false,
          );
        }
        const registered = baseRootOfMeta !== null && def.revisions.some((r) => r.root_hash === baseRootOfMeta);
        const mk = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(landing.owner, landing.name, landing.seq)}/branches`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: landing.branch, ...(registered ? { from_hash: baseRootOfMeta } : {}) }),
        });
        if (!mk.ok) throw await hubFailure(mk, undefined, grantedScopes(dataDir));
        view = await fetchDirectInstance(dataDir, remote, landing.owner, landing.name, landing.seq, landing.branch);
      } else if (e.code === 'E_INSTANCE_NOT_FOUND') {
        if (landing.seq !== undefined) {
          // --to 匿名三段（或 meta.source 的匿名来源）查无：匿名实例不能由 push 诞生（规格 2.6 第 3 步）
          throw new CliError(
            e.code,
            `anonymous/${landing.name}/${landing.seq} does not exist on the hub (or is not readable) — an anonymous instance cannot be created by push`,
            EXIT.FAILED,
            undefined,
            e.status,
            opts.to === undefined
              ? `it may have been deleted, or it may have stopped being anonymous (its anonymous address then stops resolving) — find it with practi ls me, or push as a new practice: practi push ${name} --to <your-account>/${name}`
              : `check the address (anonymous/<name>/<seq>), or push under your account: practi push ${name}`,
          );
        }
        if (landing.addressed && opts.to === undefined) {
          // 没给 --to、地址来自 meta.source——实例不在场按「不在场」报错（规格 2.6 第 3 步）。
          // 改名不再走这里（2026-12-31 实例旧名表：改名后 hub 把旧地址解析到同一个实例，push 照常
          // 成功）；剩下的是实例已删、旧地址已被同署名空间另一个实例认领而那个实例也已不在、
          // 或这个凭据读不到它（hub 对不存在与不可读同一个 404）：先找现地址再 --to 推过去——
          // 稿子记的基准是那一版的话接得上（resolveBase）；真删了才当新实践推
          throw new CliError(
            e.code,
            `${landing.owner}/${landing.name} does not exist on the hub (or is not readable)`,
            EXIT.FAILED,
            undefined,
            e.status,
            `it may have been deleted, or it is not readable by this credential (the hub answers 404 for both) — if you are sure it exists, find its current address with practi ls me (or practi ls --shared for practices others shared with you), then push to it: practi push ${name} --to ${landing.owner}/<new-name>; if it was deleted, push it as a new practice: practi push ${name} --to ${landing.owner}/${name}`,
          );
        }
        if (opts.amend === true || opts.force === true) {
          throw new UsageError(`--${opts.amend === true ? 'amend' : 'force'} needs an existing practice — ${landing.owner}/${landing.name} does not exist on the hub yet`, PUSH_USAGE);
        }
        // 10.2 第 1 条：新实例的首版只能落默认支——带 @<非 main 的支> 直接教怎么走
        // （不建实例也不建支：否则会留下一个默认支为空的实例）
        if (landing.branch !== undefined && landing.branch !== 'main') {
          throw new UsageError(
            `a new practice's first version goes to its default branch — push without @${landing.branch} first, then start the branch: practi push ${name} --to ${landing.owner}/${landing.name}@${landing.branch}`,
            PUSH_USAGE,
          );
        }
        // 新建模式：POST /instances → 私有实例；落点主体按 --to 的 owner 归类（或署名选法）
        const signing = resolveSigning(dataDir, undefined);
        let subject: Record<string, unknown>;
        if (opts.to === undefined) {
          subject = { alias: signing.name };
        } else {
          const me = await fetchMyUsername(dataDir, remote);
          if (ownerEquals(me, landing.owner)) subject = {}; // 我的账号：主体键都不带
          else if (await isMyAlias(dataDir, landing.owner)) subject = { alias: landing.owner };
          else subject = { org: landing.owner }; // 组织：由 hub 判成员资格
        }
        const address = `${landing.owner}/${landing.name}`;
        const createdReply = await postInstance(
          dataDir,
          { name: landing.name, visibility: 'PRIVATE', ...subject },
          address,
          opts.to === undefined ? signing : undefined,
        );
        landing.owner = createdReply.owner as string;
        // 带组织落点时校验落点真的进了组织（老 hub 对 org 键静默忽略）
        assertOrgLanding(createdReply, typeof subject.org === 'string' ? subject.org : undefined, { noun: 'practice', owner: landing.owner, name: landing.name });
        created = true;
        view = await fetchDirectInstance(dataDir, remote, landing.owner, landing.name, undefined, landing.branch);
      } else {
        throw e;
      }
    }

    // 视图应答的现用名是权威（账号可能改名）：这次 push 余下的路径、结果与 meta 都用它
    const owner = view.owner.account;
    const instName = view.name;
    const branch = view.branch;
    const ref = `${owner}/${instName}@${branch}`;
    const instBase = `/api/v1/instances/${hubRefPath(owner, instName, landing.seq)}`;
    const head = view.branch_head_hash;
    const headRev = head !== null ? view.revisions.find((r) => r.root_hash === head) ?? null : null;

    // 10.2 第 8 条 可写预检（第 3 步之后、解析基准之前；刚建出来的实例必是自己的，不判）：
    // hub 对可读不可写的推送回 404，本地先判——协作者 viewer 与「拉了别人的公开实践想推回去」
    // 看到的不是「实例不存在」，而是这句话
    if (!created && view.writable === false) {
      throw forbiddenError(
        `this practice is not yours to write — ${owner}/${instName} belongs to someone else`,
        `${owner}/${instName}`,
        view.privileged === true,
      );
    }

    let root = staged.root;
    // document 是 staged.document 本体（origin 回填原地改写它，引用保持引用）

    /* ── 自动 origin（第 5 步）：追加以基准文档、amend 以被替换那版的父文档做 diff；新建
     *    落点以来历（meta.base）的文档做 diff（10.2 第 4 条——「pull 别人的实践 → 改 →
     *    push --to 我/<新名>」也带上来路，不只 fork 一条路）。diff 在两份展开后的文档上做，
     *    写出的 origin 回填到 document 的内联节点上（引用保持引用）。fetchBase 缺省＝在目标
     *    实例上读基准修订；新建落点的基准文档在来历实例（或哈希地址）上，调用方给取法。 ── */
    const applyOrigin = async (baseHash: string | null, fetchBase?: (hash: string) => Promise<unknown>): Promise<string | null> => {
      if (opts.noOrigin === true || baseHash === null || baseHash === staged.root) return null;
      const skip = (): null => {
        hint('origin skipped: base document unavailable');
        return null;
      };
      try {
        const baseDoc =
          fetchBase !== undefined
            ? await fetchBase(baseHash)
            : (await fetchDirectRevision(dataDir, remote, owner, instName, landing.seq, baseHash)).document;
        const baseParsed = tryParseDoc(baseDoc);
        const newParsed = tryParseDoc(staged.expanded);
        if (baseParsed === null || newParsed === null) return skip();
        const result = autoOrigin({
          baseNodes: baseParsed.nodeHashes,
          baseRoot: baseParsed.rootHash,
          newNodes: newParsed.nodeHashes,
          newRoot: newParsed.rootHash,
          // 作者文档里 {hash} 钉死的子树是引用进来的、作者改不了（发出去仍钉着原哈希）——
          // 不给它们写 origin、不重算它们的哈希；否则本地重算出 hub 上不存在的根，
          // meta 记错根、下一次 push 撞 E_HEAD_MOVED（2026-12-30 修）
          immutableSubtrees: collectChildRefs(staged.document),
        });
        if (result.written === 0) return null;
        backfillOrigin(staged.document, newParsed, result.writes);
        hint(`origin written to ${result.written} node(s)`);
        return result.root;
      } catch {
        return skip();
      }
    };

    /* ── 传附件（第 6 步）：展开后文档引用到的 pending_blobs，先传完再写 ── */
    const uploadPending = async (): Promise<{ names: string[]; hashes: Set<string> }> => {
      const referenced = collectAttachmentHashes(staged.expanded);
      const toUpload = meta.pending_blobs.filter((b) => referenced.has(b.hash));
      const names: string[] = [];
      const hashes = new Set<string>();
      for (const blob of toUpload) {
        // 本地附件库的 root＝配置家（storeBlob/readBlob 自己拼 blobs/<2hex>/<hex> 布局）
        const bytes = readBlob(dataDir, blob.hash);
        if (bytes === null) {
          throw new CliError(
            'E_BLOB_MISSING',
            `attachment "${blob.name}" (${blob.hash}) is recorded as pending but has no local bytes`,
            EXIT.FAILED,
            undefined,
            undefined,
            `practi blob add ${name} <file> --at <node>, then push again`,
          );
        }
        hint(`uploading ${blob.name} (${blob.size} bytes)`);
        const res = await authedFetch(dataDir, `/api/v1/blobs/${encodeURIComponent(blob.hash)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(bytes),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          const code = typeof body.code === 'string' && body.code !== '' ? body.code : 'E_HUB_ERROR';
          throw new CliError(
            code,
            `attachment "${blob.name}" — ${hubErrorMessage(res.status, body)}`,
            res.status === 401 ? EXIT.NOT_LOGGED_IN : res.status === 403 ? EXIT.FORBIDDEN : EXIT.FAILED,
            undefined,
            res.status,
            // 附件收图片与 UTF-8 文本。E_BLOB_TYPE 有两种来由：既不是图也不是文本（blob add
            // 时只提醒不拦），或形状超标（图超 10MB、文本超 50,000 字符／含 NUL）——出路都写到
            code === 'E_BLOB_TYPE'
              ? 'the hub accepts png/jpeg/webp/gif images up to 10MB and UTF-8 text files up to 50000 characters (no NUL bytes) — a file that fits neither goes into the step\'s fenced code block (remove it from `attachments`); an oversized one has to be shrunk or trimmed; then push again'
              : undefined,
          );
        }
        names.push(blob.name);
        hashes.add(blob.hash);
      }
      return { names, hashes };
    };

    /* ── 基准解析（第 4 步，追加模式） ── */
    const resolveBase = (): string => {
      if (opts.base !== undefined) {
        const vm = /^v(\d+)$/i.exec(opts.base.trim());
        let rev: DirectInstanceView['revisions'][number] | null;
        if (vm) {
          const seq = Number(vm[1]);
          rev = view.revisions.find((r) => r.seq === seq) ?? null;
          if (rev === null) {
            throw new CliError('E_LOCAL', `--base v${seq} — no revision v${seq} on ${ref} (this branch has ${view.revisions.length})`, EXIT.FAILED);
          }
        } else {
          const full = normalizeHashRef(opts.base);
          if (full !== null) {
            rev = view.revisions.find((r) => r.root_hash === full) ?? null;
          } else {
            const hex = opts.base.replace(/^sha256:/i, '').toLowerCase();
            const hits = view.revisions.filter((r) => r.root_hash.startsWith(`sha256:${hex}`));
            if (hits.length > 1) {
              throw new CliError('E_LOCAL', `--base ${opts.base} is ambiguous — ${hits.length} revisions share this prefix (give more characters, or use vN)`, EXIT.FAILED);
            }
            rev = hits[0] ?? null;
          }
          if (rev === null) {
            throw new CliError('E_LOCAL', `--base ${opts.base} is not in the history of ${ref}`, EXIT.FAILED);
          }
        }
        return rev.root_hash;
      }
      if (meta.base !== null) {
        // 同源按**落点地址**比（10.2 第 7 条的前提）：账号改名（2026-12-31 起实例改名同）之后
        // hub 把旧地址解析到同一个实例（视图的现用名不同），这条路必须走得通，meta.base 才用得上、
        // 「moved on the hub」的提示才有机会出
        const sameAddress =
          meta.source !== null &&
          meta.source.kind === 'instance' &&
          ownerEquals(meta.source.owner, landing.owner) &&
          meta.source.name === landing.name;
        // 地址不同（实例改名后 --to 新名、或推到别的落点）：稿子记的基准是目标实践的一版才算数
        // ——实例改名之后，一条 `push <稿> --to <新地址>` 就接得回去；hub 的快进检查照旧兜底
        if (sameAddress || view.revisions.some((r) => r.root_hash === meta.base!.root_hash)) {
          return meta.base.root_hash;
        }
      }
      throw new UsageError(
        `onto an existing practice, declare what you based it on with --base, or pull it first (${ref} is at v${headRev?.seq ?? 0})`,
        PUSH_USAGE,
      );
    };

    /* ── 基准≠支头（本地拒，零写请求）与 hub 409 共用的 E_HEAD_MOVED ── */
    const headMovedError = async (message: string, status?: number): Promise<CliError> => {
      const me = await fetchMyUsername(dataDir, remote).catch(() => '<your-account>');
      return new CliError(
        'E_HEAD_MOVED',
        message,
        EXIT.FAILED,
        undefined,
        status,
        `pull the latest into a fresh draft and redo your edit there (practi pull ${ref} ${name}-2), ` +
          `or push as a new practice (practi push ${name} --to ${me}/${name}), ` +
          // 第三条路不带支段（ref 自带 @支，再拼一个 @ 会变成两个 @，10.2 第 2 条）
          `or start a new branch (practi push ${name} --to ${owner}/${instName}@<new-branch>)`,
      );
    };

    /* ── hub 写应答的非 2xx → 统一抛错 ── */
    const failWrite = async (res: ApiReply, body: Record<string, unknown>): Promise<never> => {
      if (res.status === 409 && body.code === 'E_HEAD_MOVED') {
        throw await headMovedError(`the head of ${ref} moved during the push — your base no longer matches`, res.status);
      }
      const missing = missingBlobsOf(body);
      if (missing !== null) {
        throw new CliError(
          'E_BLOB_MISSING',
          'the hub lacks bytes this document points at',
          EXIT.FAILED,
          missing.map((h) => ({ code: 'E_BLOB_MISSING', message: h })),
          res.status,
          `attach the real file with practi blob add ${name} <file> --at <node>, then push again`,
        );
      }
      throw await hubFailure(res, originRejectedHint(body, staged.document) ?? wipRejectedHint(body, staged.document), grantedScopes(dataDir));
    };

    /* ── 成功后（第 8、9 步）：写回工作稿、更新 meta、--public 收口、stdout ── */
    // 追加应答里的 blocked_by（2026-12-19）：这一版排在被拒版本后面、不会被送审——
    // finish() 里把它说清楚（stderr 提示 + stdout JSON 的 blocked_by 键）；没有就是 null
    let blockedBy: { seq: number; root_hash: string } | null = null;
    const finish = async (args: {
      root: string;
      action: 'create' | 'commit' | 'amend' | 'force' | 'none';
      seq: number;
      message: string;
      uploaded: { names: string[]; hashes: Set<string> };
      extra?: Record<string, unknown>;
    }): Promise<number> => {
      // 把实际上传的那份（带了 origin 的 document）写回工作稿——与磁盘上的内容不同才写
      const text = `${JSON.stringify(staged.document, null, 2)}\n`;
      let differs = true;
      try {
        differs = text !== fs.readFileSync(file, 'utf8');
      } catch {
        differs = true;
      }
      if (differs) saveDraftDocument(dataDir, name, staged.document);
      // 匿名实例的来源序号不能丢——下一次 push 要靠它拼三段地址找到实例
      meta.source = { kind: 'instance', owner, name: instName, branch, seq: landing.seq ?? null };
      meta.base = { seq: args.seq, root_hash: args.root };
      meta.last_push = { at: new Date().toISOString(), owner, name: instName, branch, seq: args.seq, root_hash: args.root };
      meta.pending_blobs = meta.pending_blobs.filter((b) => !args.uploaded.hashes.has(b.hash));
      meta.file_hash = fileFingerprint(file); // 同步点：写回之后记指纹
      saveDraftMeta(dataDir, meta);
      // 提示按最终上传的那份文档算：origin 回填之后根与节点哈希都变了，回填前的工作台里
      // 查不到新节点——拿它来查会一条 W_* 都不出
      if (args.action !== 'none') {
        const finalNodes = root === staged.root ? staged.ws.nodes : (tryParseDoc(staged.document)?.nodeHashes ?? staged.ws.nodes);
        printQualityHints(finalNodes, args.root);
      }
      // --public（发布收口，2026-12-19）：实例此刻是私有才 PATCH 成公开——公开/匿名不动
      // （匿名不该被 --public 悄悄拉回实名）。失败不吞：内容已上 hub 却没发布，正是
      // “以为发了其实没发”的静默失败；hint 给出推完后的补救命令
      let published: { from: string; to: string } | null = null;
      if (opts.public === true && view.visibility === 'PRIVATE') {
        const res = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(owner, instName)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ visibility: 'PUBLIC' }),
        });
        if (!res.ok) {
          throw await hubFailure(
            res,
            `the push itself landed — ${owner}/${instName} stays private; after fixing the cause run: practi visibility ${owner}/${instName} public`,
            grantedScopes(dataDir),
          );
        }
        published = { from: 'PRIVATE', to: 'PUBLIC' };
      }
      if (published !== null) {
        hint(`review of the head version is queued — others see its content once it passes; check with: practi log ${owner}/${instName} (wait for the head version's status to turn PUBLISHED)`);
      } else if (created) {
        // 网页地址直接给全（/u/ 不能少）：让 agent 不用自己拼——少写 /u/ 就是个 404（卡点 10）。
        // 站点与接口同源，所以跟着配置的 hub 地址走，不写死
        hint(`invisible to others — request publication with: practi visibility ${owner}/${instName} public — page: ${remote}/u/${owner}/${instName}`);
      }
      // 10.2 第 6 条：镜像实例的第一次内容写入＝退出镜像（旧的 commit --file 有这句）
      if (args.action !== 'none' && view.fork?.mirror_on === true) {
        hint('this practice stopped mirroring its upstream — it now has a version of its own');
      }
      // 10.2 第 7 条：地址搬家——稿子记的还是旧坐标（账号改名），meta 已由上面写成新坐标，
      // 只差把这件事说出来
      if (
        pulledFrom !== null &&
        pulledFrom.kind === 'instance' &&
        (!ownerEquals(pulledFrom.owner, owner) || pulledFrom.name !== instName)
      ) {
        hint(
          opts.to === undefined
            ? `this practice moved on the hub (${pulledFrom.owner}/${pulledFrom.name} → ${owner}/${instName}) — the draft now records the new address`
            : `this draft now follows ${owner}/${instName} (it was pulled from ${pulledFrom.owner}/${pulledFrom.name}) — the next practi push ${name} lands there`,
        );
      }
      // 版本审核闸门（2026-12-19）：挂在被拒版本后面的这版不会被送审——把事实与出路说清楚
      if (blockedBy !== null) {
        hint(
          `this revision sits behind rejected revision v${blockedBy.seq} and will not be reviewed — ` +
            `remove that version with practi history drop ${ref} ${blockedBy.seq}; ` +
            'if the same step is rejected again, change it and push --amend',
        );
      }
      // 过渡态（POP 3.1.0）：推上去的文档根带 wip——后果与做完的出路说清
      if (staged.document.wip === true) {
        hint('这篇标为未完成，不进检索；做完了跑 practi wip off 再推送');
      }
      printJson({
        practice: `${owner}/${instName}`,
        branch,
        action: args.action,
        ...(args.action !== 'none' ? { seq: args.seq } : {}),
        root_hash: args.root,
        message: args.message,
        ...(published !== null ? { visibility: published } : {}),
        ...(args.uploaded.names.length > 0 ? { uploaded_blobs: args.uploaded.names } : {}),
        ...(blockedBy !== null ? { blocked_by: blockedBy } : {}),
        ...(args.extra ?? {}),
      });
      return 0;
    };

    /* ── --amend：经 rewrite 模块替换支头那条（更早的版本保留；别的支够得着的版本一律留下） ── */
    if (opts.amend === true) {
      if (head === null || headRev === null) {
        throw new CliError('E_LOCAL', `${ref} has no revisions to amend`, EXIT.FAILED);
      }
      const newMessage = opts.message ?? headRev.message;
      // diff 基准＝被替换那版的父文档；纯说明性 amend（文档就是支头）不动内容
      const applied = await applyOrigin(staged.root === head ? null : headRev.parent_hash);
      if (applied !== null) root = applied;
      const target: RewriteTarget = { owner, name: instName, seq: landing.seq, branch };
      // 新链＝被替换那条换成新根（parent、说明沿用），其余版本原样——指着旧头的其它支不动：
      // 旧头出的是目标支的链，只要还有别的支够得着它，就以那支的历史留在 commits 里。
      // documents 只带新文档——其余的 hub 都已有。复查支头在 sendRewrite 里那一次，不重复取
      const plan = await planRewrite(dataDir, remote, target, {
        transform: (chain) => [{ root_hash: root, parent_hash: chain[0]?.parent_hash ?? null, message: newMessage }, ...chain.slice(1)],
        newRoot: root,
      });
      // 权限预检在 planRewrite 里——过了才传附件（不够权限时不白传字节）
      const uploaded = await uploadPending();
      // 新头就是计划里目标支的头（＝声明出去的根）：hub 对重写带的文档做“声明根＝验算根”校验，
      // 不一致直接 400。应答里的 head 不能当目标支的头——它是全部提交按链序排放后的最后一条，
      // 别的支的历史排在后面时就是别的支的头（2026-12-31 真 CLI e2e 抓到，1.3.4 引入的回归）
      await sendRewrite(dataDir, target, plan, [{ root_hash: root, document: staged.document }]);
      // 成功后重取目标支视图：seq 取新头那条的实际编号（hub 重排过）
      const after = await fetchDirectInstance(dataDir, remote, owner, instName, landing.seq, branch);
      const newSeq = after.revisions.find((r) => r.root_hash === plan.head)?.seq ?? headRev.seq;
      return await finish({ root, action: 'amend', seq: newSeq, message: newMessage, uploaded });
    }

    /* ── --force：这一份文档替换整条目标支链；别的支够得着的版本一律留下（10.2）。
     *    目标支为空时 --force 没有意义——跳过，落到下面的追加路径照常出首版 ── */
    if (opts.force === true && head !== null) {
      const message = opts.message ?? (typeof staged.document.name === 'string' ? staged.document.name : '');
      const target: RewriteTarget = { owner, name: instName, seq: landing.seq, branch };
      const plan = await planRewrite(dataDir, remote, target, {
        transform: () => [{ root_hash: staged.root, parent_hash: null, message }],
        newRoot: staged.root,
      });
      const uploaded = await uploadPending();
      const resBody = await sendRewrite(dataDir, target, plan, [{ root_hash: staged.root, document: staged.document }]);
      const dropped = typeof resBody.dropped === 'number' ? { dropped: resBody.dropped } : {};
      // 同 --amend：新头是声明出去的 staged.root，不用应答里的 head（可能是别的支的头）
      // 成功后重取目标支视图取实际编号：hub 按链序重排实例内的 seq，别的支的版本排在前面时新头不是 1
      const after = await fetchDirectInstance(dataDir, remote, owner, instName, landing.seq, branch);
      const newSeq = after.revisions.find((r) => r.root_hash === plan.head)?.seq ?? 1;
      return await finish({ root: staged.root, action: 'force', seq: newSeq, message, uploaded, extra: dropped });
    }

    /* ── 追加／新建首版（第 4 步起） ── */
    let baseRoot: string | null;
    let originBase: string | null;
    let originFrom: ((hash: string) => Promise<unknown>) | undefined;
    if (head === null) {
      // 空支（新建实例的 main／隐式建的支）：没有可声明的基准，文档就是第一版
      if (opts.base !== undefined) {
        throw new CliError('E_LOCAL', `--base ${opts.base} is not in the history of ${ref} (this branch has no revisions)`, EXIT.FAILED);
      }
      baseRoot = null;
      originBase = null;
      // 10.2 第 4 条：新建落点也写 origin——diff 基准＝meta.base 的那一版文档，按来历取
      // （instance 源用来历实例的修订读取，hash 源用 pop/<哈希>）
      if (created && meta.base !== null && meta.source !== null && meta.base.root_hash !== staged.root) {
        originBase = meta.base.root_hash;
        const src = meta.source;
        originFrom =
          src.kind === 'instance'
            ? (hash: string) => fetchDirectRevision(dataDir, remote, src.owner, src.name, src.seq ?? undefined, hash).then((r) => r.document)
            : (hash: string) => fetchPopDocument(dataDir, remote, hash);
      }
    } else {
      baseRoot = resolveBase();
      originBase = baseRoot;
      if (baseRoot !== head) {
        throw await headMovedError(
          `this draft is based on ${shortHash(baseRoot)} but the head of ${ref} is v${headRev?.seq} (${shortHash(head)})`,
        );
      }
      // 文档根 == 支头 → none，零写请求（meta 照常记同步点）
      if (staged.root === head) {
        return await finish({
          root: head,
          action: 'none',
          seq: headRev?.seq ?? 0,
          message: `nothing to push — the draft matches ${ref} v${headRev?.seq ?? 0} (${shortHash(head)})`,
          uploaded: { names: [], hashes: new Set() },
        });
      }
    }
    // 自动 origin：追加 diff 基准＝基准修订（==支头）的文档；新建 diff 基准＝来历的那一版
    const applied = await applyOrigin(originBase, originFrom);
    if (applied !== null) root = applied;
    if (head !== null && root === head) {
      // 应用 origin 后与支头相同 → 工作稿缺的只是 origin，none，零写请求
      return await finish({
        root: head,
        action: 'none',
        seq: headRev?.seq ?? 0,
        message: `nothing to push — the draft matches ${ref} v${headRev?.seq ?? 0} (${shortHash(head)})`,
        uploaded: { names: [], hashes: new Set() },
      });
    }
    const uploaded = await uploadPending();
    const message = opts.message ?? (created ? (typeof staged.document.name === 'string' ? staged.document.name : '') : 'update');
    const body: Record<string, unknown> = { document: staged.document, message, parent_hash: baseRoot };
    const res = await authedFetch(dataDir, `${instBase}/branches/${encodeURIComponent(branch)}/revisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) await failWrite(res, resBody);
    blockedBy = blockedByOf(resBody); // hub 判这一版排在被拒版本后面（2026-12-19），finish 里说清楚
    const seq = typeof resBody.seq === 'number' ? resBody.seq : (headRev?.seq ?? 0) + 1;
    // meta 与 stdout 的根以 hub 写应答里的 root_hash 为准——hub 存的是展开后的树，引用
    // 钉死的子树本地重算不可信（2026-12-30 修）；本地算的根只用于发送前的比对。应答没带
    // （旧 hub）才回落本地算的根
    const hubRoot = typeof resBody.root_hash === 'string' && resBody.root_hash !== '' ? resBody.root_hash : root;
    return await finish({ root: hubRoot, action: created ? 'create' : 'commit', seq, message, uploaded });
  } finally {
    staged.dispose();
  }
}

/** GET /api/v1/aliases 里有没有这个别名（--to <别名> 落点的归类用）。非 2xx 抛 HubApiError */
async function isMyAlias(dataDir: string, owner: string): Promise<boolean> {
  const res = await authedFetch(dataDir, '/api/v1/aliases');
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new HubApiError(res.status, typeof body.code === 'string' ? body.code : null, hubErrorMessage(res.status, body), grantedScopes(dataDir));
  const aliases = Array.isArray(body.aliases) ? (body.aliases as Record<string, unknown>[]) : [];
  return aliases.some((a) => typeof a.name === 'string' && ownerEquals(a.name, owner));
}

/** POST /api/v1/instances（新建模式）。签名落点走 authedFetchSigned（env/stored 的旧值不替人建）；
 *  E_DUPLICATE 给换名的 hint；组织查无／别名查无给「三不靠」的 hint。返回创建应答原样。 */
async function postInstance(
  dataDir: string,
  body: Record<string, unknown>,
  address: string,
  signing: Signing | undefined,
): Promise<Record<string, unknown>> {
  const send = (): Promise<ApiReply> =>
    authedFetch(dataDir, '/api/v1/instances', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const res = signing !== undefined ? await authedFetchSigned(dataDir, signing, send) : await send();
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof resBody.code === 'string' && resBody.code !== '' ? resBody.code : null;
    if (res.status === 409 || code === 'E_DUPLICATE') {
      throw new CliError(
        code ?? 'E_DUPLICATE',
        hubErrorMessage(res.status, resBody),
        EXIT.FAILED,
        undefined,
        res.status,
        `add a version instead: practi pull ${address}, or push under another name with --to`,
      );
    }
    const hintOverride =
      code === 'E_ORG_NOT_FOUND' || code === 'E_ALIAS_NOT_FOUND'
        ? neitherHint(typeof body.org === 'string' ? body.org : (typeof body.alias === 'string' ? body.alias : ''))
        : undefined;
    throw await hubFailure(res, hintOverride, grantedScopes(dataDir));
  }
  if (typeof resBody.owner !== 'string' || resBody.owner === '') {
    throw new CliError('E_HUB_ERROR', 'the hub accepted the instance but did not name its owner (hub version too old for the two-software model?)', EXIT.FAILED);
  }
  return resBody;
}
