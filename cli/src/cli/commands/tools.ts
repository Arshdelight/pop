import { runApi } from '../../cmd/api.js';
import { runFix } from '../../cmd/fix.js';
import { runSkill } from '../../cmd/skill.js';
import { runSpec } from '../../cmd/spec.js';
import { runUpdate } from '../../cmd/update.js';
import { str, type CommandSpec } from '../command.js';

/** 工具与文档：api 直调、文档迁移、spec、agent skill、自更新。
 *  `skill import/export` 已随本地实例模式退役（1.0 第 2 步）——子命令级退役指路，
 *  由分发器在选中子命令后接住。 */
export const toolCommands: CommandSpec[] = [
  {
    name: 'api',
    usage: ['api [GET|POST|PUT|PATCH|DELETE|HEAD] <path> [-f key=value] [-H name:value] [--input <file|->]'],
    summary: 'call any hub endpoint; the response body is printed as received',
    notes: [
      '<path> starts with "/" — full URLs are rejected (the token only ever goes to the hub).',
      '-f becomes the query string for GET/HEAD and a JSON body otherwise; values that look like numbers, booleans, null or JSON are parsed — quote a value to force a string (-f phone="13800000000").',
      '--input sends a file or stdin as the raw body (binary uploads); the default content-type is application/json.',
      'not logged in exits 2; a 403 from the hub exits 3.',
    ],
    options: {
      field: { type: 'string' as const, short: 'f', multiple: true },
      header: { type: 'string' as const, short: 'H', multiple: true },
      input: { type: 'string' as const },
    },
    optionNotes: {
      field: 'key=value, repeatable; query string for GET/HEAD, JSON body otherwise',
      header: '"name:value", repeatable; authorization and host cannot be overridden',
      input: 'send a file or stdin ("-") as the raw body',
    },
    run: (args) =>
      runApi({
        dataDir: str(args.values['data-dir']),
        positional: args.positionals,
        field: args.values.field as string[] | undefined,
        header: args.values.header as string[] | undefined,
        input: args.values.input as string | undefined,
      }),
  },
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
    usage: ['skill install|update|uninstall'],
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
        summary: 'RETIRED — a draft is a plain file',
        retiredPointer:
          '`practi new <name> --from <file>` seeds a draft from any JSON document (local practice folders are no longer read — their content is on the hub)',
        retiredHint: 'practi new <name> --from <file>',
      },
      {
        name: 'export',
        usage: ['skill export <ref> [--dir <out-dir>]'],
        summary: 'RETIRED — a draft is a plain file',
        retiredPointer:
          '`practi show <ref> --doc` prints a document; a draft is already a plain file (local practice folders are no longer read — their content is on the hub)',
        retiredHint: 'practi show <ref> --doc',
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
