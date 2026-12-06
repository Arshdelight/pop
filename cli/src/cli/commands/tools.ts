import { runFix } from '../../cmd/fix.js';
import { runSkill } from '../../cmd/skill.js';
import { runSpec } from '../../cmd/spec.js';
import { runUpdate } from '../../cmd/update.js';
import { str, type CommandSpec } from '../command.js';

/** 工具与文档：文档迁移、spec、agent skill、自更新。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行 */
export const toolCommands: CommandSpec[] = [
  {
    name: 'fix',
    usage: ['fix <file.json> [--dry-run]'],
    summary: 'migrate a POP 1.x document file to 2.0',
    notes: ['strip POP 1.x history fields — revisions/refines — from a document file'],
    options: { 'dry-run': { type: 'boolean' as const } },
    run: (args) => runFix({ positional: args.positionals, dryRun: args.values['dry-run'] === true }),
  },
  {
    name: 'spec',
    usage: ['spec'],
    summary: 'print pop-spec.md (bundled with the SDK)',
    run: () => runSpec({}),
  },
  {
    name: 'skill',
    usage: ['skill install|update|uninstall|import|export'],
    summary: 'manage the use-practi agent skill',
    subcommands: [
      {
        name: 'install',
        usage: ['skill install [--dir <skills-dir>]'],
        summary: 'install the use-practi skill (default dir: ~/.agents/skills)',
        options: { dir: { type: 'string' as const } },
        run: (args) => runSkill({ action: 'install', dir: args.values.dir as string | undefined, positional: args.positionals[0] }),
      },
      {
        name: 'update',
        usage: ['skill update [--dir <skills-dir>]'],
        summary: 'update the installed use-practi skill (default dir: ~/.agents/skills)',
        options: { dir: { type: 'string' as const } },
        run: (args) => runSkill({ action: 'update', dir: args.values.dir as string | undefined, positional: args.positionals[0] }),
      },
      {
        name: 'uninstall',
        usage: ['skill uninstall [--dir <skills-dir>]'],
        summary: 'remove the installed use-practi skill (default dir: ~/.agents/skills)',
        options: { dir: { type: 'string' as const } },
        run: (args) => runSkill({ action: 'uninstall', dir: args.values.dir as string | undefined, positional: args.positionals[0] }),
      },
      {
        name: 'import',
        usage: ['skill import <skill-dir>'],
        summary: 'replay a `practi skill export` directory (sidecar required)',
        options: { dir: { type: 'string' as const } },
        run: (args) => runSkill({ action: 'import', dir: args.values.dir as string | undefined, positional: args.positionals[0] }),
      },
      {
        name: 'export',
        usage: ['skill export <ref> [--dir <out-dir>]'],
        summary: 'project a revision as an installable skill directory',
        options: { dir: { type: 'string' as const } },
        run: (args) => runSkill({ action: 'export', dir: args.values.dir as string | undefined, positional: args.positionals[0] }),
      },
    ],
  },
  {
    name: 'update',
    usage: ['update'],
    summary: 'self-update via npm',
    notes: ["checks the registry's latest"],
    run: (args) => runUpdate({ dataDir: str(args.values['data-dir']) }),
  },
];
