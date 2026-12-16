import fs from 'node:fs';
import path from 'node:path';
import { defaultDataDir } from '../state.js';
import { chainPathFor, loadChain } from '../practice.js';
import { UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { runLsRemote, runLsRemoteAccount, runLsShared } from './discover.js';

export interface LsOpts {
  dataDir?: string;
  /** 列 hub 上我的实例（owner 全量视角），不扫本地家目录 */
  remote?: boolean;
  /** 列我协作的实例（GET /api/auth/me 的 collaborations；与 --remote 互斥） */
  shared?: boolean;
  /** --remote 后面可选的账号：给了就列那个账号的公开实践（账号查无且已登录时试组织） */
  positional?: string[];
}

const LS_USAGE = 'ls [--remote [<owner>]] [--shared] [--json]';

/**
 * practi ls：practices 家目录的跨实践概览（anywhere 命令，cwd 无关）。
 * 家目录 = 配置家下的 practices/（与 `practi web` 家目录总览同源同判定：子目录含
 * .practi/chain.json 即收录）。unpushed = 全链 pushedAt 缺失的提交数——与 push 的
 * dirtyChain 判定同口径（本地 commit 未推、reword/squash 重写清戳都计入；push 后归零）。
 * `--remote <owner>` 列某个账号的公开实践（匿名可读；查无且已登录时试组织——2026-12-16
 * 组织席位）。`--shared` 列我协作的实例。本地与两种 --remote 都输出各自的
 * JSON 数组（空是 []）；--shared 输出 { results }；空态提示走 stderr。2026-11-18 恢复：
 * 旧集中 workspace 的 direct/indirect 注册表语义已随实例文件夹模型退役（4ab7987），
 * 本命令是新语义重写。
 */
export async function runLs(opts: LsOpts): Promise<number> {
  const owner = opts.positional?.[0];
  if (opts.positional !== undefined && opts.positional.length > 1) {
    throw new UsageError('ls takes at most one owner name (with --remote)', LS_USAGE);
  }
  if (opts.shared === true) {
    if (opts.remote === true) {
      throw new UsageError('--shared and --remote are mutually exclusive — --shared lists the instances you collaborate on, --remote lists your own (or another owner\'s)', LS_USAGE);
    }
    if (owner !== undefined) {
      throw new UsageError("an account goes with --remote — `practi ls --remote <owner>` lists that account's public practices", LS_USAGE);
    }
    return runLsShared({ dataDir: opts.dataDir });
  }
  if (opts.remote === true) {
    if (owner !== undefined) return runLsRemoteAccount({ dataDir: opts.dataDir, owner });
    return runLsRemote(opts);
  }
  if (owner !== undefined) {
    throw new UsageError("an account goes with --remote — `practi ls --remote <owner>` lists that account's public practices", LS_USAGE);
  }
  const home = path.join(opts.dataDir ?? defaultDataDir(), 'practices');

  interface Entry {
    name: string;
    branch: string;
    head: string | null;
    revisions: number;
    unpushed: number;
    updated: string | null;
  }
  const entries: Entry[] = [];

  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    dirs = []; // 家目录缺省 = 空态（init 前跑 ls 不炸）
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const chain = loadChain(chainPathFor(path.join(home, d.name)));
    if (!chain) continue;
    let updated: string | null = null;
    try {
      updated = fs.statSync(chainPathFor(path.join(home, d.name))).mtime.toISOString();
    } catch { /* 无从考据就不显示 */ }
    const tip = chain.commits[chain.commits.length - 1] ?? null;
    entries.push({
      name: chain.name || d.name,
      branch: chain.current,
      head: tip ? tip.root : null,
      revisions: chain.commits.length,
      unpushed: chain.commits.filter((c) => c.pushedAt === undefined).length,
      updated,
    });
  }
  entries.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.name.localeCompare(b.name));

  if (entries.length === 0) {
    hint(`(no practices in ${home} — create one with \`practi new <name>\`, or \`practi clone <owner>/<name>\`)`);
  }
  printJson(entries);
  return 0;
}
