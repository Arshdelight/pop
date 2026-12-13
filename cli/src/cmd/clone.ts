import fs from 'node:fs';
import path from 'node:path';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { hasIdentity, NotLoggedInError } from '../cli/identity.js';
import { exportSubtree, initWorkspace, loadWorkspace } from '@arshdelight/pop-sdk';
import { fetchInstanceChain, syncInstanceObjects, type InstanceChainView } from '../sync.js';
import { fetchMyUsername } from '../client.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { chainHead, saveChain, workingFileFor, type ChainFile, type Repo } from '../practice.js';

export interface CloneOpts {
  dataDir?: string;
  positional: string[];
  /** 克隆目标目录（实例文件夹位置）；缺省=cwd/<name> */
  dir?: string;
}

/** clone 的 ref 形态：`<owner>/<name>[@branch]`（分支段可选，缺省=实例默认支）；
 *  匿名实例只有三段一种写法 `anonymous/<name>/<seq>[@branch]`（序号纯数字）；
 *  只给 `<name>` = 自己名下的实例，owner 留空由登录账号补全（gh repo clone 同惯例）。
 *  带连字符的旧三段拼法已废（hub 404），这里不收。 */
export interface ParsedCloneRef {
  owner?: string;
  name: string;
  /** 匿名三段地址的序号；实名两段没有 */
  seq?: number;
  branch?: string;
}

/**
 * 查询坐标的结构性解析（2026-12-14 命名放开，与 collection.ts parseHubRef 同口径）：
 * 名字字符集与长度由 hub 把关（查行前归一，查无 404）——这里只看结构。
 * 先拆 `@`：branch 段非空、不含 `/`、空白与 `@`（名字字符集不含 `@`，拆分无歧义）；
 * 余串按 `/` 切：1 段＝own（owner 由登录账号补全）、2 段＝owner/name、3 段且首段
 * anonymous、第三段纯数字＝匿名三段；每段非空、不含空白；其余 null。
 * 不再限字符集、不再限 20/40 长度——查无由 hub 的 404 接住（ADDRESS_GONE_HINT）。
 */
export function parseCloneRef(ref: string): ParsedCloneRef | null {
  const at = ref.indexOf('@');
  const main = at === -1 ? ref : ref.slice(0, at);
  const branch = at === -1 ? undefined : ref.slice(at + 1);
  if (branch !== undefined && (branch === '' || /[\s/@]/.test(branch))) return null;
  const parts = main.split('/');
  if (parts.length === 1) {
    return parts[0] !== '' && !/\s/.test(parts[0]) ? { name: parts[0], branch } : null;
  }
  if (parts.length === 2) {
    const [owner, name] = parts;
    return owner !== '' && name !== '' && !/\s/.test(owner) && !/\s/.test(name)
      ? { owner, name, branch }
      : null;
  }
  if (
    parts.length === 3 &&
    parts[0] === 'anonymous' &&
    parts[1] !== '' &&
    !/\s/.test(parts[1]) &&
    /^\d+$/.test(parts[2]!)
  ) {
    return { owner: 'anonymous', name: parts[1], seq: Number(parts[2]), branch };
  }
  return null;
}

/** 解析结果的显示串（= ref）：匿名 `anonymous/<name>/<seq>`、实名 `<owner>/<name>` */
export function cloneRefString(parsed: ParsedCloneRef): string {
  return parsed.seq !== undefined ? `anonymous/${parsed.name}/${parsed.seq}` : `${parsed.owner}/${parsed.name}`;
}

/** clone 的结果对象（契约第四节）；missing 只在 hub 有硬删痕迹的版本时带 */
export interface CloneResult {
  practice: string;
  path: string;
  visibility: string;
  branch: string;
  revisions: number;
  head: string | null;
  missing?: number;
}

const CLONE_USAGE = 'clone <owner>/<name>[@branch] [--dir <path>]   |   clone <name>   (one of your own)';

/**
 * practi clone <owner>/<name>[@branch] [--dir <path>]：把一个实践实例克隆成本地
 * 实例文件夹——<name>.json 工作文件 + .practi/（全链历史，自包含）。此后的
 * commit/push/pull/log 都以 cwd 定位到它。成功 printJson 结果对象；失败一律 throw
 * （核心在 cloneRepo，fork --clone 共用同一套门与结果形状）。
 */
export async function runClone(opts: CloneOpts): Promise<number> {
  printJson(await cloneRepo(opts));
  return 0;
}

/** clone 的核心：定位、拉链、落文件夹；成功返回结果对象，失败一律 throw（fork --clone 共用） */
export async function cloneRepo(opts: CloneOpts): Promise<CloneResult> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const ref = opts.positional[0];
  const parsed = ref ? parseCloneRef(ref) : null;
  if (!parsed) {
    throw new UsageError('clone takes a hub practice address', CLONE_USAGE);
  }
  if (parsed.owner === undefined && !hasIdentity(dataDir)) {
    throw new NotLoggedInError('`practi clone <name>` takes one of your own practices — run `practi login` first, or give the full <owner>/<name>');
  }
  const { name, branch, seq } = parsed;

  const dir = path.resolve(opts.dir ?? path.join(process.cwd(), name));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    throw new CliError('E_LOCAL', `clone failed: ${dir} already exists and is not empty`, EXIT.FAILED);
  }

  // 先问 hub、后建目录：实例不存在时不留空文件夹（`clone <name>` 靠名字猜时常见的失败路径）
  // 只给 <name>：owner 段 = 当前登录账号（auth username）
  let owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  let view: InstanceChainView;
  try {
    view = await fetchInstanceChain(dataDir, remote, owner, name, seq, branch);
  } catch (e) {
    if (parsed.owner !== undefined) throw e;
    // 裸名找不到：E_NOT_FOUND，hint 指全地址写法（原文不动）
    throw new CliError(
      'E_NOT_FOUND',
      (e as Error).message,
      EXIT.FAILED,
      undefined,
      e instanceof CliError ? e.status : undefined,
      `looked under your account (${owner}/${name}); another owner's practice needs \`practi clone <owner>/<name>\``,
    );
  }
  // 改名自愈（2026-12-07 账号名可改）：旧地址照常解析，视图应答 owner.account 是现用
  // 账号名——与命令行写的不一样时（账号改名、改署名、删别名回迁），这次克隆直接记
  // 现用名（链文件、克隆出的提交说明与后续修订拉取都用新名），stderr 一行提示；
  // 匿名坐标（account 是 anonymous）与旧版 hub 不给这个键的不动
  const account = view.owner?.account;
  if (typeof account === 'string' && account !== '' && account.toLowerCase() !== 'anonymous') {
    if (account.toLowerCase() !== owner.toLowerCase()) {
      hint(`this practice moved on the hub (${owner} → ${account}); the practice folder now records the new owner`);
    }
    owner = account;
  }
  const poolDir = path.join(dir, '.practi');
  fs.mkdirSync(poolDir, { recursive: true });
  try {
    initWorkspace(poolDir);
  } catch {
    // practice.yaml 已在（半途重试）——沿用
  }
  const ws = loadWorkspace(poolDir);
  const sync = await syncInstanceObjects(dataDir, poolDir, remote, owner, name, seq, view, (h) => ws.nodes.has(h));
  if (sync.failed.length > 0) {
    throw new CliError(
      'E_CLONE_INCOMPLETE',
      `clone incomplete: ${sync.failed.length} revision(s) failed to fetch — the partial folder is at ${dir}`,
      EXIT.FAILED,
      sync.failed.map((f) => ({ code: 'E_CLONE_INCOMPLETE', message: f.message, hash: f.hash })),
    );
  }

  // 链文件：视图 tip 在前 → 反转即链序；全部盖 pushedAt（与 hub 已同步）
  const now = new Date().toISOString();
  const ordered = view.revisions.slice().reverse();
  const chain: ChainFile = {
    schema: 1,
    name,
    owner,
    ...(seq !== undefined ? { seq } : {}),
    current: view.branch,
    branches: { [view.branch]: view.head },
    commits: ordered.map((r, i) => ({
      seq: i + 1,
      root: r.root_hash,
      parent: i > 0 ? ordered[i - 1].root_hash : null,
      message: `cloned from ${owner}/${name}`,
      pushedAt: now,
    })),
  };
  const repo: Repo = { dir, chain, chainPath: path.join(poolDir, 'chain.json'), filePath: workingFileFor(dir, name), poolDir };
  saveChain(repo);
  const head = chainHead(chain);
  if (head !== null) {
    // 检出头必须用同步之后的池：上面那个 ws 是拉对象之前加载的，拿它导出子树时子节点查不到，
    // 工作文件里就只剩哈希引用（读不到正文；pull 的脏检查解不开引用，一克隆完就报“未提交改动”）
    const checked = loadWorkspace(poolDir);
    const node = checked.nodes.get(head);
    if (node) {
      fs.writeFileSync(repo.filePath, JSON.stringify(exportSubtree(node, checked.nodes), null, 2) + '\n', 'utf8');
    }
  }

  hint(`next:    cd ${name} — edit ${name}.json, \`practi commit -m "..."\`, then \`practi push\``);
  return {
    practice: view.ref,
    path: dir,
    visibility: view.visibility,
    branch: view.branch,
    revisions: view.revisions.length,
    head: view.head,
    ...(sync.missing > 0 ? { missing: sync.missing } : {}),
  };
}
