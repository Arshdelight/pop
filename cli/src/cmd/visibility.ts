import { authedFetch, grantedScopes, hubRefPath, resolveInstanceOwner } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError, hubFailure } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { NAME_REJECTED_REASON } from '../cli/hub-hints.js';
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
 * `anonymous/...` 不是合法目标）。前置条件：转公开只要求已推过头版本（私密不送审）；转匿名
 * 才要求头版本已过审（E_HEAD_NOT_PUBLIC）；名字机审没过（E_NAME_REJECTED）先改名再转公开；
 * 匿名地址撞了重试即可（E_ANONYMOUS_ADDRESS_TAKEN，hub 会换下一个空号）。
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
    if (body.code === 'E_NAME_REJECTED') {
      // 名字机审没过：出路是改名再转公开（前半句与各表共用，别复制）
      throw await hubFailure(res, `${NAME_REJECTED_REASON} — rename it with \`practi set ${owner}/${name} --name <new-name>\`, then make it public again`, grantedScopes(dir));
    }
    throw await hubFailure(res, undefined, grantedScopes(dir));
  }
  printJson(body);
  // 转公开/转匿名即受理审核（hub 逐节点送审）：照 push --public 的口径把等审这件事说清，
  // 带上查法——头版本 status 变 PUBLISHED 之前，别人看到的是“内容无法访问”。stdout 不动（卡点 1）
  const changes = body.changes as Record<string, unknown> | undefined;
  const changedVisibility = changes?.visibility as Record<string, unknown> | undefined;
  const changedTo = changedVisibility?.to;
  if (changedTo === 'PUBLIC' || changedTo === 'ANONYMOUS') {
    // 匿名的落点地址变了：应答里的 ref 就是查 log 的坐标
    const logRef = typeof body.ref === 'string' && body.ref !== '' ? body.ref : `${owner}/${name}`;
    hint(`review of the head version is queued — others see its content once it passes; check with: practi log ${logRef} (wait for the head version's status to turn PUBLISHED)`);
  }
  return 0;
}
