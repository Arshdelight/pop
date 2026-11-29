import { authedFetch } from '../client.js';
import { defaultDataDir, remoteUrl } from '../state.js';

export interface VisibilityOpts {
  dataDir?: string;
  positional: string[];
  json?: boolean;
}

/**
 * practi visibility <owner>/<name> public|private — 实例可见性（pop#1：转公开去浏览器化）。
 * hub 自 2026-11-27 起可见性只有两态、与审核进度解耦：转公开即 PUBLIC、对任何人可见；还没审过的版本
 * 在审过之前对他人不可见（审出 → 公开头推进 + 通知；被拒 → 版本保持不可见、实例仍是公开的）。
 * private 即时生效，随时可以再转公开。
 */
export async function runVisibility(opts: VisibilityOpts): Promise<number> {
  const dir = opts.dataDir ?? defaultDataDir();
  const remote = remoteUrl(dir);
  const target = opts.positional[0];
  const mode = opts.positional[1];
  if (!target || !/^[^/]+\/[^/]+$/.test(target) || (mode !== 'public' && mode !== 'private')) {
    console.error('usage: practi visibility <owner>/<name> public|private');
    return 1;
  }
  const [owner, name] = target.split('/');
  const visibility = mode === 'public' ? 'PUBLIC' : 'PRIVATE';
  const res = await authedFetch(
    dir,
    remote,
    `/api/v1/instances/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visibility }),
    }
  );
  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (!res.ok) {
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
  } else {
    console.log('visibility set to PRIVATE — invisible to others now (make it public again anytime).');
  }
  return 0;
}
