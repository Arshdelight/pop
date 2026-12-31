import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, fetchMyUsername, grantedScopes, hubRefPath } from '../client.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

/**
 * practi issue（practi 1.0 第 3b 步，规格 4.3）：实例讨论区的七个子命令——list / new /
 * show / comment / close / reopen / delete。数据真相在 hub（…/issues… 七条路由），CLI 只是
 * 把应答体原样搬到 stdout（printJson）；必给项（--title、-m、--yes）缺了在本地用用法错拦下，
 * 不发请求；非 2xx 走统一错误出口（hubFailure）。ref 收实例地址（匿名三段、裸 <name>＝我自己的
 * 实例）；讨论不分支，ref 里的 @branch 段忽略。
 * delete（2026-12-31）：永久删一条讨论（回帖一起删），只有实例主人能删（组织拥有的实践是
 * owner/admin），讨论作者只能关闭不能删——必须 --yes 确认，缺了在本地拦下不发请求。
 * list 的 me 视角（2026-12-30）：`issue list me`（或等价的 --mine）跨名下全部实践列讨论——
 * GET /api/v1/issues（hub 应答原样）；旧 hub 没有这条路由（404）→ E_HUB_ERROR，hint 叫人升级 hub。
 */

export type IssueAction = 'list' | 'new' | 'show' | 'comment' | 'close' | 'reopen' | 'delete';

export interface IssueOpts {
  dataDir?: string;
  action: IssueAction;
  /** 位置参数：list/new 是 <ref>（list 还收保留名 me），其余是 <ref> <编号> */
  positional: string[];
  /** list：<ref> 用 open|closed；me 视角另收 all */
  state?: string;
  /** list：--mine（＝me 视角的等价别名） */
  mine?: boolean;
  /** new：--title（必给） */
  title?: string;
  /** new：--body（可选正文） */
  body?: string;
  /** comment：-m（发回复时必给；与 --delete 互斥） */
  message?: string;
  /** comment：--delete <回复 id>（删一条回复；与 -m 互斥） */
  deleteId?: string;
  /** delete：--yes（永久删除的确认旗标，缺了本地用法错拦下） */
  yes?: boolean;
}

const LIST_USAGE = 'issue list [<ref> | me] [--state open|closed|all] [--mine]';
const NEW_USAGE = 'issue new <ref> --title "<t>" [--body "<b>"]';
const SHOW_USAGE = 'issue show <ref> <number>';
const COMMENT_USAGE = 'issue comment <ref> <number> -m "<text>"   |   issue comment <ref> <number> --delete <comment-id>';
const CLOSE_USAGE = 'issue close <ref> <number>';
const REOPEN_USAGE = 'issue reopen <ref> <number>';
const DELETE_USAGE = 'issue delete <ref> <number> --yes';

const USAGES: Record<IssueAction, string> = {
  list: LIST_USAGE,
  new: NEW_USAGE,
  show: SHOW_USAGE,
  comment: COMMENT_USAGE,
  close: CLOSE_USAGE,
  reopen: REOPEN_USAGE,
  delete: DELETE_USAGE,
};

/** 编号的本地预检：正整数（hub 对非数字回 404，本地拦省一次往返） */
function takeNumber(raw: string | undefined, usage: string): number {
  if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new UsageError(`give the discussion number (a positive integer, from \`practi issue list <ref>\`) — got "${raw ?? ''}"`, usage);
  }
  return Number(raw);
}

export async function runIssue(opts: IssueOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const usage = USAGES[opts.action];
  const rawRef = opts.positional[0];
  // list 的 me 视角：--mine 旗标或位置参数 me（站内保留名，同 ls me）——在 ref 解析之前接走，
  // 否则 me 会被当成“我自己名下叫 me 的实例”
  if (opts.action === 'list' && (opts.mine === true || rawRef?.toLowerCase() === 'me')) {
    return runIssueListMine(dataDir, opts.state);
  }
  const parsed = parseCloneRef(rawRef ?? '');
  if (parsed === null) {
    throw new UsageError(`issue ${opts.action} takes a practice address — <owner>/<name>, anonymous/<name>/<seq>, or a bare <name> of your own, got "${rawRef ?? ''}"`, usage);
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, hubUrl()));
  const instRef = hubRefPath(owner, parsed.name, parsed.seq);
  const instBase = `/api/v1/instances/${instRef}`;
  // 非 2xx 的统一出口（应答体原样进错误对象；E_SCOPE 的重登 hint 由 hubFailure 生成）
  const replyJson = async (res: Awaited<ReturnType<typeof authedFetch>>): Promise<Record<string, unknown>> => {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dataDir));
    return body;
  };

  switch (opts.action) {
    case 'list': {
      if (opts.state !== undefined && opts.state !== 'open' && opts.state !== 'closed') {
        throw new UsageError(`--state expects open or closed — got "${opts.state}"`, usage);
      }
      const qs = opts.state !== undefined ? `?state=${opts.state}` : '';
      printJson(await replyJson(await authedFetch(dataDir, `${instBase}/issues${qs}`)));
      return 0;
    }
    case 'new': {
      // 必给项本地拦（不给不发请求）
      if (opts.title === undefined) {
        throw new UsageError('a discussion needs a title: --title "<t>"', usage);
      }
      if (opts.title.trim() === '') {
        throw new UsageError('--title must not be empty', usage);
      }
      printJson(
        await replyJson(
          await authedFetch(dataDir, `${instBase}/issues`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: opts.title, ...(opts.body !== undefined ? { body: opts.body } : {}) }),
          }),
        ),
      );
      return 0;
    }
    case 'show': {
      const number = takeNumber(opts.positional[1], usage);
      printJson(await replyJson(await authedFetch(dataDir, `${instBase}/issues/${number}`)));
      return 0;
    }
    case 'comment': {
      const number = takeNumber(opts.positional[1], usage);
      // 两个形态互斥：-m 发回复，--delete 删一条回复（回复 id 在 issue show 的 comments[].id）
      if (opts.deleteId !== undefined && opts.message !== undefined) {
        throw new UsageError('give -m to post a comment or --delete to remove one, not both', usage);
      }
      if (opts.deleteId !== undefined) {
        const commentId = opts.deleteId.trim();
        if (commentId === '') {
          throw new UsageError('--delete takes the comment id — find it in `practi issue show <ref> <number>`', usage);
        }
        printJson(await replyJson(await authedFetch(dataDir, `${instBase}/issues/${number}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' })));
        return 0;
      }
      if (opts.message === undefined) {
        throw new UsageError('a comment needs a body: -m "<text>"', usage);
      }
      if (opts.message.trim() === '') {
        throw new UsageError('-m must not be empty', usage);
      }
      printJson(
        await replyJson(
          await authedFetch(dataDir, `${instBase}/issues/${number}/comments`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ body: opts.message }),
          }),
        ),
      );
      return 0;
    }
    case 'close':
    case 'reopen': {
      // PATCH …/issues/<编号> { status }：实例主人（或组织管理员）与讨论作者才能改，hub 判
      const number = takeNumber(opts.positional[1], usage);
      printJson(
        await replyJson(
          await authedFetch(dataDir, `${instBase}/issues/${number}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: opts.action === 'close' ? 'CLOSED' : 'OPEN' }),
          }),
        ),
      );
      return 0;
    }
    case 'delete': {
      // DELETE …/issues/<编号>：永久删（回帖一起删），只有实例主人能删，作者只能关——hub 判；
      // --yes 缺了本地拦下，不发请求（照 delete.ts 的写法：说清后果、给出重跑的命令）
      const number = takeNumber(opts.positional[1], usage);
      if (opts.yes !== true) {
        throw new UsageError(
          `this permanently deletes discussion #${number} on ${instRef} and all of its replies.\nre-run with --yes to confirm.`,
          usage,
        );
      }
      printJson(await replyJson(await authedFetch(dataDir, `${instBase}/issues/${number}`, { method: 'DELETE' })));
      return 0;
    }
  }
}

/**
 * `issue list me`（--state open|closed|all）：我名下全部实践上的讨论——GET /api/v1/issues
 * （实例视角的那条按 ref 走，这条是 owner 全量视角）。stdout＝hub 应答原样；stderr 提示：
 * open/all 且有行时报 open 条数与读/回/关/删的命令，没行说没有，截断了（items < total）再补一句。
 * 旧 hub 没有这条路由（404）→ E_HUB_ERROR：这是“hub 还没有这个接口”，不是地址查无，
 * hint 叫人升级 hub。
 */
async function runIssueListMine(dataDir: string, state: string | undefined): Promise<number> {
  if (state !== undefined && state !== 'open' && state !== 'closed' && state !== 'all') {
    throw new UsageError(`--state expects open, closed or all — got "${state}"`, LIST_USAGE);
  }
  const qs = state !== undefined ? `?state=${state}` : '';
  const res = await authedFetch(dataDir, `/api/v1/issues${qs}`);
  if (res.status === 404) {
    throw new CliError(
      'E_HUB_ERROR',
      'this hub does not have the cross-practice discussion list yet',
      EXIT.FAILED,
      undefined,
      404,
      'this hub version does not have GET /api/v1/issues yet — the hub needs an upgrade before discussions across your practices can be listed; ask whoever runs the hub to update practihub',
    );
  }
  if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dataDir));
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  printJson(body);
  // 给人看的提示走 stderr：state 缺省＝hub 的缺省 open
  const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  const total = typeof body.total === 'number' ? body.total : null;
  const effective = state ?? 'open';
  if (items.length === 0) {
    // 空态按 state 说准查的是什么：open/closed 说 no <state> discussions，all 说 no discussions
    hint(effective === 'all' ? 'no discussions on your practices' : `no ${effective} discussions on your practices`);
  } else if (effective === 'open' || effective === 'all') {
    const openShown = items.filter((i) => i.status === 'OPEN').length;
    hint(
      `${openShown} open discussion(s) on your practices — read with practi issue show <ref> <number>, ` +
        'reply with issue comment, close with issue close, delete with issue delete <ref> <number> --yes',
    );
  }
  if (items.length > 0 && total !== null && items.length < total) {
    hint(`showing the first ${items.length} of ${total} — the rest stay on the hub`);
  }
  return 0;
}
