import { authedFetch, hubRefPath, parseAnonymousRef } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';

export interface VisibilityOpts {
  dataDir?: string;
  positional: string[];
  json?: boolean;
}

const USAGE = 'usage: practi visibility <owner>/<name> public|private|anonymous';

/**
 * practi visibility <owner>/<name> public|private|anonymous — 实例可见性（pop#1：转公开去浏览器化）。
 * hub 自 2026-11-27 起可见性与审核进度解耦：转公开即 PUBLIC、对任何人可见；还没审过的版本
 * 在审过之前对他人不可见（审出 → 公开头推进 + 通知；被拒 → 版本保持不可见、实例仍是公开的）。
 * private 即时生效，随时可以再转公开。anonymous 把实践挪到三段匿名地址 `anonymous/<名>/<序号>`
 * 之下、不再显示账号（hub 内部仍用实名坐标管理——转匿名只对自己的实例有意义，匿名地址
 * `anonymous/...` 不是合法目标）。前置条件：头版本已过审（E_HEAD_NOT_PUBLIC）；匿名地址
 * 撞了重试即可（E_ANONYMOUS_ADDRESS_TAKEN，hub 会换下一个空号）。
 */
export async function runVisibility(opts: VisibilityOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const target = opts.positional[0];
  const mode = opts.positional[1];
  if (!target || !/^[^/]+\/[^/]+$/.test(target) || (mode !== 'public' && mode !== 'private' && mode !== 'anonymous')) {
    console.error(USAGE);
    return 1;
  }
  const [owner, name] = target.split('/');
  if (owner === 'anonymous') {
    console.error(`error: \`${target}\` is already an anonymous address — go anonymous from the real-name address \`practi visibility <your-account>/${name} anonymous\``);
    console.error(USAGE);
    return 1;
  }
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
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (!res.ok) {
    if (body.code === 'E_ANONYMOUS_ADDRESS_TAKEN') {
      console.error('error: that anonymous address is taken — run the command again (the hub assigns the next free number)');
      return 1;
    }
    if (body.code === 'E_HEAD_NOT_PUBLIC') {
      console.error(`error: the head version of ${owner}/${name} has not passed review yet — a practice needs an approved head version to go anonymous; make it public and let the head through review first`);
      return 1;
    }
    const detail =
      typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
    console.error(`error: hub returned HTTP ${res.status}${body.code ? ` (${String(body.code)})` : ''}${detail ? ` — ${detail}` : ''}`);
    return 1;
  }
  if (opts.json) {
    console.log(JSON.stringify(body, null, 2));
    return 0;
  }
  if (visibility === 'PUBLIC') {
    console.log('visibility set to PUBLIC — the instance is public now.');
    console.log('versions the hub has not approved yet stay hidden from others until they pass review (verdicts land in `practi notifications`).');
  } else if (visibility === 'PRIVATE') {
    console.log('visibility set to PRIVATE — invisible to others now (make it public again anytime).');
  } else {
    console.log('visibility set to ANONYMOUS — the practice now lives at its anonymous address.');
    const anon = parseAnonymousRef(body.ref);
    if (anon !== null) {
      console.log(`anonymous address: anonymous/${anon.name}/${anon.seq}  (${remote}/u/anonymous/${anon.name}/${anon.seq})`);
    }
    console.log('your account is no longer shown; forks and collections will show you as the author if you make it public again.');
  }
  return 0;
}
