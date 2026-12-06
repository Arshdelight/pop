/** hub 的权限范围（八项）与两档危险的。默认申请全部非危险范围——用户裁决：管理子账户要显式加一次 */
export const KNOWN_SCOPES = [
  'practice:read', 'practice:write', 'practice:delete',
  'notification:read', 'ticket:read', 'ticket:write', 'profile:write', 'sub-account:manage',
] as const;

/** 默认登录申请的范围：六项非危险（不含 practice:delete 与 sub-account:manage） */
export const DEFAULT_LOGIN_SCOPES: readonly string[] = KNOWN_SCOPES.filter(
  (s) => s !== 'practice:delete' && s !== 'sub-account:manage',
);
