import type { CommandSpec } from './command.js';
import { localCommands } from './commands/local.js';
import { hubCommands } from './commands/hub.js';
import { accountCommands } from './commands/account.js';
import { toolCommands } from './commands/tools.js';
import { retiredCommands } from './commands/retired.js';
import { helpCommand, versionCommand } from './builtin.js';

/**
 * 命令总表：帮助生成与分发器的唯一真相（原 index.ts 的 switch 逐条搬入）。
 * 顺序即 `practi --help` 的列出顺序：本地实践 → hub → 账号与配置 → 工具 → version/help → 退役。
 */
export const COMMANDS: CommandSpec[] = [
  ...localCommands,
  ...hubCommands,
  ...accountCommands,
  ...toolCommands,
  versionCommand,
  helpCommand,
  ...retiredCommands,
];

/** 按路径（一到两个词）查条目；子命令不在父条目里时返回 undefined */
export function findCommand(path: string[]): CommandSpec | undefined {
  const [name, sub] = path;
  const entry = COMMANDS.find((c) => c.name === name);
  if (entry === undefined) return undefined;
  if (sub === undefined) return entry;
  return entry.subcommands?.find((s) => s.name === sub);
}
