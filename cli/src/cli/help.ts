import type { ParseArgsConfig } from 'node:util';
import type { CommandSpec } from './command.js';

/** 总表开头的引言（practi 1.0，规格第 9 节定稿） */
export const INTRO = `practi — the practihub client and POP editor (Protocol of Practice)

a practice lives on the hub at <owner>/<name>; practi works on it directly — the only
thing kept on this machine is a draft (a plain JSON document under the config home):
  practi new <name>              start a draft (nothing leaves the machine)
  practi pull <owner>/<name>     bring one POP down into a draft (a head, one commit, any node)
  practi edit <name>             the draft's path — edit it with anything
  practi lint <name>             check it before anything leaves: E_ blocks, W_ hints
  practi push <name>             a new practice (private), or a new version of the one it came from`;

/** 总表的公共选项说明（--dir 随本地模式退役；PRACTI_TOKEN 的说明不再提 access key） */
export const GLOBAL_NOTES = `options:
  --as <account>                 use another stored identity for this command
  --checkversion | --check-version   force a version check right now (refreshes the
                                 10-min cache; a newer release is announced
                                 before every command until you update)
env:
  PRACTI_TOKEN                   use this token instead of the stored identity
  PRACTI_HUB_URL                 local testing only — connect to this hub origin`;

/** 总表末尾的配置家说明 */
export const CONFIG_HOME_NOTE = `the config home (default ~/.practi) keeps accounts/<name>.json (one file per logged-in
account: OAuth credentials), accounts/current.json (the account commands use unless
--as is given), practi.client.json (the registered OAuth client), drafts/ (your working
documents, each with a .meta.json) and blobs/ (attachment bytes staged for push).
Nothing else is stored — practices, their history and their attachments live on the hub.`;

type OptionDef = NonNullable<ParseArgsConfig['options']>[string];

/** 选项的取值形状：string 印 `--name <name>`（有 short 印 `-m <msg>`），boolean 只印旗子 */
function optionLabel(name: string, opt: OptionDef): string {
  const value = opt.type === 'string' ? ` <${name}>` : '';
  return opt.short !== undefined ? `-${opt.short}${value}` : `--${name}${value}`;
}

/** 总表文本：practi / practi help / practi --help 共用；退役命令（含退役子命令）不上总表 */
export function generalHelpText(table: CommandSpec[]): string {
  const lines: string[] = [];
  for (const entry of table) {
    if (entry.retiredPointer !== undefined) continue;
    if (entry.subcommands) {
      for (const sub of entry.subcommands) {
        if (sub.retiredPointer !== undefined) continue;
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

/** 单命令帮助。带子命令的父命令：印自己的 summary，再逐个（未退役的）子命令印“usage 行 + summary” */
export function printCommandHelp(spec: CommandSpec): void {
  const out: string[] = [];
  const usage = spec.usage ?? [];
  usage.forEach((u, i) => out.push(i === 0 ? `usage: practi ${u}` : `       practi ${u}`));
  out.push('');
  out.push(spec.summary ?? '');
  if (spec.subcommands) {
    out.push('');
    for (const sub of spec.subcommands) {
      if (sub.retiredPointer !== undefined) continue;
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
