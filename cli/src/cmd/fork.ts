import { forkInstanceOnHub, HubApiError, type ForkResult } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { cloneRefString, cloneRepo, parseCloneRef, type CloneResult } from './clone.js';
import { resolveSigning } from '../signature.js';
import { assertOrgLanding, resolveOrgLanding } from '../org.js';
import { orgLandingHint } from '../cli/hub-hints.js';

export interface ForkOpts {
  dataDir?: string;
  positional: string[];
  /** 新实例的名字（缺省 = 上游名字） */
  name?: string;
  /** 副本保持私密（缺省跟随上游） */
  makePrivate?: boolean;
  /** 建出来就是镜像：跟随上游的公开版本，不存自己的版本 */
  mirror?: boolean;
  /** --alias <n>：fork 落点的署名（显式档，""=主名） */
  alias?: string;
  /** --org <组织名>：fork 落到组织名下（2026-12-16 组织席位）；与别名署名互斥——
   *  带 org 时请求不带 alias 键 */
  org?: string;
  /** fork 完顺手克隆到本地文件夹 */
  clone?: boolean;
  /** 配合 --clone：克隆目标目录（缺省 cwd/<name>） */
  dir?: string;
}

/** usage 进错误对象（reportFatal 补 "practi " 前缀后与旧的 stderr 用法行同形） */
const FORK_USAGE = 'fork <owner>/<name> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>] [--clone [--dir <path>]]';

/** fork 的三种专属错误码：能照着做的提示（进 error.hint；message 保持 hub 的口径） */
function forkHintOf(e: HubApiError, createdName: string, src: string): string | null {
  switch (e.code) {
    case 'E_DUPLICATE':
      return `you already have a practice named "${createdName}" — pick another with \`--name <new-name>\``;
    case 'E_FORK_SELF':
      return `${src} is already under your account — a fork copies someone else's practice`;
    case 'E_NOTHING_TO_FORK':
      return `${src} has no public version to fork yet`;
    default:
      return null;
  }
}

/**
 * practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone]：把别人的
 * 公开实践复制到自己名下（hub 侧 fork）。--mirror 建出来是镜像（跟随上游的公开版本，
 * 不存自己的版本）；--clone fork 完顺手克隆到本地文件夹。成功输出 hub 应答原样
 * （--clone 时在同一个对象上加 clone 键）；失败一律 throw（统一错误出口）。
 */
export async function runFork(opts: ForkOpts): Promise<number> {
  const parsed = opts.positional[0] !== undefined ? parseCloneRef(opts.positional[0]) : null;
  if (!parsed || parsed.owner === undefined) {
    throw new UsageError("a fork copies someone else's practice — give its full address: `practi fork <owner>/<name>`", FORK_USAGE);
  }
  if (parsed.branch !== undefined) {
    throw new UsageError("a fork takes the practice's default branch — drop the @branch part", FORK_USAGE);
  }
  const { owner, name } = parsed;
  const src = cloneRefString(parsed);
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 组织落点的互斥预检（--org 与别名署名同给是 E_USAGE，本地拦下不发请求）
  const org = resolveOrgLanding(dataDir, opts.org, opts.alias, FORK_USAGE);
  const remote = hubUrl();
  const body: { name?: string; visibility?: 'PRIVATE' | 'PUBLIC'; mirror?: boolean; alias?: string; org?: string } = {};
  if (opts.name !== undefined) body.name = opts.name;
  if (opts.makePrivate === true) body.visibility = 'PRIVATE';
  if (opts.mirror === true) body.mirror = true;
  // 落点：带 org＝组织落点（请求不带 alias 键）；否则创建请求恒带 body.alias＝三级选法
  // 的结果（''＝主名，hub 归一）；显式 --alias 查无时建别名
  const signing = resolveSigning(dataDir, opts.alias);
  if (org !== undefined) body.org = org;
  else body.alias = signing.name;
  let created: ForkResult;
  try {
    created = await forkInstanceOnHub(dataDir, remote, owner, name, parsed.seq, body, signing);
  } catch (e) {
    if (e instanceof HubApiError) {
      const createdName = opts.name ?? parsed.name;
      const forkHint = forkHintOf(e, createdName, src) ?? orgLandingHint(e.code, org !== undefined);
      // 两张表都没接的码（如发布闸的 E_PUBLISH_NOT_ALLOWED）：原样抛出，HubApiError 构造时
      // 带上的动态 hint（体里的 subject/missing）不能在这里被换成一个空 hint 弄丢
      if (forkHint !== null && forkHint !== undefined) {
        throw new CliError(e.code, e.message, e.exitCode, undefined, e.status, forkHint);
      }
      // 其余（含 404 E_INSTANCE_NOT_FOUND）原样抛出——hub 的口径是不透露「不存在」
      // 还是「他人的私密实例」，CLI 不加任何猜测
    }
    throw e;
  }
  // 带组织落点时校验落点真的进了组织（老 hub 静默忽略 org 键——副本会悄悄建到个人名下）
  assertOrgLanding(created as unknown as Record<string, unknown>, org, {
    noun: 'practice',
    owner: created.owner,
    name: created.name,
  });
  // 上游地址以 hub 回的 forked_from.ref 为准（匿名上游只有三段形）；旧版 hub 不给 ref 时
  // 回落命令行解析出的地址
  const upstreamRef = created.forked_from?.ref ?? src;
  const result: Record<string, unknown> = { ...created };
  if (opts.clone === true) {
    let cloned: CloneResult;
    try {
      cloned = await cloneRepo({ dataDir, positional: [created.name], dir: opts.dir });
    } catch (e) {
      // hub 侧 fork 已成，本地这半步可以以后补——说清楚再抛
      hint(`note: the fork ${created.owner}/${created.name} exists on the hub — bring it down later with \`practi clone ${created.name}\``);
      throw e;
    }
    result.clone = { path: cloned.path, branch: cloned.branch, head: cloned.head, revisions: cloned.revisions };
    if (opts.mirror === true) {
      result.warnings = [`it mirrors ${upstreamRef} — committing your own version to the hub stops the mirroring`];
    }
  } else if (opts.mirror === true) {
    hint(`next:    nothing to sync — new public versions of ${upstreamRef} show up on their own; to make your own changes, \`practi set ${created.owner}/${created.name} --mirror off\` first`);
  } else {
    hint(`next:    get a local folder with \`practi clone ${created.name}\` — edit, commit, push`);
  }
  printJson(result);
  return 0;
}

/** 提交成功后的提示：这个实例原本是镜像，这次提交让它退出了镜像。不是镜像返回 null。
 *  上游按 ref 称呼（匿名上游给三段引用串；旧版 hub 没给 ref 时回落 owner/name） */
export function mirrorStoppedNote(
  fork:
    | { mirror_on: boolean; upstream: { owner: string; name: string; ref?: string } | null }
    | null
    | undefined,
  address: string
): string | null {
  if (fork?.mirror_on !== true) return null;
  if (fork.upstream !== null && fork.upstream !== undefined) {
    const up = fork.upstream.ref ?? `${fork.upstream.owner}/${fork.upstream.name}`;
    return `${address} was a mirror of ${up} — this commit stopped the mirroring; it now holds its own versions`;
  }
  return `${address} was a mirror — this commit stopped the mirroring; it now holds its own versions`;
}
