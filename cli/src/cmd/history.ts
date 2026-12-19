import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { fetchDirectInstance, fetchMyUsername, normalizeHashRef, requireIdentity } from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';
import { planRewrite, sendRewrite, type CommitRow, type RewriteTarget } from '../rewrite.js';

/**
 * practi history <reword|squash|drop|reset> <ref> <seq>（practi 1.0 第 3b 步，规格 10.3）：
 * 直接改 hub 上实例的历史——主人或组织管理员才行（planRewrite 的 manageable 预检，
 * 退出 3）。做法照 10.2：取目标支的链 → 在客户端按操作改这份列表 → planRewrite 拼出
 * **整实例**的新链与支表（别的支够得着的版本一律留下）→ sendRewrite（documents 恒为
 * 空数组：改写只动提交行，所有根都已在 hub 上）。--dry-run 只算不发。
 * 失败一律 throw（统一错误出口）；输出契约：stdout 恰好一个 JSON 值。
 */

export type HistoryAction = 'reword' | 'squash' | 'drop' | 'reset';

export interface HistoryOpts {
  dataDir?: string;
  /** 位置参数：[动作, <ref>, <seq>] */
  positional: string[];
  /** -m <msg>：reword 必给（新说明）；squash 可给（替换合并后的说明） */
  message?: string;
  /** --dry-run：只输出改写后的链，不发请求 */
  dryRun?: boolean;
}

const HISTORY_USAGE =
  'history <reword|squash|drop|reset> <ref> <seq> [-m <msg>] [--dry-run]   (ref: <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own)';

/** 操作后的目标支链与动作专用的用法检查（10.3；i＝目标条在链里的下标，新的在先） */
function transformChain(action: HistoryAction, chain: (CommitRow & { seq: number })[], idx: number, message: string | undefined): CommitRow[] {
  switch (action) {
    case 'reword': {
      // 说明换掉，链不动（root/parent 原样）
      return chain.map((c, i) => (i === idx ? { root_hash: c.root_hash, parent_hash: c.parent_hash, message: message! } : { ...c }));
    }
    case 'squash': {
      // 并进后继（更新那条）：后继的 parent 改成它的 parent、说明取它的，它自己出链
      const merged = chain.slice();
      const target = merged[idx]!;
      merged[idx - 1] = {
        root_hash: merged[idx - 1]!.root_hash,
        parent_hash: target.parent_hash,
        message: message ?? target.message,
        seq: merged[idx - 1]!.seq, // 后继的 root 不变——seq 同样照旧（发送前会重排，行带 seq 只是 transform 的入参形状）
      };
      return merged.filter((_, i) => i !== idx);
    }
    case 'drop': {
      // 它出链；有后继时后继的 parent 接到它的 parent 上
      const kept = chain.filter((_, i) => i !== idx).map((c) => ({ ...c }));
      if (idx > 0) kept[idx - 1]!.parent_hash = chain[idx]!.parent_hash;
      return kept;
    }
    case 'reset': {
      // 支头移到第 seq 条：之后的版本不可达（slice 保住链的线性）
      return chain.slice(idx).map((c) => ({ ...c }));
    }
  }
}

/**
 * practi history：改 hub 上一条支的历史。四种操作共用一条路——取目标支视图定目标条 →
 * 客户端改链（用法错就地拦，零请求）→ planRewrite（整实例改写计划；权限与断链都在
 * 这里本地拦）→ dry-run 直接输出 plan，否则 sendRewrite 后重取目标支视图取实际编号。
 */
export async function runHistory(opts: HistoryOpts): Promise<number> {
  const [rawAction, rawRef, rawSeq] = opts.positional;
  const action = rawAction as HistoryAction;
  if (action !== 'reword' && action !== 'squash' && action !== 'drop' && action !== 'reset') {
    throw new UsageError(
      `history takes an action of reword, squash, drop or reset — got "${rawAction ?? ''}"`,
      HISTORY_USAGE,
    );
  }
  if (action === 'reword' && opts.message === undefined) {
    throw new UsageError('reword takes the new message: -m "<msg>"', HISTORY_USAGE);
  }
  if ((action === 'drop' || action === 'reset') && opts.message !== undefined) {
    throw new UsageError(`${action} takes no -m — only reword and squash take a message`, HISTORY_USAGE);
  }
  // 哈希不是合法的 <ref>（10.3）——history 改的是实例的历史，内容地址给不了支
  if (rawRef === undefined || parseCloneRef(rawRef) === null || normalizeHashRef(rawRef) !== null) {
    throw new UsageError(`history takes a practice address, not "${rawRef ?? ''}" — <owner>/<name>[@branch], anonymous/<name>/<seq>, or a bare <name> of your own`, HISTORY_USAGE);
  }
  const parsed = parseCloneRef(rawRef)!;
  if (!/^\d+$/.test(rawSeq ?? '') || Number(rawSeq) < 1) {
    throw new UsageError(`<seq> is the version number to rewrite — a positive integer, got "${rawSeq ?? ''}"`, HISTORY_USAGE);
  }
  const seqNum = Number(rawSeq);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  requireIdentity(dataDir); // 写命令先验登录：读视图没登录会降级成匿名，改历史不行（dry-run 也要，它验的是主人的权限位）
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  // 目标支＝ref 的 @branch 段（缺省＝默认支）；view.branch 是 hub 应答的现用支名
  const view = await fetchDirectInstance(dataDir, remote, owner, parsed.name, parsed.seq, parsed.branch);
  const branch = view.branch;
  const chain = view.revisions;
  const idx = chain.findIndex((c) => c.seq === seqNum);
  if (idx === -1) {
    throw new CliError(
      'E_NOT_FOUND',
      `v${seqNum} is not in the history of ${view.ref}@${branch}`,
      EXIT.FAILED,
      undefined,
      undefined,
      `practi log ${view.ref}@${branch}`,
    );
  }

  // 动作专用的用法检查（先于任何写请求）
  if (action === 'squash' && idx === 0) {
    throw new UsageError(`v${seqNum} is the head of ${branch} — nothing comes after it to squash into (use drop)`, HISTORY_USAGE);
  }
  if (action === 'drop' && chain.length === 1) {
    throw new UsageError('a branch needs at least one version', HISTORY_USAGE);
  }
  if (action === 'reset' && idx === 0) {
    throw new UsageError(`v${seqNum} is already the head of ${branch}`, HISTORY_USAGE);
  }

  const newChain = transformChain(action, chain, idx, opts.message);
  // 坐标用视图的现用名（账号/实例可能改名）；seq 是匿名三段的序号
  const target: RewriteTarget = {
    owner: view.owner.account,
    name: view.name,
    ...(parsed.seq !== undefined ? { seq: parsed.seq } : {}),
    branch,
  };
  const plan = await planRewrite(dataDir, remote, target, { transform: () => newChain });

  if (opts.dryRun === true) {
    printJson({
      practice: plan.practice,
      branch: plan.branch,
      action,
      dry_run: true,
      dropped: plan.dropped,
      commits: plan.chain.map((c) => ({ seq: c.seq, root_hash: c.root_hash, message: c.message })),
    });
    return 0;
  }

  const reply = await sendRewrite(dataDir, target, plan, []);
  // 成功后重取目标支视图：hub 重排过 seq，输出用实际编号
  const after = await fetchDirectInstance(dataDir, remote, target.owner, target.name, target.seq, plan.branch);
  // 留存版本的编号有变的 → 一行提示（pre-rewrite 的视图对 root 记 seq，逐条对）
  const seqBefore = new Map(chain.map((c) => [c.root_hash, c.seq]));
  if (after.revisions.some((r) => seqBefore.get(r.root_hash) !== r.seq)) {
    hint(`version numbers were re-assigned — re-read them with practi log ${plan.practice}`);
  }
  printJson({
    practice: plan.practice,
    branch: plan.branch,
    action,
    dry_run: false,
    dropped: typeof reply.dropped === 'number' ? reply.dropped : plan.dropped,
    commits: after.revisions.map((r) => ({ seq: r.seq, root_hash: r.root_hash, message: r.message })),
  });
  return 0;
}
