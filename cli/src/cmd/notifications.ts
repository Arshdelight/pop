import { authedFetch, grantedScopes } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { hubFailure, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface NotificationRow {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationsOpts {
  dataDir?: string;
  limit?: number;
  since?: string;
  until?: string;
}

const NOTIFICATIONS_USAGE = 'notifications [-n <limit>] [--since YYYY-MM-DD|ISO] [--until YYYY-MM-DD|ISO] [--json]';

/** 日期入参归一：纯 YYYY-MM-DD 补全为 UTC 全日窗（since=当日零点，until=次日零点闭区间
 *  语义靠 hub 端 lt）；带时间的 ISO 串原样透传。非法返回 null。 */
export function normalizeDateBound(value: string, edge: 'since' | 'until'): string | null {
  const t = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    const day = new Date(`${t}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime())) return null;
    if (edge === 'until') day.setUTCDate(day.getUTCDate() + 1); // 直到当日末（次日凌晨，hub 端 lt）
    return day.toISOString();
  }
  const full = new Date(t);
  return Number.isNaN(full.getTime()) || t.length < 10 ? null : full.toISOString();
}

/**
 * practi notifications：查询 hub 信箱（最近 N 条或 since/until 时间窗 + 未读数）。
 * 数据真相在 hub /api/v1/notifications（CLI 走 Bearer，practice:read scope 门控）；
 * 本命令只读不动已读状态——标记已读去 web 端（/notifications）做。
 * 输出 = { unread, items }（--json 的形状成为唯一输出）；失败一律 throw。
 */
export async function runNotifications(opts: NotificationsOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();

  let since: string | null | undefined;
  let until: string | null | undefined;
  if (opts.since) {
    since = normalizeDateBound(opts.since, 'since');
    if (!since) {
      throw new UsageError(`invalid --since value: ${opts.since} (use YYYY-MM-DD or ISO datetime)`, NOTIFICATIONS_USAGE);
    }
  }
  if (opts.until) {
    until = normalizeDateBound(opts.until, 'until');
    if (!until) {
      throw new UsageError(`invalid --until value: ${opts.until} (use YYYY-MM-DD or ISO datetime)`, NOTIFICATIONS_USAGE);
    }
  }

  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set('limit', String(Math.min(100, Math.max(1, opts.limit))));
  if (since) params.set('since', since);
  if (until) params.set('until', until);
  const qs = params.toString();

  const res = await authedFetch(dataDir, `/api/v1/notifications${qs ? `?${qs}` : ''}`);
  if (!res.ok) throw await hubFailure(res, undefined, grantedScopes(dataDir));
  const data = (await res.json()) as { items?: NotificationRow[]; unread?: number };
  printJson({ unread: data.unread ?? 0, items: data.items ?? [] });
  return 0;
}
