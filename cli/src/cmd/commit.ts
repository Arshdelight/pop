import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFromDoc, exportSubtree, loadWorkspace, nodeFilePath, parseDocument, validateWorkspace, type PNode, type ParsedDocument, type Workspace } from '@arshdelight/pop-sdk';
import { appendChainCommit, chainHead, openPool, resolveRepo, saveChain, writeWorkingFile, type ChainCommit, type Repo } from '../practice.js';
import { printQualityHints, issuesToDetails } from '../quality.js';
import { shortHash } from '../render.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, fetchDirectInstance, fetchDirectRevision, grantedScopes, hubRefPath, HubApiError, normalizeHashRef, type ApiReply, type DirectInstanceView } from '../client.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { originRejectedHint } from '../cli/hub-hints.js';
import { printJson } from '../cli/output.js';
import { missingBlobsOf, stripAttachmentUrls } from './push.js';
import { cloneRefString, parseCloneRef } from './clone.js';
import { mirrorStoppedNote } from './fork.js';
import { subtreeFiles } from '../workspace.js';
import { autoOrigin, docHasOrigin } from '../origin.js';

export interface CommitOpts {
  positional: string[];
  message?: string;
  /** 改支头：工作文件的当前内容替换 head（git commit --amend 同款） */
  amend?: boolean;
  /** 远程模式：--file <path|->（必给，index.ts 把关）；- 读 stdin */
  file?: string;
  /** 远程模式：--base <hash|vN> 声明这份文档基于哪个头（先在本地比对） */
  base?: string;
  /** 远程模式：--force 用这一份文档替换整条链（之前的版本不可达） */
  force?: boolean;
  /** --no-origin：不做同名 diff，不给改过的节点写 origin（POP 3.0.0 §2.1 的 opt-out） */
  noOrigin?: boolean;
  dir?: string;
  /** 配置家（远程模式读凭据与 remote）；本地模式不用 */
  dataDir?: string;
}

/** 结果对象里的 practice 段：推过（owner 回填）后是 <owner>/<name>，没推就是裸名 */
function practiceName(chain: Repo['chain']): string {
  return chain.owner === null ? chain.name : `${chain.owner}/${chain.name}`;
}

/**
 * practi commit [-m <msg>] [--amend] [--no-origin]：快照工作文件 → 当前支新修订（本地，不碰网络）。
 * - 工作文件与 head 相同 → action "none"；说明缺省用 pop 名
 * - --amend：替换支头而非追加（git 同款）；内容相同只给 -m = 改说明
 * - 已推送的链被 amend 后与 hub 分叉，push 时对账报错，--force 覆盖
 * - 自动写 origin（POP 3.0.0 §2.1，--no-origin 关掉）：对本修订与父修订做树 diff（--amend 用
 *   被替换 head 的父修订做基准），按「同名判定、宁可少写不错写」给改了的节点写
 *   `origin: [旧节点哈希]`（见 origin.ts）；首修订不写；写入走 stderr 一行，工作文件回写成
 *   最终树（工作文件必须继续与 head 一致）。stdout 契约不变
 * 位置参数带 `<owner>/<name>`（含 `@branch`）= 不经本地文件夹直接写 hub（--file 给文档）。
 * 成功 printJson 结果对象；失败一律 throw（统一错误出口）。
 */
export async function runCommit(opts: CommitOpts): Promise<number> {
  if (opts.positional.length > 0 && opts.positional[0].includes('/')) {
    return commitRemote(opts);
  }
  const repo = resolveRepo({ dir: opts.dir, verb: 'commit' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'commit works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const chain = repo.chain;

  let text: string;
  try {
    text = fs.readFileSync(repo.filePath, 'utf8');
  } catch {
    throw new CliError(
      'E_LOCAL',
      `working file ${chain.name}.json not found in ${repo.dir} — write it first`,
      EXIT.FAILED,
      undefined,
      undefined,
      chainHead(chain) !== null ? `restore it with \`practi export ${chainHead(chain)!.slice(7, 19)}\`` : undefined,
    );
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new CliError('E_JSON', (e as Error).message, EXIT.FAILED);
  }

  const ws = openPool(repo);
  // createFromDoc 抛的 PracticeError（E_SCHEMA 等，带 hint）原样上抛——reportFatal 出 JSON
  const authored = createFromDoc(ws, doc as Record<string, unknown>);
  const authoredRoot = authored.root;

  // --amend 的 head/tip 前置检查提前——自动 origin 的 diff 基准是被替换 head 的父修订
  let amendTip: ChainCommit | null = null;
  if (opts.amend === true) {
    const head = chainHead(chain);
    const tip = chain.commits.find((c) => c.root === head);
    if (head === null || !tip) {
      throw new CliError('E_LOCAL', 'the practice has no revisions to amend', EXIT.FAILED);
    }
    amendTip = tip;
  }

  let root = authoredRoot;
  if (opts.noOrigin !== true) {
    const messageOnly = opts.amend === true && authoredRoot === amendTip!.root; // 纯说明性 amend 不动内容
    const baseRoot = opts.amend === true ? (messageOnly ? null : amendTip!.parent) : chainHead(chain);
    if (baseRoot !== null && baseRoot !== authoredRoot) {
      const pool = loadWorkspace(repo.poolDir);
      if (pool.nodes.has(baseRoot)) {
        const res = autoOrigin({ baseNodes: pool.nodes, baseRoot, newNodes: pool.nodes, newRoot: authoredRoot, persist: repo.poolDir });
        if (res.written > 0) {
          root = res.root;
          console.error(`origin written to ${res.written} node(s)`);
          // 工作文件回写成最终树：head 由此带上 origin，authored（无 origin）会一直被判 dirty
          writeWorkingFile(repo, root);
          // authored 树里被 origin 版取代的节点文件成了孤儿（不在链上、不在最终树）——
          // 只删本次 createFromDoc 落盘的、链上任何根与最终树都够不到的，池不积垃圾
          pruneAuthoredOrphans(repo, authored.created, root);
        }
      }
    }
  }

  if (opts.amend === true) {
    const tip = amendTip!;
    const oldRoot = tip.root;
    tip.root = root;
    if (opts.message !== undefined) tip.message = opts.message;
    delete tip.pushedAt;
    if (oldRoot !== root) {
      // 指向旧头的其它支随 parent 链落到存活祖先；当前支头恒等式单独落新 root
      for (const [b, r] of Object.entries(chain.branches)) {
        if (r === oldRoot && b !== chain.current) chain.branches[b] = tip.parent;
      }
      chain.branches[chain.current] = root;
    }
    saveChain(repo);
    printQualityHints(loadWorkspace(repo.poolDir), root);
    printJson({
      practice: practiceName(chain),
      branch: chain.current,
      action: 'amend',
      seq: tip.seq,
      root_hash: root,
      message: tip.message,
    });
    return 0;
  }

  if (authoredRoot === chainHead(chain) || root === chainHead(chain)) {
    printJson({
      practice: practiceName(chain),
      branch: chain.current,
      action: 'none',
      root_hash: chainHead(chain) as string,
      message: `nothing to commit — working file matches ${chain.name}@${chain.current} (${shortHash(chainHead(chain) as string)})`,
    });
    return 0;
  }
  const message = opts.message ?? (typeof (doc as { name?: unknown }).name === 'string' ? (doc as { name: string }).name : '');
  const commit = appendChainCommit(repo, root, message);
  // 子树门禁：E_* 级问题拦下（链已回滚——appendChainCommit 后重排，见下）
  const loaded = loadWorkspace(repo.poolDir);
  const mine = subtreeFiles(loaded, root);
  const issues = validateWorkspace(loaded).filter((i) => mine.has(i.file));
  if (issues.length > 0) {
    rollbackCommit(repo, commit);
    throw new CliError('E_LOCAL', 'not committed — fix the document and try again', EXIT.FAILED, issuesToDetails(issues));
  }
  printQualityHints(loaded, root);
  printJson({
    practice: practiceName(chain),
    branch: chain.current,
    action: 'commit',
    seq: commit.seq,
    root_hash: root,
    message: commit.message,
  });
  return 0;
}

/** 链回滚一格（门禁拦截时把刚追加的提交撤掉） */
function rollbackCommit(repo: Repo, commit: ChainCommit): void {
  const chain = repo.chain;
  chain.commits = chain.commits.filter((c) => c !== commit);
  chain.branches[chain.current] = commit.parent;
  saveChain(repo);
}

/**
 * 自动写 origin 的扫尾：authored（无 origin）树里被取代的节点文件成了池里的孤儿——
 * 不在任何修订根的子树上、show 的前缀解析会撞到它们、lint 的池计数也会虚高。
 * 只删**本次 createFromDoc 落盘**的哈希且链上任何根（全部修订＋支指针）与最终树都够不到的；
 * 其余一律不碰（其它支/别的修订可能引用同内容）。删除失败静默（留下也只是垃圾，不碍事）。
 */
function pruneAuthoredOrphans(repo: Repo, created: string[], finalRoot: string): void {
  if (created.length === 0) return;
  let keep: Set<string>;
  try {
    const ws = loadWorkspace(repo.poolDir);
    keep = new Set<string>();
    const collect = (rootHash: string, into: Set<string>): void => {
      const walk = (h: string): void => {
        if (into.has(h)) return;
        into.add(h);
        const n: PNode | undefined = ws.nodes.get(h);
        if (n !== undefined && n.type === 'practice') n.children.forEach((c) => walk(c.hash));
      };
      walk(rootHash);
    };
    for (const r of repo.chain.commits.map((c) => c.root)) collect(r, keep);
    for (const r of Object.values(repo.chain.branches)) if (r !== null) collect(r, keep);
    collect(finalRoot, keep);
  } catch {
    return; // 池读不了就不扫尾——宁留垃圾不可误删
  }
  for (const h of created) {
    if (keep.has(h)) continue;
    try {
      fs.rmSync(nodeFilePath(repo.poolDir, h), { force: true });
    } catch {
      // 留在池里无害
    }
  }
}

/** usage 进错误对象（reportFatal 补 "usage: practi " 前缀后与旧的 stderr 用法行同形） */
const DIRECT_USAGE =
  'commit <owner>/<name>[@branch] --file <path|-> [-m <msg>] [--base <hash|vN>] [--amend] [--force] [--no-origin]   |   practi commit [-m <msg>] [--amend] [--no-origin]   (local)';

/** parseDocument 的宽容包装：带 {hash} pin 的文档解析不了（E_DANGLING，纯导入要求自含）→
 *  null——自动 origin 宁可少写，不因此挡提交 */
function tryParseDoc(doc: unknown): ParsedDocument | null {
  try {
    return parseDocument(doc);
  } catch {
    return null;
  }
}

/** 读文档文件（- 读 stdin）+ 临时 workspace 跑与本地 commit 同一套校验。失败抛
 *  CliError/PracticeError（临时目录就地删掉）。成功返回根哈希、workspace（成功后打
 *  W 提示用）与剥好附件 url 的文档（hub 不收 url，与本地 push 同款）。E_BLOB_MISSING
 *  例外：远程模式下附件字节本就不在本地，交给 hub 判（400 缺什么补什么）。
 *  commit <ref> --file 与 new <name> --file 共用——两处必须是同一套门。 */
export function stageRemoteDoc(
  file: string
): { root: string; ws: Workspace; document: Record<string, unknown>; dispose(): void } {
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
    // createFromDoc 的 PracticeError（E_SCHEMA 等）原样上抛（临时目录由下面的 catch 收拾）
    const root = createFromDoc(ws, doc).root;
    // createFromDoc 只落盘不回填内存索引——与本地 commit 同款重载后再校验
    const loaded = loadWorkspace(tmp);
    const mine = subtreeFiles(loaded, root);
    const issues = validateWorkspace(loaded).filter((i) => mine.has(i.file) && i.code !== 'E_BLOB_MISSING');
    if (issues.length > 0) {
      throw new CliError('E_LOCAL', 'not committed — fix the document and try again', EXIT.FAILED, issuesToDetails(issues));
    }
    return {
      root,
      ws: loaded,
      document: stripAttachmentUrls(doc),
      dispose: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/**
 * practi commit <owner>/<name>[@branch] --file <path|->：不经本地文件夹直接写 hub。
 * 追加在支头之后（--base 声明父版本——force 端点不收 parent_hash，与支头不符在本地
 * 先拦，零请求退出）；--amend 经 force 端点替换支头那条（更早的版本保留，指着旧头
 * 的其他支落到旧头的 parent）；--force 用这一份文档替换整条链（之前的版本不可达）。
 */
async function commitRemote(opts: CommitOpts): Promise<number> {
  if (opts.amend === true && opts.force === true) {
    throw new UsageError('--amend and --force are mutually exclusive — amend replaces the head revision, --force replaces the whole chain', DIRECT_USAGE);
  }
  const parsed = parseCloneRef(opts.positional[0]);
  if (!parsed || parsed.owner === undefined) {
    throw new UsageError('a hub practice needs its owner — `practi commit <owner>/<name>[@branch] --file <path|->` (a bare name is ambiguous with a local commit)', DIRECT_USAGE);
  }
  if (opts.file === undefined) {
    throw new UsageError('commit with an address needs the document — pass --file <path|-> (- reads stdin)', DIRECT_USAGE);
  }
  const { owner, name } = parsed;
  const address = cloneRefString(parsed);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const base = `/api/v1/instances/${hubRefPath(owner, name, parsed.seq)}`;

  const staged = stageRemoteDoc(opts.file);
  const { root: authoredRoot, ws, dispose } = staged;
  let document = staged.document;
  let root = authoredRoot;
  try {
    const message = opts.message ?? (typeof document.name === 'string' ? document.name : '');

    // 实例视图；支不存在先建支再取（与本地 push 首推自动建支一致）
    let view: DirectInstanceView;
    try {
      view = await fetchDirectInstance(dataDir, remote, owner, name, parsed.seq, parsed.branch);
    } catch (e) {
      if (e instanceof HubApiError && e.code === 'E_INSTANCE_NOT_FOUND') {
        throw new CliError(
          e.code,
          `${address} does not exist on the hub yet`,
          EXIT.FAILED,
          undefined,
          e.status,
          `create it with \`practi new ${name} --file <path|->\``,
        );
      }
      if (!(e instanceof HubApiError && e.code === 'E_BRANCH_NOT_FOUND') || parsed.branch === undefined) throw e;
      const mk = await authedFetch(dataDir, `${base}/branches`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: parsed.branch }),
      });
      if (!mk.ok) throw await hubFailure(mk, undefined, grantedScopes(dataDir));
      view = await fetchDirectInstance(dataDir, remote, owner, name, parsed.seq, parsed.branch);
    }
    const branch = view.branch;
    const ref = `${address}@${branch}`;
    const head = view.branch_head_hash;
    const headRev = head !== null ? view.revisions.find((r) => r.root_hash === head) ?? null : null;

    // --base 解析（vN 按 seq；哈希全形或前缀）；找不到零写请求退出
    let baseRoot: string | null = null;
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
      baseRoot = rev.root_hash;
      // 本地先比一次：--base 与当前支头不符直接拒绝，不发任何写请求
      if (baseRoot !== head) {
        throw new CliError(
          'E_LOCAL',
          `--base ${opts.base} resolves to v${rev.seq} (${shortHash(baseRoot)}) but the head of ${ref} is ` +
            (head === null ? 'empty' : `v${headRev?.seq} (${shortHash(head)})`),
          EXIT.FAILED,
          undefined,
          undefined,
          `read the latest with \`practi show ${ref} --doc\` and redo your edit on it`,
        );
      }
    }

    // 文档的根与支头相同 → nothing to commit，零写请求
    if (authoredRoot === head) {
      printJson({
        practice: address,
        branch,
        action: 'none',
        root_hash: authoredRoot,
        message: `nothing to commit — the document matches ${ref} v${headRev?.seq ?? 0} (${shortHash(authoredRoot)})`,
      });
      return 0;
    }

    // 自动写 origin（POP 3.0.0，与本地 commit 同一套规则，origin.ts）：diff 基准＝父修订——
    // 追加是支头（--base 已本地核对等于支头），--amend 是被替换 head 的父修订；--force 替换
    // 整条链（parent=null）不写；纯说明性 amend（文档就是支头）不动内容。基准文档取不到或
    // 解析不了（旧版 hub、带 {hash} pin 的文档纯导入解析不了）→ 宁可少写，不写 origin、
    // stderr 一行说明，提交照常
    if (opts.noOrigin !== true && opts.force !== true) {
      const messageOnly = opts.amend === true && authoredRoot === head;
      const baseHash = opts.amend === true ? (messageOnly ? null : headRev?.parent_hash ?? null) : head;
      if (baseHash !== null && baseHash !== authoredRoot) {
        const skipOrigin = (): void => console.error('origin skipped: base document unavailable');
        try {
          const baseDoc = await fetchDirectRevision(dataDir, remote, owner, name, parsed.seq, baseHash);
          const baseParsed = tryParseDoc(baseDoc.document);
          const newParsed = tryParseDoc(document);
          if (baseParsed !== null && newParsed !== null) {
            const res = autoOrigin({ baseNodes: baseParsed.nodeHashes, baseRoot: baseParsed.rootHash, newNodes: newParsed.nodeHashes, newRoot: newParsed.rootHash });
            if (res.written > 0 && res.root !== head) {
              root = res.root;
              document = exportSubtree(res.nodes.get(res.root)!, res.nodes);
              console.error(`origin written to ${res.written} node(s)`);
            }
          } else {
            skipOrigin();
          }
        } catch {
          skipOrigin();
        }
      }
    }

    // 应用 origin 后与支头相同 → 工作文件缺的只是 origin，nothing to commit，零写请求
    if (root === head) {
      printJson({
        practice: address,
        branch,
        action: 'none',
        root_hash: head,
        message: `nothing to commit — the document matches ${ref} v${headRev?.seq ?? 0} (${shortHash(head)})`,
      });
      return 0;
    }

    // hub 写应答的非 2xx → 统一抛错（409 E_HEAD_MOVED → 先 show 再重做；
    // E_BLOB_MISSING → 列缺失哈希给 blob add；其余 hubFailure）
    const failWrite = async (res: ApiReply, body: Record<string, unknown>): Promise<never> => {
      if (res.status === 409 && body.code === 'E_HEAD_MOVED') {
        throw new CliError(
          'E_HEAD_MOVED',
          `the head of ${ref} moved after this document was prepared`,
          EXIT.FAILED,
          undefined,
          res.status,
          `read the latest with \`practi show ${ref} --doc\` and redo your edit on it`,
        );
      }
      const missing = missingBlobsOf(body);
      if (missing !== null) {
        throw new CliError(
          'E_BLOB_MISSING',
          'the hub is missing attachment bytes for this document',
          EXIT.FAILED,
          missing.map((h) => ({ code: 'E_BLOB_MISSING', message: h })),
          res.status,
          `upload each one with \`practi blob add ${address} <file-or-url>\`, then commit again`,
        );
      }
      throw await hubFailure(res, originRejectedHint(body, document), grantedScopes(dataDir));
    };

    if (opts.amend === true) {
      if (head === null || headRev === null) {
        throw new CliError('E_LOCAL', `${ref} has no revisions to amend`, EXIT.FAILED);
      }
      const newMessage = opts.message ?? headRev.message;
      // 新链 = 目标支自己的旧版本（支头除外）+ 其他支的历史，按 root 去重；指着旧头的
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
        const bv = await fetchDirectInstance(dataDir, remote, owner, name, parsed.seq, b.name);
        addHistory(bv.revisions);
        branchTable[b.name] = b.head_hash === head ? headRev.parent_hash : b.head_hash;
      }
      // 复查支头：准备期间被别人动过就中止（防止替换掉别人刚推的版本），零写请求
      const recheck = await fetchDirectInstance(dataDir, remote, owner, name, parsed.seq, branch);
      if (recheck.branch_head_hash !== head) {
        throw new CliError(
          'E_LOCAL',
          `the head of ${ref} moved while this document was being prepared (now ` +
            (recheck.branch_head_hash === null ? 'empty' : shortHash(recheck.branch_head_hash)) +
            ')',
          EXIT.FAILED,
          undefined,
          undefined,
          `re-read it with \`practi show ${ref} --doc\` and try again`,
        );
      }
      const res = await authedFetch(dataDir, `${base}/branches/${encodeURIComponent(branch)}/revisions?force=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commits, documents: [{ root_hash: root, document }], branches: branchTable }),
      });
      const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) await failWrite(res, resBody);
      printQualityHints(ws, root);
      emitCommitResult(address, branch, 'amend', headRev.seq, root, newMessage, view.fork);
      return 0;
    }

    if (opts.force === true) {
      // 只留新版：commits 一条（parent=null），支表只留目标支
      const res = await authedFetch(dataDir, `${base}/branches/${encodeURIComponent(branch)}/revisions?force=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commits: [{ root_hash: root, parent_hash: null, message }],
          documents: [{ root_hash: root, document }],
          branches: { [branch]: root },
        }),
      });
      const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) await failWrite(res, resBody);
      const dropped = typeof resBody.dropped === 'number' ? resBody.dropped : 0;
      printQualityHints(ws, root);
      emitCommitResult(address, branch, 'commit', 1, root, message, view.fork, head !== null ? { dropped } : {});
      return 0;
    }

    // 默认（追加）：只有给了 --base 才带 parent_hash
    const body: Record<string, unknown> = { document, message };
    if (baseRoot !== null) body.parent_hash = baseRoot;
    const res = await authedFetch(dataDir, `${base}/branches/${encodeURIComponent(branch)}/revisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) await failWrite(res, resBody);
    const seq = typeof resBody.seq === 'number' ? resBody.seq : (headRev?.seq ?? 0) + 1;
    printQualityHints(ws, root);
    emitCommitResult(address, branch, 'commit', seq, root, message, view.fork);
    return 0;
  } finally {
    dispose();
  }
}

/** 远程 commit/amend/force 成功后的结果对象（契约第四节）：镜像退租的提示进 warnings */
function emitCommitResult(
  address: string,
  branch: string,
  action: 'commit' | 'amend',
  seq: number,
  rootHash: string,
  message: string,
  fork: Parameters<typeof mirrorStoppedNote>[0],
  extra: Record<string, unknown> = {},
): void {
  const mirrorNote = mirrorStoppedNote(fork, address);
  printJson({
    practice: address,
    branch,
    action,
    seq,
    root_hash: rootHash,
    message,
    ...extra,
    ...(mirrorNote !== null ? { warnings: [mirrorNote] } : {}),
  });
}
