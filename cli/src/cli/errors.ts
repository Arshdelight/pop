import { PracticeError } from '@arshdelight/pop-sdk';
import { EXIT } from './exit.js';
import { printJson } from './output.js';

/** 带稳定 code 与退出码的错误：分发器最外层接住它，印一个 JSON 错误对象并设退出码 */
export class CliError extends Error {
  readonly status?: number;

  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: number,
    readonly details?: { code: string; message: string }[],
    status?: number,
  ) {
    super(message);
    if (status !== undefined) this.status = status;
  }
}

/** 用法错：未知命令、参数不对。usage 是这条命令的正确写法（不带开头的 "practi "），会进错误对象 */
export class UsageError extends CliError {
  constructor(message: string, readonly usage?: string) {
    super('E_USAGE', message, EXIT.USAGE);
  }
}

/** 退役命令：message 里带着“去哪了” */
export class RetiredError extends CliError {
  constructor(message: string) {
    super('E_RETIRED', message, EXIT.USAGE);
  }
}

/** 未登录或凭据已失效（本步只定义，4a-2 接进凭据层） */
export class NotLoggedInError extends CliError {
  constructor(message = 'not logged in — run `practi login` first') {
    super('E_NOT_LOGGED_IN', message, EXIT.NOT_LOGGED_IN);
  }
}

/**
 * 进程最外层的错误出口，返回应设的退出码。约定：CliError 一律在 stdout 印
 * { error: { code, status?, message, usage?, details? } }；其它错误维持现状（stderr 文本、退出 1），
 * 4b 把各命令的 catch 改成抛 CliError 时再统一。
 */
export function reportFatal(e: unknown): number {
  if (e instanceof CliError) {
    printJson({
      error: {
        code: e.code,
        ...(e.status !== undefined ? { status: e.status } : {}),
        message: e.message,
        ...(e instanceof UsageError && e.usage ? { usage: `practi ${e.usage}` } : {}),
        ...(e.details ? { details: e.details } : {}),
      },
    });
    return e.exitCode;
  }
  if (e instanceof PracticeError) {
    console.error(`error [${e.code}]: ${e.message}`);
    if (e.hint) console.error(`  hint: ${e.hint}`);
  } else if (e instanceof Error) {
    console.error(`error: ${e.message}`);
  } else {
    console.error(`error: ${String(e)}`);
  }
  return EXIT.FAILED;
}
