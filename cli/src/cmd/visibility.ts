import { authedFetch, grantedScopes, hubRefPath, resolveInstanceOwner } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError, hubFailure } from '../cli/errors.js';
import { printJson } from '../cli/output.js';
import { parseCloneRef } from '../ref.js';

export interface VisibilityOpts {
  dataDir?: string;
  positional: string[];
}

const VISIBILITY_USAGE = 'visibility <ref> public|private|anonymous';

/**
 * practi visibility <ref> public|private|anonymous（<ref>：`<owner>/<name>`，或裸 <名>＝
 * 我自己的实例）— 实例可见性（pop#1：转公开去浏览器化）。
 * hub 自 2026-11-27 起可见性与审核进度解耦：转公开即 PUBLIC、对任何人可见；还没审过的版本
 * 在审过之前对他人不可见（审出 → 公开头推进 + 通知；被拒 → 版本保持不可见、实例仍是公开的）。
 * private 即时生效，随时可以再转公开。anonymous 把实践挪到三段匿名地址 `anonymous/<名>/<序号>`
 * 之下、不再显示账号（hub 内部仍用实名坐标管理——转匿名只对自己的实例有意义，匿名地址
 * `anonymous/...` 不是合法目标）。前置条件：头版本已过审（E_HEAD_NOT_PUBLIC）；匿名地址
 * 撞了重试即可（E_ANONYMOUS_ADDRESS_TAKEN，hub 会换下一个空号）。
 * 输出 = PATCH 的 hub 应答原样（--json 开关留着，传不传都一样）；失败一律 throw。
 */
export async function runVisibility(opts: VisibilityOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const target = opts.positional[0];
  const mode = opts.positional[1];
  const parsed = target !== undefined ? parseCloneRef(target) : null;
  // 匿名三段是已经匿名的地址：给专项提示（generic 的用法条件也会拒它——专项在前才轮得到）
  if (parsed?.owner === 'anonymous') {
    throw new UsageError(`\`${target}\` is already an anonymous address — go anonymous from the real-name address \`practi visibility <your-account>/${parsed.name} anonymous\``, VISIBILITY_USAGE);
  }
  if (!parsed || parsed.branch !== undefined || (mode !== 'public' && mode !== 'private' && mode !== 'anonymous')) {
    throw new UsageError('visibility takes a hub instance <ref> and a mode — public, private or anonymous (a bare <name> is one of your own; no @branch — visibility is per practice)', VISIBILITY_USAGE);
  }
  const name = parsed.name;
  const owner = await resolveInstanceOwner(dir, hubUrl(), parsed.owner);
  const visibility = mode === 'public' ? 'PUBLIC' : mode === 'private' ? 'PRIVATE' : 'ANONYMOUS';
  const res = await authedFetch(
    dir,
    `/api/v1/instances/${hubRefPath(owner, name)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visibility }),
    }
  );
  const body = (await res.json().catch(() => ({}) as Record<string, unknown>)) as Record<string, unknown>;
  if (!res.ok) {
    if (body.code === 'E_ANONYMOUS_ADDRESS_TAKEN') {
      throw await hubFailure(res, 'that anonymous address is taken — run the command again (the hub assigns the next free number)', grantedScopes(dir));
    }
    if (body.code === 'E_HEAD_NOT_PUBLIC') {
      throw await hubFailure(res, `the head version of ${owner}/${name} has not passed review yet — a practice needs an approved head version to go anonymous; make it public and let the head through review first`, grantedScopes(dir));
    }
    throw await hubFailure(res, undefined, grantedScopes(dir));
  }
  printJson(body);
  return 0;
}
