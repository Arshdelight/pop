import { HubApiError, normalizeHashRef, patchInstanceMetadata } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { cloneRefString, parseCloneRef } from './clone.js';

export interface SetOpts {
  dataDir?: string;
  positional: string[];
  name?: string;
  description?: string;
  refines?: string;
  /** 镜像开关（取值 on / off）；仅 fork 可开 */
  mirror?: string;
  /** 讨论开关（取值 on / off）；任何实例都可改 */
  issues?: string;
}

/**
 * practi set <owner>/<name> --name <新名> | --description <文本> | --refines <hash>
 *   | --mirror on|off | --issues on|off：
 * 直接改 hub 实例元数据（PATCH）。只发用户给了的字段；`--description ""` 与
 * `--refines ""` 表示清空。成功打印改了什么；改名成功补打新地址。
 */
export async function runSet(opts: SetOpts): Promise<number> {
  const usage = 'usage: practi set <owner>/<name> [--name <new-name>] [--description <text>] [--refines <hash>] [--mirror on|off] [--issues on|off]   ("" clears description / refines)';
  const parsed = opts.positional[0] !== undefined ? parseCloneRef(opts.positional[0]) : null;
  if (!parsed || parsed.owner === undefined) {
    console.error(parsed === null && opts.positional[0] !== undefined && opts.positional[0].includes('/')
      ? 'error: a hub practice needs its owner — `practi set <owner>/<name>`'
      : 'error: practi set addresses a hub instance — `practi set <owner>/<name>` with at least one of --name/--description/--refines');
    console.error(usage);
    return 1;
  }
  // 开关取值校验（on/off），不发请求
  if (opts.mirror !== undefined && opts.mirror !== 'on' && opts.mirror !== 'off') {
    console.error('error: --mirror expects on or off');
    return 1;
  }
  if (opts.issues !== undefined && opts.issues !== 'on' && opts.issues !== 'off') {
    console.error('error: --issues expects on or off');
    return 1;
  }
  const patch: Record<string, unknown> = {};
  if (opts.name !== undefined) patch.name = opts.name;
  if (opts.description !== undefined) patch.description = opts.description;
  if (opts.refines === '') {
    patch.refines = null; // hub 侧 null 与空串都表示清除
  } else if (opts.refines !== undefined) {
    const ref = normalizeHashRef(opts.refines);
    if (ref === null) {
      console.error('error: --refines expects a sha256 hash (sha256:-prefixed or bare 64-hex) of the practice this one improves, or "" to clear');
      return 1;
    }
    patch.refines = ref;
  }
  if (opts.mirror !== undefined) patch.mirror = opts.mirror === 'on';
  if (opts.issues !== undefined) patch.issues_enabled = opts.issues === 'on';
  if (Object.keys(patch).length === 0) {
    console.error('error: nothing to set — give at least one of --name/--description/--refines/--mirror/--issues');
    console.error(usage);
    return 1;
  }
  const { owner, name } = parsed;
  const address = cloneRefString(parsed);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  // 关镜像与改描述／改进声明一起给时拆成两个请求：hub 先按「此刻还是镜像」判描述与改进声明
  // 能不能改（E_MIRROR_READ_ONLY），之后才处理开关——塞进同一个请求必被拒。改名、可见性、
  // 讨论开关镜像下本来就能动，跟着第二步走
  const steps: Record<string, unknown>[] = [patch];
  if (patch.mirror === false && (patch.description !== undefined || patch.refines !== undefined)) {
    const rest = { ...patch };
    delete rest.mirror;
    steps.splice(0, 1, { mirror: false }, rest);
  }
  try {
    for (const [i, step] of steps.entries()) {
      try {
        await patchInstanceMetadata(dataDir, remote, owner, name, parsed.seq, step);
      } catch (e) {
        // 第一步（关镜像）已成功、后面的没成：镜像确实关了，说清楚，别让人以为整条命令都没生效
        if (i > 0) console.error(`note: ${address} is no longer mirroring; the other changes were not applied`);
        throw e;
      }
    }
  } catch (e) {
    // 镜像开关的四种 409 换成能照着做的提示；其余码原样抛出
    if (e instanceof HubApiError) {
      if (e.code === 'E_MIRROR_NOT_FORK') {
        console.error('error: only a fork can mirror its upstream — make one with `practi fork <upstream> --mirror`');
        return 1;
      }
      if (e.code === 'E_MIRROR_MODIFIED') {
        console.error(`error: ${address} has versions of its own and cannot mirror — a mirror takes no versions of its own`);
        return 1;
      }
      if (e.code === 'E_MIRROR_UPSTREAM_UNAVAILABLE') {
        console.error('error: the upstream practice is not available right now — mirroring can be turned on once it is');
        return 1;
      }
      if (e.code === 'E_MIRROR_READ_ONLY') {
        console.error(`error: ${address} is mirroring — description and refines follow the upstream; stop mirroring first with \`practi set ${address} --mirror off\``);
        return 1;
      }
    }
    throw e;
  }

  const changed: string[] = [];
  if (patch.name !== undefined) changed.push(`name → ${patch.name as string}`);
  if (patch.description !== undefined) changed.push(patch.description === '' ? 'description cleared' : `description → ${patch.description}`);
  if (patch.refines !== undefined) changed.push(patch.refines === null ? 'refines cleared' : `refines → ${patch.refines as string}`);
  if (patch.mirror !== undefined) changed.push(`mirror → ${patch.mirror === true ? 'on' : 'off'}`);
  if (patch.issues_enabled !== undefined) changed.push(`issues → ${patch.issues_enabled === true ? 'on' : 'off'}`);
  console.log(`updated ${address}`);
  for (const line of changed) console.log(`  ${line}`);
  if (patch.name !== undefined) console.log(`new address: ${owner}/${patch.name as string}`);
  return 0;
}
