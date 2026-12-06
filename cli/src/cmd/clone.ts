import fs from 'node:fs';
import path from 'node:path';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { hasIdentity } from '../cli/identity.js';
import { exportSubtree, initWorkspace, loadWorkspace } from '@arshdelight/pop-sdk';
import { fetchInstanceChain, syncInstanceObjects, type InstanceChainView } from '../sync.js';
import { fetchMyUsername } from '../client.js';
import { chainHead, saveChain, workingFileFor, type ChainFile, type Repo } from '../practice.js';
import { shortHash } from '../render.js';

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

export function parseCloneRef(ref: string): ParsedCloneRef | null {
  const anon = /^anonymous\/([^/\s]+)\/(\d+)(?:@([a-z0-9][a-z0-9-]{0,38}[a-z0-9]?))?$/.exec(ref);
  if (anon) {
    const [, name, seq, branch] = anon;
    return { owner: 'anonymous', name: name!, seq: Number(seq), branch };
  }
  const m = /^([a-z0-9][a-z0-9-]{0,38}[a-z0-9]?)\/([a-z0-9][a-z0-9-]{0,38}[a-z0-9]?)(?:@([a-z0-9][a-z0-9-]{0,38}[a-z0-9]?))?$/.exec(ref);
  if (m) {
    const [, owner, name, branch] = m;
    return { owner, name, branch };
  }
  const own = /^([a-z0-9][a-z0-9-]{0,38}[a-z0-9]?)$/.exec(ref);
  return own ? { name: own[1] } : null;
}

/** 解析结果的显示串（= ref）：匿名 `anonymous/<name>/<seq>`、实名 `<owner>/<name>` */
export function cloneRefString(parsed: ParsedCloneRef): string {
  return parsed.seq !== undefined ? `anonymous/${parsed.name}/${parsed.seq}` : `${parsed.owner}/${parsed.name}`;
}

/**
 * practi clone <owner>/<name>[@branch] [--dir <path>]：把一个实践实例克隆成本地
 * 实例文件夹——<name>.json 工作文件 + .practi/（全链历史，自包含）。此后的
 * commit/push/pull/log 都以 cwd 定位到它。
 */
export async function runClone(opts: CloneOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const ref = opts.positional[0];
  const parsed = ref ? parseCloneRef(ref) : null;
  if (!parsed) {
    console.error('usage: practi clone <owner>/<name>[@branch] [--dir <path>]   |   practi clone <name>   (one of your own)');
    return 1;
  }
  if (parsed.owner === undefined && !hasIdentity(dataDir)) {
    console.error('error: `practi clone <name>` takes one of your own practices — run `practi login` first, or give the full <owner>/<name>');
    return 1;
  }
  const { name, branch, seq } = parsed;

  const dir = path.resolve(opts.dir ?? path.join(process.cwd(), name));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    console.error(`clone failed: ${dir} already exists and is not empty`);
    return 1;
  }

  // 先问 hub、后建目录：实例不存在时不留空文件夹（`clone <name>` 靠名字猜时常见的失败路径）
  // 只给 <name>：owner 段 = 当前登录账号（auth username）
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  let view: InstanceChainView;
  try {
    view = await fetchInstanceChain(dataDir, remote, owner, name, seq, branch);
  } catch (e) {
    if (parsed.owner !== undefined) throw e;
    console.error(
      `error: ${(e as Error).message} — looked under your account (${owner}/${name}); another owner's practice needs \`practi clone <owner>/<name>\``
    );
    return 1;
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
    console.error(`clone incomplete: ${sync.failed.length} revision(s) failed to fetch`);
    return 1;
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
    const node = loadWorkspace(poolDir).nodes.get(head);
    if (node) {
      fs.writeFileSync(repo.filePath, JSON.stringify(exportSubtree(node, ws.nodes), null, 2) + '\n', 'utf8');
    }
  }

  console.log(`cloned:  ${view.ref} → ${dir}  (${view.visibility}, branch ${view.branch}, ${view.revisions.length} revision(s))`);
  if (sync.missing > 0) {
    console.log(`note: ${sync.missing} revision(s) missing on the hub (history traces of hard-deleted documents)`);
  }
  console.log(`head:    ${view.head ? shortHash(view.head) : '(empty)'}`);
  console.log(`next:    cd ${name} — edit ${name}.json, \`practi commit -m "..."\`, then \`practi push\``);
  return 0;
}
