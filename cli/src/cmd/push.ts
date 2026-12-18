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
  grantedScopes,
  hubRefPath,
  normalizeHashRef,
  HubApiError,
  type ApiReply,
  type DirectInstanceView,
} from '../client.js';
import { CliError, EXIT, hubErrorMessage, hubFailure, UsageError } from '../cli/errors.js';
import { originRejectedHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { printQualityHints } from '../quality.js';
import { shortHash } from '../render.js';
import { autoOrigin } from '../origin.js';
import { resolveSigning, type Signing } from '../signature.js';
import { assertOrgLanding } from '../org.js';
import { parseCloneRef } from '../ref.js';
import {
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
  dataDir?: string;
}

const PUSH_USAGE = 'push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--no-origin] [-m <msg>]';

/** hub E_BLOB_MISSING 应答里的缺失 hash 列表（body.missing；非该错误/无数组 → null）。
 *  push 与直写 commit（cmd/commit.ts，第 2 步退役）共用 */
export function missingBlobsOf(body: Record<string, unknown>): string[] | null {
  if (body.code !== 'E_BLOB_MISSING' || !Array.isArray(body.missing)) return null;
  const hashes = body.missing.filter((h): h is string => typeof h === 'string' && h !== '');
  return hashes.length > 0 ? hashes : null;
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
 * practi push <稿名> [--to …] [--base …] [--amend] [--force] [--no-origin] [-m <msg>]
 * （practi 1.0，规格 2.6）：把一份工作稿推上 hub。预检（preflight，与 lint 共用）→ 定落点
 * （--to / meta.source / 新建）→ 实例视图（不在场按 --to 新建，支不在场隐式建支）→ 基准解析
 * （--base 优先，否则 meta.base，都没有是用法错；基准≠支头本地拒 E_HEAD_MOVED）→ 自动 origin
 * （diff 在两份展开文档上做，origin 回填到作者文档的内联节点）→ 待传附件逐个 PUT → 写
 * （追加 / 新建 / --amend / --force）。成功后把实际上传的那份写回工作稿并更新 meta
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
  const remote = hubUrl();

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
              ? `it may have been renamed — find it with practi ls me, or push as a new practice: practi push ${name} --to <your-account>/${name}`
              : `check the address (anonymous/<name>/<seq>), or push under your account: practi push ${name}`,
          );
        }
        if (landing.addressed && opts.to === undefined) {
          // 没给 --to、地址来自 meta.source——实例不在场按「可能改名」报错（规格 2.6 第 3 步）
          const me = await fetchMyUsername(dataDir, remote).catch(() => null);
          throw new CliError(
            e.code,
            `${landing.owner}/${landing.name} does not exist on the hub (or is not readable)`,
            EXIT.FAILED,
            undefined,
            e.status,
            `it may have been renamed — find it with practi ls me, or push as a new practice: practi push ${name} --to ${me ?? '<your-account>'}/${name}`,
          );
        }
        if (opts.amend === true || opts.force === true) {
          throw new UsageError(`--${opts.amend === true ? 'amend' : 'force'} needs an existing practice — ${landing.owner}/${landing.name} does not exist on the hub yet`, PUSH_USAGE);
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
        const targetBranch = landing.branch ?? 'main';
        if (targetBranch !== 'main') {
          // 新实例上没有任何已登记版本——建支不带 from_hash
          const mk = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(landing.owner, landing.name)}/branches`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: targetBranch }),
          });
          if (!mk.ok) throw await hubFailure(mk, undefined, grantedScopes(dataDir));
        }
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

    let root = staged.root;
    // document 是 staged.document 本体（origin 回填原地改写它，引用保持引用）

    /* ── 自动 origin（第 5 步）：追加以基准文档、amend 以被替换那版的父文档做 diff ── */
    const applyOrigin = async (baseHash: string | null): Promise<string | null> => {
      if (opts.noOrigin === true || baseHash === null || baseHash === staged.root) return null;
      const skip = (): null => {
        hint('origin skipped: base document unavailable');
        return null;
      };
      try {
        const baseRev = await fetchDirectRevision(dataDir, remote, owner, instName, landing.seq, baseHash);
        const baseParsed = tryParseDoc(baseRev.document);
        const newParsed = tryParseDoc(staged.expanded);
        if (baseParsed === null || newParsed === null) return skip();
        const result = autoOrigin({
          baseNodes: baseParsed.nodeHashes,
          baseRoot: baseParsed.rootHash,
          newNodes: newParsed.nodeHashes,
          newRoot: newParsed.rootHash,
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
      if (
        meta.source !== null &&
        meta.source.kind === 'instance' &&
        ownerEquals(meta.source.owner, owner) &&
        meta.source.name === instName &&
        meta.base !== null
      ) {
        return meta.base.root_hash;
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
          `or start a new branch (practi push ${name} --to ${ref}@<new-branch>)`,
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
      throw await hubFailure(res, originRejectedHint(body, staged.document), grantedScopes(dataDir));
    };

    /* ── 成功后（第 8、9 步）：写回工作稿、更新 meta、stdout ── */
    const finish = (args: {
      root: string;
      action: 'create' | 'commit' | 'amend' | 'force' | 'none';
      seq: number;
      message: string;
      uploaded: { names: string[]; hashes: Set<string> };
      extra?: Record<string, unknown>;
    }): number => {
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
      if (args.action !== 'none') printQualityHints(staged.ws, args.root);
      if (created) hint(`invisible to others — request publication with: practi visibility ${owner}/${instName} public`);
      printJson({
        practice: `${owner}/${instName}`,
        branch,
        action: args.action,
        ...(args.action !== 'none' ? { seq: args.seq } : {}),
        root_hash: args.root,
        message: args.message,
        ...(args.uploaded.names.length > 0 ? { uploaded_blobs: args.uploaded.names } : {}),
        ...(args.extra ?? {}),
      });
      return 0;
    };

    /* ── --amend：经 force 端点替换支头那条（更早的版本保留） ── */
    if (opts.amend === true) {
      if (head === null || headRev === null) {
        throw new CliError('E_LOCAL', `${ref} has no revisions to amend`, EXIT.FAILED);
      }
      const newMessage = opts.message ?? headRev.message;
      // diff 基准＝被替换那版的父文档；纯说明性 amend（文档就是支头）不动内容
      const applied = await applyOrigin(staged.root === head ? null : headRev.parent_hash);
      if (applied !== null) root = applied;
      const uploaded = await uploadPending();
      // 新链＝目标支自己的旧版本（支头除外）＋其他支的历史，按 root 去重；指着旧头的
      // 其他支落到旧头的 parent。documents 只带新文档——其余的 hub 都已有
      const commits: { root_hash: string; parent_hash: string | null; message: string }[] = [
        { root_hash: root, parent_hash: headRev.parent_hash, message: newMessage },
      ];
      const seen = new Set<string>([head]);
      const addHistory = (revs: DirectInstanceView['revisions']): void => {
        for (const r of revs) {
          if (seen.has(r.root_hash)) continue;
          seen.add(r.root_hash);
          commits.push({ root_hash: r.root_hash, parent_hash: r.parent_hash, message: r.message });
        }
      };
      addHistory(view.revisions);
      const branchTable: Record<string, string | null> = { [branch]: root };
      for (const b of view.branches) {
        if (b.name === branch) continue;
        const bv = await fetchDirectInstance(dataDir, remote, owner, instName, landing.seq, b.name);
        addHistory(bv.revisions);
        branchTable[b.name] = b.head_hash === head ? headRev.parent_hash : b.head_hash;
      }
      // 复查支头：准备期间被别人动过就中止（防止替换掉别人刚推的版本），零写请求
      const recheck = await fetchDirectInstance(dataDir, remote, owner, instName, landing.seq, branch);
      if (recheck.branch_head_hash !== head) {
        throw new CliError(
          'E_LOCAL',
          `the head of ${ref} moved while this document was being prepared (now ${recheck.branch_head_hash === null ? 'empty' : shortHash(recheck.branch_head_hash)})`,
          EXIT.FAILED,
          undefined,
          undefined,
          `re-read it with practi show ${ref} --doc and try again`,
        );
      }
      const res = await authedFetch(dataDir, `${instBase}/branches/${encodeURIComponent(branch)}/revisions?force=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commits, documents: [{ root_hash: root, document: staged.document }], branches: branchTable }),
      });
      const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) await failWrite(res, resBody);
      return finish({ root, action: 'amend', seq: headRev.seq, message: newMessage, uploaded });
    }

    /* ── --force：这一份文档替换整条支链（之前的版本不可达） ── */
    if (opts.force === true) {
      const message = opts.message ?? (typeof staged.document.name === 'string' ? staged.document.name : '');
      const uploaded = await uploadPending();
      const res = await authedFetch(dataDir, `${instBase}/branches/${encodeURIComponent(branch)}/revisions?force=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commits: [{ root_hash: staged.root, parent_hash: null, message }],
          documents: [{ root_hash: staged.root, document: staged.document }],
          branches: { [branch]: staged.root },
        }),
      });
      const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) await failWrite(res, resBody);
      const dropped = typeof resBody.dropped === 'number' ? { dropped: resBody.dropped } : {};
      return finish({ root: staged.root, action: 'force', seq: 1, message, uploaded, extra: dropped });
    }

    /* ── 追加／新建首版（第 4 步起） ── */
    let baseRoot: string | null;
    if (head === null) {
      // 空支（新建实例的 main／隐式建的支）：没有可声明的基准，文档就是第一版
      if (opts.base !== undefined) {
        throw new CliError('E_LOCAL', `--base ${opts.base} is not in the history of ${ref} (this branch has no revisions)`, EXIT.FAILED);
      }
      baseRoot = null;
    } else {
      baseRoot = resolveBase();
      if (baseRoot !== head) {
        throw await headMovedError(
          `this draft is based on ${shortHash(baseRoot)} but the head of ${ref} is v${headRev?.seq} (${shortHash(head)})`,
        );
      }
      // 文档根 == 支头 → none，零写请求（meta 照常记同步点）
      if (staged.root === head) {
        return finish({
          root: head,
          action: 'none',
          seq: headRev?.seq ?? 0,
          message: `nothing to push — the draft matches ${ref} v${headRev?.seq ?? 0} (${shortHash(head)})`,
          uploaded: { names: [], hashes: new Set() },
        });
      }
    }
    // 自动 origin：diff 基准＝基准修订（==支头）的文档
    const applied = await applyOrigin(baseRoot);
    if (applied !== null) root = applied;
    if (head !== null && root === head) {
      // 应用 origin 后与支头相同 → 工作稿缺的只是 origin，none，零写请求
      return finish({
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
    const seq = typeof resBody.seq === 'number' ? resBody.seq : (headRev?.seq ?? 0) + 1;
    return finish({ root, action: created ? 'create' : 'commit', seq, message, uploaded });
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
