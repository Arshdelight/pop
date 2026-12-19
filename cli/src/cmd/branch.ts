import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, fetchDirectInstance, fetchMyUsername, grantedScopes, hubRefPath, normalizeHashRef, requireIdentity, type DirectInstanceView } from '../client.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

/**
 * practi branch（practi 1.0 第 3b 步，规格 10.4）：直接操作 hub 上实例的分支——
 * 不带支名＝列清单（默认支排第一，seq 与版本数逐支取视图），带支名＝建支（起点：--from 优先；
 * ref 带 @branch 时落那一条的支头；都没有落默认支头；--from vN 在实例各支的历史里找编号），
 * -d＝删支（默认支不可删）。
 * 建支／删支前的可写预检（10.2 第 9 条）：hub 对「可读不可写」的写请求回 404
 * E_INSTANCE_NOT_FOUND（requireOwnedInstance，与不存在同口径）——本地先判退出 3，
 * 零写请求。失败一律 throw（统一错误出口）。
 */

export interface BranchOpts {
  dataDir?: string;
  /** 位置参数：<ref> [支名] */
  positional: string[];
  /** --from <哈希|vN>：建支的起点（缺省＝默认支头） */
  from?: string;
  /** -d：删支 */
  delete?: boolean;
}

const BRANCH_USAGE = 'branch <ref>   |   practi branch <ref> <name> [--from <hash|vN>]   |   practi branch -d <ref> <name>';

/** 10.2 第 9 条的可写预检（建支与删支共用一份）：view.writable === false → 本地 E_FORBIDDEN 退出 3 */
function writableError(view: DirectInstanceView): CliError {
  return new CliError(
    'E_FORBIDDEN',
    `creating or deleting branches needs write access — ${view.ref} is not yours to write`,
    EXIT.FORBIDDEN,
    undefined,
    undefined,
    `fork it and push to your own copy (practi fork ${view.ref}), or ask the owner to add you as an editor (practi collaborator invite ${view.ref} <account> --role editor)`,
  );
}

export async function runBranch(opts: BranchOpts): Promise<number> {
  const [rawRef, rawName] = opts.positional;
  if (parseCloneRef(rawRef ?? '') === null) {
    throw new UsageError(`branch takes a practice address — <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own, got "${rawRef ?? ''}"`, BRANCH_USAGE);
  }
  const parsed = parseCloneRef(rawRef!)!;
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();

  /* ── 删支（-d）：DELETE …/branches/<支> ── */
  if (opts.delete === true) {
    if (rawName === undefined || rawName === '') {
      throw new UsageError('-d takes the branch to delete: practi branch -d <ref> <name>', BRANCH_USAGE);
    }
    requireIdentity(dataDir); // 写命令先验登录：读视图没登录会降级成匿名，删支不行
    const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
    const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq);
    if (view.writable === false) throw writableError(view);
    const res = await authedFetch(
      dataDir,
      `/api/v1/instances/${hubRefPath(view.owner.account, view.name, parsed.seq)}/branches/${encodeURIComponent(rawName)}`,
      { method: 'DELETE' },
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw await hubFailure(
        res,
        body.code === 'E_DEFAULT_BRANCH'
          ? 'the default branch stays — move the practice to another head with practi history reset'
          : undefined,
        grantedScopes(dataDir),
      );
    }
    printJson({ practice: view.ref, branch: rawName, deleted: true });
    return 0;
  }

  /* ── 清单：逐支取视图拿 seq 与版本数 ── */
  if (rawName === undefined) {
    const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
    const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq);
    const branches = [];
    for (const b of view.branches) {
      const bv = await fetchDirectInstance(dataDir, remote, view.owner.account, view.name, parsed.seq, b.name);
      branches.push({
        name: b.name,
        head_hash: b.head_hash,
        is_default: b.is_default,
        seq: bv.revisions[0]?.seq ?? null, // 支头那条的编号（空支 null）
        revisions: bv.revisions.length,
      });
    }
    branches.sort((a, b) => Number(b.is_default) - Number(a.is_default)); // 默认支排第一，其余按 hub 给的顺序
    printJson({ practice: view.ref, branches });
    return 0;
  }

  /* ── 建支：POST …/branches { name, from_hash? } ── */
  requireIdentity(dataDir); // 写命令先验登录：读视图没登录会降级成匿名，建支不行
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq);
  if (view.writable === false) throw writableError(view);
  let fromHash: string | undefined;
  if (opts.from === undefined && parsed.branch !== undefined && parsed.branch !== view.branch) {
    // `branch tea@dev exp`＝从 dev 的支头分出（--from 优先；指的就是默认支时与缺省同义）
    const start = view.branches.find((b) => b.name === parsed.branch);
    if (start === undefined) {
      throw new CliError(
        'E_BRANCH_NOT_FOUND',
        `no branch named "${parsed.branch}" on ${view.ref}`,
        EXIT.FAILED,
        undefined,
        undefined,
        `list them with practi branch ${view.ref}`,
      );
    }
    if (start.head_hash === null) {
      throw new CliError(
        'E_NOT_FOUND',
        `branch "${parsed.branch}" of ${view.ref} has no versions yet — a new branch starts from an existing version`,
        EXIT.FAILED,
        undefined,
        undefined,
        `pick a starting version with --from, or list the branches with practi branch ${view.ref}`,
      );
    }
    fromHash = start.head_hash;
  }
  if (opts.from !== undefined) {
    const vm = /^v(\d+)$/i.exec(opts.from.trim());
    if (vm !== null) {
      const seqNum = Number(vm[1]);
      // vN 在实例**各支**的历史里找编号（seq 是实例内编号，跨支唯一）
      for (const b of view.branches) {
        const bv = await fetchDirectInstance(dataDir, remote, view.owner.account, view.name, parsed.seq, b.name);
        const hit = bv.revisions.find((r) => r.seq === seqNum);
        if (hit !== undefined) {
          fromHash = hit.root_hash;
          break;
        }
      }
      if (fromHash === undefined) {
        throw new CliError(
          'E_NOT_FOUND',
          `v${seqNum} is not in the history of ${view.ref} (any branch)`,
          EXIT.FAILED,
          undefined,
          undefined,
          `list the branches with practi branch ${view.ref}, then check one with practi log ${view.ref}@<branch>`,
        );
      }
    } else {
      const full = normalizeHashRef(opts.from.trim());
      if (full === null) {
        throw new UsageError(`--from takes a full hash or v<N> — got "${opts.from}"`, BRANCH_USAGE);
      }
      fromHash = full; // 是否已登记由 hub 判（404 E_NOT_FOUND）
    }
  }
  const res = await authedFetch(
    dataDir,
    `/api/v1/instances/${hubRefPath(view.owner.account, view.name, parsed.seq)}/branches`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: rawName, ...(fromHash !== undefined ? { from_hash: fromHash } : {}) }),
    },
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw await hubFailure(
      res,
      body.code === 'E_DUPLICATE' ? `list them with practi branch ${view.ref}` : undefined,
      grantedScopes(dataDir),
    );
  }
  printJson({
    practice: view.ref,
    branch: rawName,
    head_hash: typeof body.head_hash === 'string' ? body.head_hash : null,
    created: true,
  });
  return 0;
}
