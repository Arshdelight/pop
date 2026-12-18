import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, fetchMyUsername, grantedScopes, hubRefPath } from '../client.js';
import { UsageError, hubFailure } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

/**
 * practi issue（practi 1.0 第 3b 步，规格 4.3）：实例讨论区的六个子命令——list / new /
 * show / comment / close / reopen。数据真相在 hub（…/issues… 六条路由），CLI 只是把应答体
 * 原样搬到 stdout（printJson）；必给项（--title、-m）缺了在本地用用法错拦下，不发请求；
 * 非 2xx 走统一错误出口（hubFailure）。ref 收实例地址（匿名三段、裸 <name>＝我自己的
 * 实例）；讨论不分支，ref 里的 @branch 段忽略。
 */

export type IssueAction = 'list' | 'new' | 'show' | 'comment' | 'close' | 'reopen';

export interface IssueOpts {
  dataDir?: string;
  action: IssueAction;
  /** 位置参数：list/new 是 <ref>，其余是 <ref> <编号> */
  positional: string[];
  /** list：--state open|closed */
  state?: string;
  /** new：--title（必给） */
  title?: string;
  /** new：--body（可选正文） */
  body?: string;
  /** comment：-m（发回复时必给；与 --delete 互斥） */
  message?: string;
  /** comment：--delete <回复 id>（删一条回复；与 -m 互斥） */
  deleteId?: string;
}

const LIST_USAGE = 'issue list <ref> [--state open|closed]';
const NEW_USAGE = 'issue new <ref> --title "<t>" [--body "<b>"]';
const SHOW_USAGE = 'issue show <ref> <number>';
const COMMENT_USAGE = 'issue comment <ref> <number> -m "<text>"   |   issue comment <ref> <number> --delete <comment-id>';
const CLOSE_USAGE = 'issue close <ref> <number>';
const REOPEN_USAGE = 'issue reopen <ref> <number>';

const USAGES: Record<IssueAction, string> = {
  list: LIST_USAGE,
  new: NEW_USAGE,
  show: SHOW_USAGE,
  comment: COMMENT_USAGE,
  close: CLOSE_USAGE,
  reopen: REOPEN_USAGE,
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
  const parsed = parseCloneRef(rawRef ?? '');
  if (parsed === null) {
    throw new UsageError(`issue ${opts.action} takes a practice address — <owner>/<name>, anonymous/<name>/<seq>, or a bare <name> of your own, got "${rawRef ?? ''}"`, usage);
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, hubUrl()));
  const instBase = `/api/v1/instances/${hubRefPath(owner, parsed.name, parsed.seq)}`;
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
  }
}
