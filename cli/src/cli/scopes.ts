/** hub 的权限范围（八项，2026-12-16 组织席位新增 org:manage）与危险档（只剩 practice:delete）。
 *  默认申请全部非危险范围——用户裁决：删实践要显式加一次。org:manage 只管组织成员与邀请
 *  （转让、解散这类治理动作令牌拿不到，只开网页会话），最坏是往我有管理权的组织里邀人、
 *  改角色——与 practice:write 同一级，属非危险档 */
export const KNOWN_SCOPES = [
  'practice:read', 'practice:write', 'practice:delete',
  'notification:read', 'ticket:read', 'ticket:write', 'profile:write',
  'org:manage',
] as const;

/** 默认登录申请的范围：非危险（不含 practice:delete） */
export const DEFAULT_LOGIN_SCOPES: readonly string[] = KNOWN_SCOPES.filter(
  (s) => s !== 'practice:delete',
);
