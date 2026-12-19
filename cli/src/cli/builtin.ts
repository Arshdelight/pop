import { CLI_VERSION, POP_SPEC_VERSION } from '../version.js';
import { findCommand, COMMANDS } from './table.js';
import { printCommandHelp, printGeneralHelp } from './help.js';
import { RetiredError, UsageError } from './errors.js';
import { hint, printJson } from './output.js';
import type { CommandArgs, CommandSpec } from './command.js';

// 本文件与 table.ts 互相引用（table 汇总时引这里的条目，help 条目运行时查表）——
// 只在函数体里用对方的导出，ESM 惰性求值，初始化顺序安全。

/** `practi version` 与 `--version|-v` 共用的版本输出：stdout 只有一个 JSON 值 */
export function printVersion(): number {
  printJson({ version: CLI_VERSION, pop_spec: POP_SPEC_VERSION });
  return 0;
}

const versionCommand: CommandSpec = {
  name: 'version',
  usage: ['version'],
  summary: 'show CLI + pop-spec versions',
  run: () => printVersion(),
};

/** `practi help [command [subcommand]]`：不带参数 ＝ 总表；`help help` 也是总表 */
const helpCommand: CommandSpec = {
  name: 'help',
  usage: ['help [command]'],
  summary: "show the command table, or one command's details",
  run: (args: CommandArgs): number => {
    const [name, sub] = args.positionals;
    if (name === undefined || name === 'help') {
      printGeneralHelp(COMMANDS);
      return 0;
    }
    const entry = findCommand([name]);
    if (entry === undefined) {
      hint('run `practi --help` to list commands');
      throw new UsageError(`unknown command: ${name}`);
    }
    if (sub !== undefined) {
      const subEntry = entry.subcommands?.find((s) => s.name === sub);
      if (subEntry === undefined) {
        throw new UsageError(`unknown subcommand: ${name} ${sub}`, entry.usage?.[0]);
      }
      if (subEntry.retiredPointer !== undefined) {
        throw new RetiredError(`\`practi ${name} ${sub}\` was retired — ${subEntry.retiredPointer}`, subEntry.retiredHint);
      }
      printCommandHelp(subEntry);
      return 0;
    }
    if (entry.retiredPointer !== undefined) {
      throw new RetiredError(`\`practi ${entry.name}\` was retired — ${entry.retiredPointer}`, entry.retiredHint);
    }
    printCommandHelp(entry);
    return 0;
  },
};

export { versionCommand, helpCommand };
