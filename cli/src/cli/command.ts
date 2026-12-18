import type { ParseArgsConfig } from 'node:util';

export interface CommandSpec {
  /** 命令名 */
  name: string;
  /** 用法，一行或几行，不带开头的 "practi "；第一行也用于总表（退役条目没有） */
  usage?: string[];
  /** 一句话说明（英文）（退役条目没有） */
  summary?: string;
  /** 展开说明（英文；`<命令> --help` 时印在 summary 之后）。USAGE 里解释选项的那些话搬到这里 */
  notes?: string[];
  /** parseArgs 的 options。公共选项（--data-dir、--help/-h）由分发器自动并入，不要写在这里 */
  options?: ParseArgsConfig['options'];
  /** 位置参数个数限制；不写＝不限（仍由各命令自校验的除外） */
  positionals?: { min?: number; max?: number };
  /** 有子命令时写在这里，此时不写 run */
  subcommands?: CommandSpec[];
  /** 执行；返回退出码。用法不对应当在进 run 之前就被分发器拦下（抛 UsageError） */
  run?: (args: CommandArgs) => number | Promise<number>;
  /** 选项的一行说明（英文）：USAGE 已经解释过的选项才写，没解释过的留空 */
  optionNotes?: Record<string, string>;
  /** 退役命令：只指路，没有 run */
  retiredPointer?: string;
  /** 退役命令的“下一步”：能直接执行的那条命令，进错误对象的 hint（有明确替代命令时才给） */
  retiredHint?: string;
}

export interface CommandArgs {
  /** parseArgs 的 values（含公共选项） */
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
  /** 这条命令的完整写法，如 "collection add"（提示信息用） */
  path: string;
}

/** parseArgs 的 string 值直通：CommandArgs.values 是宽联合，收窄成 runX 想要的 string */
export function str(v: string | boolean | undefined): string {
  return v as string;
}
