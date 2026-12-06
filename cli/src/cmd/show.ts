import {
  PracticeError,
  aggregateView,
  exportSubtree,
  parseDocument,
  resolveNodeRef,
  type PNode,
} from '@arshdelight/pop-sdk';
import { openPool, resolveRepo } from '../practice.js';
import { shortHash } from '../render.js';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hubUrl } from '../cli/hub.js';
import { fetchDirectInstance, fetchDirectRevision, normalizeHashRef } from '../client.js';
import { parseCloneRef } from './clone.js';

export interface ShowOpts {
  dir?: string;
  hash: string;
  doc: boolean;
  /** --rev <hash|vN>：只对 hub 地址有意义（本地哈希前缀解析走 resolveNodeRef） */
  rev?: string;
  /** 配置家（远程模式读凭据与 remote）；本地模式不用 */
  dataDir?: string;
}

/** Inspect one node: the StandardView (default), --doc for the document form.
 *
 * 地址带 `<owner>/<name>`（含 `@branch`）= 直接读 hub，不经过本地文件夹；不带 `/`
 * = 本地哈希（前缀 OK）。
 *
 * 哈希纪律：本地索引本身即验证（loadWorkspace 重算每个节点，名实不符的 E_NODE_CORRUPT
 * 不进索引）——show 在「没找到」时先翻损坏记录，把「找到但哈希不正确」和「从未存在」
 * 分开说话。远程同纪律：hub 回来的文档先 parseDocument 验根，名实不符拒绝渲染。 */
export async function runShow(opts: ShowOpts): Promise<number> {
  if (opts.hash.includes('/')) return showRemote(opts);
  const repo = resolveRepo({ dir: opts.dir, verb: 'show' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'show works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ws = openPool(repo);
  let hash: string;
  try {
    hash = resolveNodeRef(ws, opts.hash);
  } catch (e) {
    if (!(e instanceof PracticeError) || e.code !== 'E_NOT_FOUND') throw e;
    const hex = opts.hash.replace(/^sha256:/i, '').toLowerCase();
    const corrupt = ws.parseIssues.find(
      (i) => i.code === 'E_NODE_CORRUPT' && i.file.endsWith(`${hex}.md`)
    );
    if (corrupt) {
      throw new CliError('E_NODE_CORRUPT', `the node file exists locally, but ${corrupt.message}`, EXIT.FAILED, undefined, undefined, corrupt.hint);
    }
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new CliError('E_NOT_FOUND', `node "${opts.hash}" is not in the local workspace (prefixes resolve only locally)`, EXIT.FAILED);
    }
    throw new CliError('E_NOT_FOUND', `node "${opts.hash}" is not in the local workspace`, EXIT.FAILED);
  }
  // --doc：文档形态（作者侧往返通道），本地与远程同一出口
  if (opts.doc) {
    printJson(exportSubtree(ws.nodes.get(hash)!, ws.nodes));
    return 0;
  }
  return printNodeView(hash, ws.nodes);
}

/** practi show <owner>/<name>[@branch] [--rev <hash|vN>] [--doc]：直读 hub。
 *  取实例视图定位支头（或 --rev 指定的版本），再取 …/revisions/{hash}；文档先验根
 *  （parseDocument 的根必须等于请求的哈希）才渲染——渲染走纯函数，不落 workspace。 */
async function showRemote(opts: ShowOpts): Promise<number> {
  const parsed = parseCloneRef(opts.hash);
  if (!parsed || parsed.owner === undefined) {
    throw new UsageError(
      'a hub practice needs its owner — `practi show <owner>/<name>[@branch]` (a bare name is ambiguous with a local hash)',
      'show <owner>/<name>[@branch] [--rev <hash|vN>] [--json] [--doc]   |   practi show <hash>   (local)',
    );
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const view = await fetchDirectInstance(dataDir, remote, parsed.owner, parsed.name, parsed.seq, parsed.branch);

  // 定位要显示的修订：--rev（vN / 完整哈希 / 前缀）或支头
  let hash: string | null = null;
  let rev: { seq: number; root_hash: string; parent_hash: string | null; message: string; created_at: string; status: string } | null = null;
  if (opts.rev !== undefined) {
    const vm = /^v(\d+)$/i.exec(opts.rev.trim());
    if (vm) {
      const seq = Number(vm[1]);
      rev = view.revisions.find((r) => r.seq === seq) ?? null;
      if (rev === null) {
        throw new CliError('E_LOCAL', `no revision v${seq} on ${parsed.owner}/${parsed.name}@${view.branch} (this branch has ${view.revisions.length})`, EXIT.FAILED);
      }
      hash = rev.root_hash;
    } else {
      const full = normalizeHashRef(opts.rev);
      if (full !== null) {
        // 完整哈希直接取：在不在支的可见列表里由 hub 说了算（非 owner 的列表只有已公开版本）
        hash = full;
        rev = view.revisions.find((r) => r.root_hash === full) ?? null;
      } else {
        const hex = opts.rev.replace(/^sha256:/i, '').toLowerCase();
        const hits = view.revisions.filter((r) => r.root_hash.startsWith(`sha256:${hex}`));
        if (hits.length > 1) {
          throw new CliError('E_LOCAL', `--rev ${opts.rev} is ambiguous — ${hits.length} revisions share this prefix (give more characters)`, EXIT.FAILED);
        }
        rev = hits[0] ?? null;
        if (rev === null) {
          throw new CliError('E_LOCAL', `no revision matching "${opts.rev}" on ${parsed.owner}/${parsed.name}@${view.branch}`, EXIT.FAILED);
        }
        hash = rev.root_hash;
      }
    }
  } else {
    hash = view.branch_head_hash;
    if (hash === null) {
      throw new CliError('E_LOCAL', `${parsed.owner}/${parsed.name}@${view.branch} has no revisions yet`, EXIT.FAILED);
    }
    rev = view.revisions.find((r) => r.root_hash === hash) ?? null;
  }

  const fetched = await fetchDirectRevision(dataDir, remote, parsed.owner, parsed.name, parsed.seq, hash, { withSource: true });
  const doc = parseDocument(fetched.document);
  if (doc.rootHash !== hash) {
    // hub 回来的文档名实不符：数据完整性问题，拒绝渲染（算 hub 的应答不可用，不是本地状态问题）
    throw new CliError('E_HUB_ERROR', `${hash} — hash mismatch: the document the hub returned hashes to ${doc.rootHash} (refusing to render)`, EXIT.FAILED);
  }

  if (opts.doc) {
    // 支头给提交基准（写入门的 --base vN），旧版说明它不是头；不在可见列表里的版本
    // 不知道是不是头，不打提示——stdout 保持纯 JSON
    if (rev !== null) {
      if (hash === view.branch_head_hash) {
        hint(`note: this is v${rev.seq}, the branch head (${shortHash(hash)}) — when committing on top of it, pass --base v${rev.seq}`);
      } else {
        hint(`note: this is v${rev.seq}, not the branch head (head: v${view.revisions[0]?.seq})`);
      }
    }
    printJson(exportSubtree(doc.root, doc.nodeHashes));
    return 0;
  }
  // 出处（hub 的 source 登记）原样并入视图对象；没有就 null
  return printNodeView(hash, doc.nodeHashes, { source: fetched.source });
}

/** 本地与远程共用的机器视图出口：aggregateView 的 full StandardView，stdout 只此一个
 *  JSON 值。extra 只由远程模式给（出处 source）。缺失的引用不再「视图＋报错＋退出 1」
 *  ——退出 1 的错误对象，details 逐缺失哈希一项，带上是哪个父节点引用的它（agent 才知道去哪修）。 */
function printNodeView(hash: string, nodes: Map<string, PNode>, extra?: Record<string, unknown>): number {
  // full：机器视图带每步正文，AI 一次读全免逐哈希往返
  const view = aggregateView(hash, nodes, { full: true });
  if (view.missing !== undefined) {
    const message = `${view.missing.length} referenced node(s) absent from this workspace`;
    throw new CliError(
      'E_MISSING',
      message,
      EXIT.FAILED,
      view.missing.map((m) => ({
        code: 'E_MISSING',
        message,
        hash: m.hash,
        parent_hash: m.parentHash,
        parent_name: m.parentName,
      })),
    );
  }
  printJson(extra !== undefined ? { ...view, ...extra } : view);
  return 0;
}
