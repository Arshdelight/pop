import { UsageError } from './errors.js';

/** 官方 hub。practi 只连它；PRACTI_HUB_URL 只给本地测试用 */
export const DEFAULT_HUB_URL = 'https://practihub.com';

/**
 * 这次进程连哪个 hub：PRACTI_HUB_URL，没设就是官方地址。
 * 只收一个 origin——必须 https（本机回环 127.0.0.1 / localhost / [::1] 可以 http），不带路径、查询串、片段、账号密码。
 */
export function hubUrl(): string {
  const raw = process.env.PRACTI_HUB_URL?.trim();
  if (!raw) return DEFAULT_HUB_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UsageError(`PRACTI_HUB_URL is not a valid URL: ${raw}`);
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  const ok =
    (u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) &&
    !u.username && !u.password && (u.pathname === '/' || u.pathname === '') && !u.search && !u.hash;
  if (!ok) {
    throw new UsageError(
      'PRACTI_HUB_URL must be an https origin with no path (http is allowed only for 127.0.0.1 or localhost), e.g. https://practihub.com',
    );
  }
  return u.origin;
}
