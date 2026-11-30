import { defaultDataDir, remoteUrl } from '../state.js';
import { loadCredentials } from '../credentials.js';
import { fetchAccountPractices, fetchMyInstances, fetchPublicInstances, type RemoteInstance } from '../client.js';

/**
 * hub 发现面（2026-11-25）：`practi ls --remote` 与 `practi search --remote` 的实现。
 * 数据真相在 hub——GET /api/v1/instances（我的，owner 全量视角）与
 * GET /api/v1/search/instances（公开，匿名）。两个都是 anywhere 命令，不碰实践文件夹。
 * 结果行带 owner/name，复制即可 `practi clone`。
 */

const CLONE_HINT = 'get one down with `practi clone <owner>/<name>`';
const LOGIN_NOTE = '(log in with `practi login` to include your own practices)';

/** 行地址一律用 ref：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（clone 的地址） */
const key = (r: RemoteInstance): string => r.ref;

/** 表格「name」列的地址：匿名实例打它的匿名 ref（只写名字丢了序号，没法 clone） */
const label = (r: RemoteInstance): string => (r.owner === 'anonymous' ? r.ref : r.name);

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function day(iso: string | null): string {
  return iso === null || Number.isNaN(Date.parse(iso)) ? '-' : iso.slice(0, 10);
}

/** 一行的机器形态。fork 三个字段只有「我的实例」列表给得出——公开检索接口不返回它们，
 *  不知道就不写（不能当成 false）；withFork=false 时不带这三个键 */
function jsonRow(r: RemoteInstance, withFork = true): Record<string, unknown> {
  const row: Record<string, unknown> = {
    owner: r.owner,
    name: r.name,
    ref: r.ref,
    visibility: r.visibility,
    title: r.title,
    description: r.excerpt,
    revisions: r.revisions,
  };
  if (withFork) {
    row.fork = r.isFork;
    row.forked_from = r.forkedFrom;
    row.mirror = r.mirror;
  }
  row.updated = r.updatedAt;
  return row;
}

/** ls --remote 表格行末的 fork/mirror 标记；非 fork 一个字符都不加 */
function forkTag(r: RemoteInstance): string {
  const up = r.forkedFrom !== null ? r.forkedFrom.ref : null;
  if (r.mirror) return up !== null ? `  (mirror of ${up})` : '  (mirror — upstream unavailable)';
  if (r.isFork) return up !== null ? `  (fork of ${up})` : '  (fork — upstream unavailable)';
  return '';
}

function printHit(r: RemoteInstance, refW: number, mine: boolean): void {
  const ref = `  ${key(r)}`.padEnd(refW + 2);
  const vis = (mine ? r.visibility.toLowerCase() : '').padEnd(9);
  console.log(`${ref}  ${vis}  ${clip(r.title ?? r.name, 80)}`);
  if (r.excerpt !== null) console.log(`${' '.repeat(refW + 15)}${clip(r.excerpt, 100)}`);
}

export interface LsRemoteOpts {
  dataDir?: string;
  json?: boolean;
}

/** practi ls --remote：我在 hub 上的全部实践（私密/公开），按最近更新排 */
export async function runLsRemote(opts: LsRemoteOpts): Promise<number> {
  const home = opts.dataDir ?? defaultDataDir();
  const remote = remoteUrl(home);
  const rows = await fetchMyInstances(home, remote);

  if (opts.json) {
    console.log(JSON.stringify(rows.map((r) => jsonRow(r)), null, 2));
    return 0;
  }
  if (rows.length === 0) {
    console.log('no practices on the hub yet — `practi push` inside a practice folder creates one');
    return 0;
  }
  const nameW = Math.min(Math.max(...rows.map((r) => label(r).length), 4), 40);
  console.log(`${'name'.padEnd(nameW)}  visibility  revs  updated     head`);
  for (const r of rows) {
    console.log(
      `${label(r).padEnd(nameW)}  ${r.visibility.toLowerCase().padEnd(10)}  ${String(r.revisions).padStart(4)}  ${day(r.updatedAt)}  ${clip(r.title ?? '(no revision yet)', 80)}${forkTag(r)}`
    );
  }
  console.log(`\n${rows.length} practice(s) on the hub as ${rows[0].owner} — get one down with \`practi clone <name>\``);
  return 0;
}

export interface LsRemoteAccountOpts {
  dataDir?: string;
  json: boolean;
  owner: string;
}

/** practi ls --remote <owner>：某个账号的公开实践（匿名可读，不需要登录）。不带 owner 的 --remote
 *  列自己的，另走 runLsRemote */
export async function runLsRemoteAccount(opts: LsRemoteAccountOpts): Promise<number> {
  const remote = remoteUrl(opts.dataDir ?? defaultDataDir());
  const rows = await fetchAccountPractices(remote, opts.owner);
  if (rows === null) {
    console.error(`error: no account named "${opts.owner}" on the hub`);
    return 1;
  }
  if (opts.json) {
    console.log(
      JSON.stringify(
        rows.map((r) => ({ owner: r.owner, name: r.name, title: r.title, description: r.description, updated: r.updated })),
        null,
        2
      )
    );
    return 0;
  }
  if (rows.length === 0) {
    console.log(`${opts.owner} has no public practices on the hub`);
    return 0;
  }
  const nameW = Math.min(Math.max(...rows.map((r) => r.name.length), 4), 40);
  console.log(`public practices of ${opts.owner}`);
  console.log(`${'name'.padEnd(nameW)}  updated     head`);
  for (const r of rows) {
    console.log(`${r.name.padEnd(nameW)}  ${day(r.updated).padEnd(10)}  ${clip(r.title ?? r.name, 80)}`);
  }
  console.log(`\n${rows.length} practice(s) — get one down with \`practi clone ${opts.owner}/<name>\``);
  return 0;
}

export interface SearchRemoteOpts {
  dataDir?: string;
  /** 查询词；多词 = AND（与本地 search 同约定），全空 = 浏览最近更新的公开实践 */
  positional: string[];
  limit: number;
  json: boolean;
}

/** practi search --remote [query...]：公开实践（hub 排名）+ 我自己的（按名字/描述匹配，排前面） */
export async function runSearchRemote(opts: SearchRemoteOpts): Promise<number> {
  const home = opts.dataDir ?? defaultDataDir();
  const remote = remoteUrl(home);
  const terms = opts.positional.join(' ').split(/\s+/).filter((t) => t !== '');
  const browse = terms.length === 0;

  // 多词 = AND：hub 的词法检索按整串匹配（「部署 阿里云」要求这五个字连着出现），所以拆词
  // 各查一次，再按 owner/name 取交集，保留首词的排名序。每词最多取 hub 给的 50 条，常见词
  // 超出的部分不进交集（当前库量下够用）。
  const hits = new Map<string, RemoteInstance>();
  let publicTotal = 0;
  for (const [i, term] of (browse ? [''] : terms).entries()) {
    const page = await fetchPublicInstances(remote, term, browse ? opts.limit : 50);
    if (page === null) {
      console.error('error: this hub cannot list or search its practices yet — it needs practihub v0.2.22 or later');
      return 1;
    }
    if (i === 0) {
      for (const r of page.results) hits.set(key(r), r);
      publicTotal = page.total;
    } else {
      const seen = new Set(page.results.map(key));
      for (const k of hits.keys()) if (!seen.has(k)) hits.delete(k);
    }
  }

  // 我的：登录后按名字/描述过滤（hub 的检索面只有公开头，私密的只能这样找）。
  // 与公开命中重叠的（我自己已公开的）只列在「mine」里，带上可见性。
  let mine: RemoteInstance[] = [];
  const signedIn = loadCredentials(home) !== null;
  if (signedIn && !browse) {
    try {
      const all = await fetchMyInstances(home, remote);
      mine = all.filter((r) => {
        const haystack = `${r.name} ${r.title ?? ''} ${r.excerpt ?? ''}`.toLowerCase();
        return terms.every((t) => haystack.includes(t.toLowerCase()));
      });
    } catch (e) {
      // 公开结果仍然有价值：不因登录态失效让整条命令失败
      console.error(`warning: your own practices were not searched — ${(e as Error).message}`);
    }
  }
  const mineKeys = new Set(mine.map(key));
  const mineShown = mine.slice(0, opts.limit);
  const pubShown = [...hits.values()].filter((r) => !mineKeys.has(key(r))).slice(0, opts.limit);

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          query: terms.join(' '),
          mode: browse ? 'browse' : 'search',
          results: [...mineShown.map((r) => ({ ...jsonRow(r), mine: true })), ...pubShown.map((r) => ({ ...jsonRow(r, false), mine: false }))],
          public_total: browse ? publicTotal : hits.size,
        },
        null,
        2
      )
    );
    return 0;
  }

  if (browse) {
    if (pubShown.length === 0) {
      console.log('no public practices on the hub yet');
      return 0;
    }
    console.log('public practices on the hub, newest first');
    for (const r of pubShown) printHit(r, refWidth(pubShown), false);
    const more = publicTotal > pubShown.length ? ` (${publicTotal} in total)` : '';
    console.log(`\n${pubShown.length} shown${more} — ${CLONE_HINT}; your own: \`practi ls --remote\``);
    return 0;
  }

  if (mineShown.length === 0 && pubShown.length === 0) {
    console.log(`no practices on the hub match "${terms.join(' ')}"`);
    console.log('  the hub search matches wording — try fewer or different words');
    if (!signedIn) console.log(`  ${LOGIN_NOTE}`);
    return 0;
  }
  const refW = refWidth([...mineShown, ...pubShown]);
  if (mineShown.length > 0) {
    console.log('mine');
    for (const r of mineShown) printHit(r, refW, true);
  }
  if (pubShown.length > 0) {
    console.log('public');
    for (const r of pubShown) printHit(r, refW, false);
  }
  console.log(`\n${mineShown.length + pubShown.length} matched — ${CLONE_HINT}`);
  if (!signedIn) console.log(LOGIN_NOTE);
  return 0;
}

function refWidth(rows: RemoteInstance[]): number {
  return Math.min(Math.max(4, ...rows.map((r) => key(r).length)), 48);
}
