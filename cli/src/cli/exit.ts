/** 退出码（2026-12-06 定案）。0 成功；1 hub 拒绝或出错、网络不通、本地校验拒绝；2 未登录或凭据已失效；
 *  3 权限不够；64 用法错（沿用 sysexits 的 EX_USAGE）。本步只有用法错接上，其余随输出改造逐步落实。 */
export const EXIT = { OK: 0, FAILED: 1, NOT_LOGGED_IN: 2, FORBIDDEN: 3, USAGE: 64 } as const;
