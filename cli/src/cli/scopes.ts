/** hub 的权限范围（七项，2026-12-11 子账户随 AK 退役）与危险档（只剩 practice:delete）。
 *  默认申请全部非危险范围——用户裁决：删实践要显式加一次 */
export const KNOWN_SCOPES = [
  'practice:read', 'practice:write', 'practice:delete',
  'notification:read', 'ticket:read', 'ticket:write', 'profile:write',
] as const;

/** 默认登录申请的范围：六项非危险（不含 practice:delete） */
export const DEFAULT_LOGIN_SCOPES: readonly string[] = KNOWN_SCOPES.filter(
  (s) => s !== 'practice:delete',
);
