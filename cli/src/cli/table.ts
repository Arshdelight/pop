import type { CommandSpec } from './command.js';
import { coreCommands } from './commands/core.js';
import { hubCommands } from './commands/hub.js';
import { accountCommands } from './commands/account.js';
import { toolCommands } from './commands/tools.js';
import { retiredCommands } from './commands/retired.js';
import { helpCommand, versionCommand } from './builtin.js';

/**
 * 命令总表：帮助生成与分发器的唯一真相。顺序即 `practi --help` 的列出顺序
 * （practi 1.0，规格第 9 节）：核心动词 → 实例与协作 → 账号 → 工具 → version/help →
 * 退役。`branch`/`history` 第 3 步以 hub 语义加回（插在 outdated 之后）。
 */
export const COMMANDS: CommandSpec[] = [
  ...coreCommands,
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
