import { parseArgs, type ParseArgsConfig } from 'node:util';
import { versionCheckNotify } from '../version-check.js';
import { COMMANDS } from './table.js';
import { printVersion } from './builtin.js';
import { printCommandHelp, printGeneralHelp } from './help.js';
import { RetiredError, UsageError } from './errors.js';
import { hint } from './output.js';
import { selectIdentity } from './identity.js';
import type { CommandArgs, CommandSpec } from './command.js';

/** 公共选项：任何命令都可带；条目里不要重复写 */
const COMMON = {
  'data-dir': { type: 'string' as const },
  as: { type: 'string' as const },
  help: { type: 'boolean' as const, short: 'h' },
};

/** 位置参数个数不对的报错文案 */
function expectedPositionals(min: number, max: number, got: number): string {
  const unit = (n: number) => `positional argument${n === 1 ? '' : 's'}`;
  if (min === max) return `expected exactly ${min} ${unit(min)}, got ${got}`;
  if (got < min) return `expected at least ${min} ${unit(min)}, got ${got}`;
  return `expected at most ${max} ${unit(max)}, got ${got}`;
}

export async function dispatch(rawArgv: string[]): Promise<number> {
  // 全局 flag：--checkversion / --check-version 强制版本检测（任何命令可搭；正常态
  // 也可单独用来主动查更新）。剥掉再分发——各命令 parseArgs 不认识全局 flag。
  const forceCheck = rawArgv.includes('--checkversion') || rawArgv.includes('--check-version');
  let argv = rawArgv.filter((a) => a !== '--checkversion' && a !== '--check-version');

  // `practi --as <账号> <命令>`：--as 写在命令前面也认（文档与提示里都是这个写法）。
  // 写成命令后面的选项（`practi push --as <账号>`）照旧由各命令的 parseArgs 接，两种写法等价
  let presetAs: string | undefined;
  if (argv[0] === '--as' || argv[0]?.startsWith('--as=')) {
    const inline = argv[0]!.startsWith('--as=');
    presetAs = inline ? argv[0]!.slice('--as='.length) : argv[1];
    if (presetAs === undefined || presetAs === '' || presetAs.startsWith('-')) {
      throw new UsageError('--as needs an account name', '--as <account> <command>');
    }
    argv = inline ? argv.slice(1) : argv.slice(2);
  }

  const cmd = argv[0] ?? 'help';

  // 命令前注入的版本检测（缓存 10 分钟；失败也缓存不重复触发；输出全走 stderr）。
  // update 跳过——它本身就是更新动作，runUpdate 内自带实时 registry 检测，再提示一次纯属噪音
  if (cmd !== 'help' && cmd !== 'update') await versionCheckNotify({ force: forceCheck });

  // version|--version|-v 在任何位置都是问版本（沿用原做法，优先于查表）
  if (cmd === 'version' || argv.includes('--version') || argv.includes('-v')) {
    return printVersion();
  }

  // 顶层 --help/-h ＝ 总表（`practi help [command]` 由 help 条目自己接）
  if (cmd === '--help' || cmd === '-h') {
    printGeneralHelp(COMMANDS);
    return 0;
  }

  const entry = COMMANDS.find((c) => c.name === cmd);
  if (entry === undefined) {
    hint('run `practi --help` to list commands');
    throw new UsageError(`unknown command: ${cmd}`);
  }
  if (entry.retiredPointer !== undefined) {
    throw new RetiredError(`\`practi ${entry.name}\` was retired — ${entry.retiredPointer}`, entry.retiredHint);
  }

  const rest = argv.slice(1);

  let values: CommandArgs['values'];
  let positionals: string[];
  let spec: CommandSpec = entry;
  let path = entry.name;

  if (entry.subcommands) {
    // 带子命令的父命令：先带全部子命令的选项并集整体解析（子命令名取第一个位置参数，
    // 与原 note/history 的做法一致——选项写在子命令名前后都认）；用法错记在父命令名下
    const subOptions: NonNullable<ParseArgsConfig['options']> = {};
    for (const s of entry.subcommands) Object.assign(subOptions, s.options ?? {});
    try {
      const parsed = parseArgs({ args: rest, options: { ...COMMON, ...subOptions }, allowPositionals: true });
      values = parsed.values;
      positionals = parsed.positionals;
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e), entry.usage?.[0]);
    }
    const subName = positionals[0];
    const sub = subName === undefined ? undefined : entry.subcommands.find((s) => s.name === subName);
    // --help/-h 出现在任何位置都算求帮助（落在子命令位也没被吃掉）；写不清子命令名时按父命令帮助算
    if (values.help === true) {
      printCommandHelp(sub ?? entry);
      return 0;
    }
    if (sub === undefined) {
      const names = entry.subcommands.map((s) => s.name).join(', ');
      if (subName === undefined) {
        throw new UsageError(`${entry.name} needs a subcommand: ${names}`, entry.usage?.[0]);
      }
      throw new UsageError(`unknown subcommand: ${entry.name} ${subName}`, entry.usage?.[0]);
    }
    spec = sub;
    // 子命令级退役指路（`practi skill import|export`）：选中子命令后也查
    if (spec.retiredPointer !== undefined) {
      throw new RetiredError(`\`practi ${entry.name} ${sub.name}\` was retired — ${spec.retiredPointer}`, spec.retiredHint);
    }
    path = `${entry.name} ${sub.name}`;
    positionals = positionals.slice(1); // 子命令名不进 run 的 positionals
  } else {
    try {
      const parsed = parseArgs({ args: rest, options: { ...COMMON, ...spec.options }, allowPositionals: true });
      values = parsed.values;
      positionals = parsed.positionals;
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e), spec.usage?.[0]);
    }
    // --help/-h 出现在任何位置都算求帮助
    if (values.help === true) {
      printCommandHelp(spec);
      return 0;
    }
  }

  // 位置参数个数（条目声明了的才管；没声明的仍由各命令自校验，本步不动行为）
  const min = spec.positionals?.min ?? 0;
  const max = spec.positionals?.max ?? Infinity;
  if (positionals.length < min || positionals.length > max) {
    throw new UsageError(expectedPositionals(min, max, positionals.length), spec.usage?.[0]);
  }

  if (spec.run === undefined) {
    // 父命令没带子命令名已在上面拦下，这里只是类型收窄的兜底
    throw new UsageError(`${path} needs a subcommand`, entry.usage?.[0]);
  }
  // 身份选型：--as 记下（一次进程只跑一条命令，进程级一份就够）；命令前后两种写法都认，
  // 两处都写时以命令后面的为准；PRACTI_TOKEN 在 resolveIdentity 里优先
  selectIdentity({ as: typeof values['as'] === 'string' ? values['as'] : presetAs });
  return await spec.run({ values, positionals, path });
}
