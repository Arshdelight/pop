import { UsageError } from './errors.js';

/**
 * `--permissions <逗号列表|none>` 的共用取值校验（2026-12-16 发布权限）：org set 与
 * alias set 同构共用这一份，不要各写一遍。取值只有 public、anonymous（发布权限的两个
 * 布尔；私密不是权限——新建出来就是私密草稿，没有 private 这个词）；none＝两位全关
 * （只留私密内容）。大小写不敏感、逐项去空白、去重；空串或别的词 → UsageError
 * （E_USAGE，退出 64，不发请求）。归一成 { public, anonymous } 两布尔整组发送
 * （hub 的 PATCH 对 permissions 整组替换，两键都必填）。
 */

const EXPECTED = '--permissions expects a comma list drawn from public and anonymous, or none for neither (private content only)';

export function parsePublishPermissions(
  raw: string,
  usage: string,
): { public: boolean; anonymous: boolean } {
  const value = raw.trim();
  if (value === '') {
    throw new UsageError(`${EXPECTED} — got ""`, usage);
  }
  if (value.toLowerCase() === 'none') {
    return { public: false, anonymous: false };
  }
  let publicOn = false;
  let anonymousOn = false;
  for (const part of value.split(',')) {
    const p = part.trim().toLowerCase();
    if (p === '') continue; // 逗号旁边多打了一个：容忍
    if (p === 'public') publicOn = true;
    else if (p === 'anonymous') anonymousOn = true;
    else throw new UsageError(`${EXPECTED} — got "${raw}"`, usage);
  }
  if (!publicOn && !anonymousOn) {
    throw new UsageError(EXPECTED, usage);
  }
  return { public: publicOn, anonymous: anonymousOn };
}

/** 两布尔 → "public, anonymous" 这样的类列表（全关时为空串，调用方按空说只留私密） */
export function publishKindsOf(p: { public: boolean; anonymous: boolean }): string {
  return [p.public ? 'public' : null, p.anonymous ? 'anonymous' : null]
    .filter((s): s is string => s !== null)
    .join(', ');
}
