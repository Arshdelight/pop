import { PracticeError } from '@arshdelight/pop-sdk';
import { EXIT } from './exit.js';
import { printJson } from './output.js';
import { DEFAULT_LOGIN_SCOPES, KNOWN_SCOPES } from './scopes.js';
import { publishPermissionHint } from './hub-hints.js';

// 退出码表跟着错误体系走（各命令统一从这里拿）
export { EXIT };

/** 带稳定 code 与退出码的错误：分发器最外层接住它，印一个 JSON 错误对象并设退出码 */
export class CliError extends Error {
  readonly status?: number;
  readonly hint?: string;

  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number,
    // details 元素允许带码与 message 之外的键（如 show E_MISSING 的 hash）
    readonly details?: (Record<string, unknown> & { code: string; message: string })[],
    status?: number,
    hint?: string,
  ) {
    super(message);
    if (status !== undefined) this.status = status;
    if (hint !== undefined) this.hint = hint;
  }
}

/** 用法错：未知命令、参数不对。usage 是这条命令的正确写法（不带开头的 "practi "），会进错误对象 */
export class UsageError extends CliError {
  constructor(message: string, readonly usage?: string) {
    super('E_USAGE', message, EXIT.USAGE);
  }
}

/** 退役命令：message 里带着“去哪了”；hint 是能直接执行的替代命令（有明确替代时才给） */
export class RetiredError extends CliError {
  constructor(message: string, hint?: string) {
    super('E_RETIRED', message, EXIT.USAGE, undefined, undefined, hint);
  }
}

/** 未登录或凭据已失效；hint 可选——比如“盘上有好几个身份、没有当前身份”时告诉人用 --as 挑一个 */
export class NotLoggedInError extends CliError {
  constructor(message = 'not logged in — run `practi login` first', hint?: string) {
    super('E_NOT_LOGGED_IN', message, EXIT.NOT_LOGGED_IN, undefined, undefined, hint);
  }
}

/** hub 的错误 message 形状：`hub returned HTTP <status> (<code>) — <detail>`。
 *  原定义在 client.ts，搬到这里供 hubFailure 与 client 共用（client → errors 方向才不成环）。 */
export function hubErrorMessage(status: number, body: Record<string, unknown>): string {
  const code = textOrNull(body.code);
  const detail = textOrNull(body.message) ?? textOrNull(body.error) ?? 'failed';
  return `hub returned HTTP ${status}${code !== null ? ` (${code})` : ''} — ${detail}`;
}

function textOrNull(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** 从 hub 的话里取缺的范围：`Requires scope: X` 或 `Requires scope: X or Y`；没有这句话 → 空数组 */
export function missingScopesOf(text: string): string[] {
  const m = /Requires scope:\s*(.+)$/m.exec(text);
  if (m === null) return [];
  return m[1]!
    .split(/\s+or\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** E_SCOPE 的 hint：完整的重登命令（两行，契约第三节）。currentScope 传 null 表示不知道当前
 *  范围（PRACTI_TOKEN、调用处没给）→ 只带默认的非危险范围（KNOWN_SCOPES 去掉 practice:delete），
 *  再并上缺的那一项。危险范围（practice:delete）不替人加：知道当前范围时原样保留，不知道时不出现。 */
export function scopeHint(currentScope: string | null, missing: string[]): string {
  const wanted =
    currentScope === null
      ? new Set<string>(DEFAULT_LOGIN_SCOPES)
      : new Set<string>(currentScope.split(/\s+/).filter(Boolean));
  for (const m of missing) wanted.add(m);
  const list = KNOWN_SCOPES.filter((s) => wanted.has(s));
  const lacking = missing.length > 0 ? missing.join(' or ') : 'the required scope';
  return `this credential has no ${lacking} — sign in again with:\n  practi login --scopes "${list.join(' ')}"`;
}

/** 把 hub 的非 2xx 应答变成要抛的 CliError（调用处写 `throw await hubFailure(res)`）。
 *  code 取应答里的 code（字符串才算，没有就 E_HUB_ERROR）；status 带上；message 用
 *  hubErrorMessage 的形状；退出码 401 → NOT_LOGGED_IN、403 → FORBIDDEN、其余 FAILED。
 *  403 且 code 是 E_SCOPE、调用处没给 hint 时，按契约第三节用 scopeHint 生成（缺的范围从
 *  message 的 "Requires scope: X" 或 "Requires scope: X or Y" 里取）。调用处拿得到当前身份
 *  范围的（client.ts 的 grantedScopes(dataDir)）要传 currentScope——hint 里的重登命令才不会
 *  把人已有的范围弄丢。发布闸（E_PUBLISH_NOT_ALLOWED，2026-12-16 发布权限）的动态 hint
 *  也在这里统一带出（visibility / org / alias / collection / transfer 的失败都经此出口）。
 *  hub 写在应答体里的 `hint`（2026-12-24 起，如 422 协议校验的“怎么改”）排最后兜底：
 *  上面这些都没有时原样带出。 */
export async function hubFailure(
  reply: { status: number; json(): Promise<Record<string, unknown>> },
  hint?: string,
  currentScope?: string | null,
): Promise<CliError> {
  const body = (await reply.json().catch(() => ({}))) as Record<string, unknown>;
  const code = textOrNull(body.code) ?? 'E_HUB_ERROR';
  const message = hubErrorMessage(reply.status, body);
  const exit = reply.status === 401 ? EXIT.NOT_LOGGED_IN : reply.status === 403 ? EXIT.FORBIDDEN : EXIT.FAILED;
  // 调用处的提示、CLI 按已知情况生成的提示都比 hub 的话具体——都轮不到才用 hub 的
  const hubHint = textOrNull(body.hint) ?? undefined;
  const finalHint =
    hint ??
    publishPermissionHint(body) ??
    (reply.status === 403 && code === 'E_SCOPE'
      ? scopeHint(currentScope ?? null, missingScopesOf(message))
      : hubHint);
  return new CliError(code, message, exit, undefined, reply.status, finalHint);
}

/**
 * 进程最外层的错误出口，返回应设的退出码。所有错误都在 stdout 印一个 JSON 错误对象、
 * 由 exitCode 定退出码：CliError 按自身的 code/status/message/hint/usage/details；
 * SDK 的 PracticeError 出 { code, message, hint? }；其余按 E_INTERNAL（堆栈打 stderr）。
 */
export function reportFatal(e: unknown): number {
  if (e instanceof CliError) {
    printJson({
      error: {
        code: e.code,
        ...(e.status !== undefined ? { status: e.status } : {}),
        message: e.message,
        ...(e.hint !== undefined ? { hint: e.hint } : {}),
        ...(e instanceof UsageError && e.usage ? { usage: `practi ${e.usage}` } : {}),
        ...(e.details ? { details: e.details } : {}),
      },
    });
    return e.exitCode;
  }
  if (e instanceof PracticeError) {
    printJson({
      error: {
        code: e.code,
        message: e.message,
        ...(e.hint ? { hint: e.hint } : {}),
      },
    });
    return EXIT.FAILED;
  }
  printJson({
    error: {
      code: 'E_INTERNAL',
      message: e instanceof Error ? e.message : String(e),
    },
  });
  // 堆栈只进 stderr——给人排障用，不污染 stdout 的 JSON
  console.error(e instanceof Error ? (e.stack ?? String(e)) : String(e));
  return EXIT.FAILED;
}
