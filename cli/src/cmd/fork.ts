import { forkInstanceOnHub, HubApiError, type ForkResult } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { cloneRefString, parseCloneRef, runClone } from './clone.js';

export interface ForkOpts {
  dataDir?: string;
  positional: string[];
  /** 新实例的名字（缺省 = 上游名字） */
  name?: string;
  /** 副本保持私密（缺省跟随上游） */
  makePrivate?: boolean;
  /** 建出来就是镜像：跟随上游的公开版本，不存自己的版本 */
  mirror?: boolean;
  /** fork 完顺手克隆到本地文件夹 */
  clone?: boolean;
  /** 配合 --clone：克隆目标目录（缺省 cwd/<name>） */
  dir?: string;
}

const FORK_USAGE = 'usage: practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone [--dir <path>]]';

/**
 * practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone]：把别人的
 * 公开实践复制到自己名下（hub 侧 fork）。--mirror 建出来是镜像（跟随上游的公开版本，
 * 不存自己的版本）；--clone fork 完顺手克隆到本地文件夹。
 */
export async function runFork(opts: ForkOpts): Promise<number> {
  const parsed = opts.positional[0] !== undefined ? parseCloneRef(opts.positional[0]) : null;
  if (!parsed || parsed.owner === undefined) {
    console.error("error: a fork copies someone else's practice — give its full address: `practi fork <owner>/<name>`");
    console.error(FORK_USAGE);
    return 1;
  }
  if (parsed.branch !== undefined) {
    console.error("error: a fork takes the practice's default branch — drop the @branch part");
    console.error(FORK_USAGE);
    return 1;
  }
  const { owner, name } = parsed;
  const src = cloneRefString(parsed);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const body: { name?: string; visibility?: 'PRIVATE' | 'PUBLIC'; mirror?: boolean } = {};
  if (opts.name !== undefined) body.name = opts.name;
  if (opts.makePrivate === true) body.visibility = 'PRIVATE';
  if (opts.mirror === true) body.mirror = true;
  let created: ForkResult;
  try {
    created = await forkInstanceOnHub(dataDir, remote, owner, name, parsed.seq, body);
  } catch (e) {
    if (e instanceof HubApiError) {
      const createdName = opts.name ?? parsed.name;
      if (e.code === 'E_DUPLICATE') {
        console.error(`error: you already have a practice named "${createdName}" — pick another with \`--name <new-name>\``);
        return 1;
      }
      if (e.code === 'E_FORK_SELF') {
        console.error(`error: ${src} is already under your account — a fork copies someone else's practice`);
        return 1;
      }
      if (e.code === 'E_NOTHING_TO_FORK') {
        console.error(`error: ${src} has no public version to fork yet`);
        return 1;
      }
      // 其余（含 404 E_INSTANCE_NOT_FOUND）原样透传——hub 的口径是不透露「不存在」
      // 还是「他人的私密实例」，CLI 不加任何猜测
      console.error(`error: ${e.message}`);
      return 1;
    }
    throw e;
  }
  // 上游地址以 hub 回的 forked_from.ref 为准（匿名上游只有三段形）；旧版 hub 不给 ref 时
  // 回落命令行解析出的地址
  const upstreamRef = created.forked_from?.ref ?? src;
  const vis = created.visibility.toLowerCase();
  if (opts.mirror === true) {
    console.log(`forked:  ${upstreamRef} → ${created.owner}/${created.name}  (${vis}, mirror — follows ${upstreamRef}'s public versions)`);
  } else {
    console.log(`forked:  ${upstreamRef} → ${created.owner}/${created.name}  (${vis})`);
  }
  if (opts.clone === true) {
    const code = await runClone({ dataDir, positional: [created.name], dir: opts.dir });
    if (code === 0) {
      if (opts.mirror === true) {
        console.log(`note: it mirrors ${upstreamRef} — committing your own version to the hub stops the mirroring`);
      }
      return 0;
    }
    console.error(`note: the fork ${created.owner}/${created.name} exists on the hub — bring it down later with \`practi clone ${created.name}\``);
    return code;
  }
  if (opts.mirror === true) {
    console.log(`next:    nothing to sync — new public versions of ${upstreamRef} show up on their own; to make your own changes, \`practi set ${created.owner}/${created.name} --mirror off\` first`);
  } else {
    console.log(`next:    get a local folder with \`practi clone ${created.name}\` — edit, commit, push`);
  }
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
