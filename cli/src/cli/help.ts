import type { ParseArgsConfig } from 'node:util';
import type { CommandSpec } from './command.js';

/** 总表开头的引言（原 USAGE 前 6 行，原样保留） */
export const INTRO = `practi — practice folders for POP (Protocol of Practice), with a practihub bridge

a practice is a self-contained folder:
  <name>.json   the pop — a plain document, edit it with any editor
  .practi/      the history (like .git): chain.json (commits + branches)
                and the content-addressed pool of every revision`;

/** 总表的公共选项说明（原 USAGE 的 options 段 + 身份与环境变量两行） */
export const GLOBAL_NOTES = `options:
  --dir <path>                   target a practice folder from outside it
  --as <account>                 use another stored identity for this command
  --checkversion | --check-version   force a version check right now (refreshes
                                 the 10-min cache; a newer release is announced
                                 before every command until you update)
env:
  PRACTI_TOKEN                   use this access key or token instead of the stored identity
  PRACTI_HUB_URL                 local testing only — connect to this hub origin`;

/** 总表末尾的配置家说明 */
export const CONFIG_HOME_NOTE = `the config home (default ~/.practi) keeps accounts/<name>.json (one
file per logged-in account: OAuth credentials or an access key),
accounts/current.json (the account commands use unless --as is given)
and practi.client.json (the registered OAuth client) — practices
themselves are plain folders, wherever you keep your documents.`;

type OptionDef = NonNullable<ParseArgsConfig['options']>[string];

/** 选项的取值形状：string 印 `--name <name>`（有 short 印 `-m <msg>`），boolean 只印旗子 */
function optionLabel(name: string, opt: OptionDef): string {
  const value = opt.type === 'string' ? ` <${name}>` : '';
  return opt.short !== undefined ? `-${opt.short}${value}` : `--${name}${value}`;
}

/** 总表文本：practi / practi help / practi --help 共用；退役命令不上总表 */
export function generalHelpText(table: CommandSpec[]): string {
  const lines: string[] = [];
  for (const entry of table) {
    if (entry.retiredPointer !== undefined) continue;
    if (entry.subcommands) {
      for (const sub of entry.subcommands) {
        lines.push(`  practi ${sub.usage?.[0]}`);
        lines.push(`      ${sub.summary}`);
      }
      continue;
    }
    lines.push(`  practi ${entry.usage?.[0]}`);
    lines.push(`      ${entry.summary}`);
  }
  return [
    INTRO,
    '',
    'usage: practi <command> [options]',
    '',
    'commands:',
    ...lines,
    '',
    GLOBAL_NOTES,
    '',
    CONFIG_HOME_NOTE,
    '',
    'run `practi <command> --help` for the details of one command.',
  ].join('\n');
}

export function printGeneralHelp(table: CommandSpec[]): void {
  console.log(generalHelpText(table));
}

/** 单命令帮助。带子命令的父命令：印自己的 summary，再逐个子命令印“usage 行 + summary” */
export function printCommandHelp(spec: CommandSpec): void {
  const out: string[] = [];
  const usage = spec.usage ?? [];
  usage.forEach((u, i) => out.push(i === 0 ? `usage: practi ${u}` : `       practi ${u}`));
  out.push('');
  out.push(spec.summary ?? '');
  if (spec.subcommands) {
    out.push('');
    for (const sub of spec.subcommands) {
      out.push(`  practi ${sub.usage?.[0]}`);
      out.push(`      ${sub.summary}`);
    }
  } else {
    for (const note of spec.notes ?? []) out.push(note);
    const options = Object.entries(spec.options ?? {});
    if (options.length > 0) {
      out.push('');
      out.push('options:');
      const labels = options.map(([name, opt]) => optionLabel(name, opt));
      const width = Math.max(...labels.map((l) => l.length)) + 3;
      options.forEach(([name], i) => {
        const note = spec.optionNotes?.[name];
        out.push(note !== undefined ? `  ${labels[i].padEnd(width)}${note}` : `  ${labels[i]}`);
      });
    }
  }
  console.log(out.join('\n'));
}
