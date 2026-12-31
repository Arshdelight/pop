import { HubApiError, normalizeHashRef, patchInstanceMetadata, resolveInstanceOwner } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { cloneRefString, parseCloneRef } from '../ref.js';
// 改署名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';
import { resolveSigning } from '../signature.js';
import { repointDrafts } from '../drafts.js';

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
  /** 改署名：未传=不动；""=回主名；名字=迁移到该别名（非空先过本地预检） */
  alias?: string;
}

/** usage 进错误对象（reportFatal 补 "practi " 前缀后与旧的 stderr 用法行同形） */
const SET_USAGE =
  'set <ref> [--name <new-name>] [--description <text>] [--refines <hash>] [--mirror on|off] [--issues on|off] [--alias <name|"">]   ("" clears description / refines; ref: <owner>/<name> or a bare <name> of your own)';

/** 镜像开关的四种 409：能照着做的提示（进 error.hint；message 保持 hub 的口径） */
function mirrorHintOf(e: HubApiError, address: string): string | null {
  switch (e.code) {
    case 'E_MIRROR_NOT_FORK':
      return 'only a fork can mirror its upstream — make one with `practi fork <upstream> --mirror`';
    case 'E_MIRROR_MODIFIED':
      return `${address} has versions of its own and cannot mirror — a mirror takes no versions of its own`;
    case 'E_MIRROR_UPSTREAM_UNAVAILABLE':
      return 'the upstream practice is not available right now — mirroring can be turned on once it is';
    case 'E_MIRROR_READ_ONLY':
      return `${address} is mirroring — description and refines follow the upstream; stop mirroring first with \`practi set ${address} --mirror off\``;
    default:
      return null;
  }
}

/**
 * practi set <ref> --name <新名> | --description <文本> | --refines <hash>
 *   | --mirror on|off | --issues on|off（<ref>：`<owner>/<name>`，或裸 <名>＝我自己的实例）：
 * 直接改 hub 实例元数据（PATCH）。只发用户给了的字段；`--description ""` 与
 * `--refines ""` 表示清空。成功输出最后一次 PATCH 的 hub 应答原样；失败一律 throw
 * （统一错误出口）。
 */
export async function runSet(opts: SetOpts): Promise<number> {
  const parsed = opts.positional[0] !== undefined ? parseCloneRef(opts.positional[0]) : null;
  if (!parsed) {
    throw new UsageError(
      'practi set addresses a hub instance — `practi set <ref>` with at least one of --name/--description/--refines',
      SET_USAGE,
    );
  }
  // 开关取值校验（on/off），不发请求
  if (opts.mirror !== undefined && opts.mirror !== 'on' && opts.mirror !== 'off') {
    throw new UsageError('--mirror expects on or off', SET_USAGE);
  }
  if (opts.issues !== undefined && opts.issues !== 'on' && opts.issues !== 'off') {
    throw new UsageError('--issues expects on or off', SET_USAGE);
  }
  const patch: Record<string, unknown> = {};
  if (opts.name !== undefined) patch.name = opts.name;
  if (opts.description !== undefined) patch.description = opts.description;
  if (opts.refines === '') {
    patch.refines = null; // hub 侧 null 与空串都表示清除
  } else if (opts.refines !== undefined) {
    const ref = normalizeHashRef(opts.refines);
    if (ref === null) {
      throw new UsageError('--refines expects a sha256 hash (sha256:-prefixed or bare 64-hex) of the practice this one improves, or "" to clear', SET_USAGE);
    }
    patch.refines = ref;
  }
  if (opts.mirror !== undefined) patch.mirror = opts.mirror === 'on';
  if (opts.issues !== undefined) patch.issues_enabled = opts.issues === 'on';
  // 改署名（与“改成匿名”同机制）：未传不带键；空串原样发送＝回主名；非空先过本地预检
  // （与 alias 命令同源的 SDK names，1-20 码点）。目标空间撞名＝hub 409 E_DUPLICATE，照常映射退出 1
  if (opts.alias !== undefined) {
    const v = opts.alias === '' ? { ok: true as const, value: '' } : validateNameInput(opts.alias, { maxLength: ACCOUNT_NAME_MAX });
    if (!v.ok) {
      throw new UsageError(
        `--alias expects an alias name (Unicode letters, digits and combining marks, hyphens or underscores inside, up to ${ACCOUNT_NAME_MAX}) or "" for the main account name`,
        SET_USAGE,
      );
    }
    patch.alias = v.value;
  }
  if (Object.keys(patch).length === 0) {
    throw new UsageError('nothing to set — give at least one of --name/--description/--refines/--mirror/--issues/--alias', SET_USAGE);
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  // 裸 <名>＝我自己的实例：owner 缺省由登录账号补全
  const { name } = parsed;
  const owner = await resolveInstanceOwner(dataDir, remote, parsed.owner);
  const address = cloneRefString({ ...parsed, owner });
  // 改署名是显式 --alias 给的：hub 查无这个别名时建一次再发（authedFetchSigned）；回主名与不带 alias 的步骤不参与
  const signing = opts.alias !== undefined ? resolveSigning(dataDir, opts.alias) : undefined;
  // 关镜像与改描述／改进声明一起给时拆成两个请求：hub 先按「此刻还是镜像」判描述与改进声明
  // 能不能改（E_MIRROR_READ_ONLY），之后才处理开关——塞进同一个请求必被拒。改名、可见性、
  // 讨论开关镜像下本来就能动，跟着第二步走
  const steps: Record<string, unknown>[] = [patch];
  if (patch.mirror === false && (patch.description !== undefined || patch.refines !== undefined)) {
    const rest = { ...patch };
    delete rest.mirror;
    steps.splice(0, 1, { mirror: false }, rest);
  }
  let last: Record<string, unknown> = {};
  // 第一步（关镜像）已成功、后面的没成：镜像确实关了——这句进 hint，别让人以为整条命令都没生效
  let mirrorAlreadyOff = false;
  try {
    for (const [i, step] of steps.entries()) {
      try {
        last = await patchInstanceMetadata(dataDir, remote, owner, name, parsed.seq, step, signing);
      } catch (e) {
        if (i > 0) mirrorAlreadyOff = true;
        throw e;
      }
    }
  } catch (e) {
    // 镜像开关的四种 409 换成能照着做的提示（hint）；其余码原样抛出（HubApiError 是 CliError）。
    // 别名类错误由 authedFetchSigned 抛出（不是 HubApiError，自带 hint）——两步时同样要带“镜像已关”那句
    if (e instanceof CliError) {
      const hint = e instanceof HubApiError ? mirrorHintOf(e, address) : null;
      if (hint !== null || mirrorAlreadyOff) {
        const parts = [
          hint ?? e.hint,
          mirrorAlreadyOff ? `${address} is no longer mirroring; the other changes were not applied` : null,
        ].filter((s): s is string => s !== null && s !== undefined);
        throw new CliError(e.code, e.message, e.exitCode, undefined, e.status, parts.join('\n'));
      }
    }
    throw e;
  }

  // 改名／改署名之后本机记着旧地址的工作稿跟着搬。改署名后的旧地址 hub 不再解析，不搬下一次
  // push 会 404；改名后的旧地址 hub 仍解析到同一个实例（2026-12-31 实例旧名表），搬是为了让稿子
  // 直接记现地址、不必等 push 后自愈。新地址取 hub 应答的 changes（改署名回主名时 to 是账号名，
  // 本机未必知道）
  const changes = (last.changes ?? {}) as Record<string, { to?: unknown } | undefined>;
  const aliasTo = typeof changes.alias?.to === 'string' ? changes.alias.to : undefined;
  const nameTo = typeof changes.name?.to === 'string' ? changes.name.to : undefined;
  const finalOwner = aliasTo ?? owner;
  const finalName = nameTo ?? (typeof patch.name === 'string' ? patch.name : name);
  if (finalOwner.toLowerCase() !== owner.toLowerCase() || finalName !== name) {
    const to = `${finalOwner}/${finalName}`;
    for (const draft of repointDrafts(dataDir, { owner, name }, { owner: finalOwner, name: finalName })) {
      hint(`draft "${draft}" now records ${to} — practi push ${draft} lands there`);
    }
  }
  printJson(last);
  return 0;
}
