import { runDraftPull, runDraftLs } from '../../cmd/drafts.js';
import { runSet } from '../../cmd/set.js';
import { runPush } from '../../cmd/push.js';
import { runClone } from '../../cmd/clone.js';
import { runFork } from '../../cmd/fork.js';
import { runSource } from '../../cmd/source.js';
import { runOutdated } from '../../cmd/outdated.js';
import { runCollection } from '../../cmd/collection.js';
import { runNotifications } from '../../cmd/notifications.js';
import { runAppeal } from '../../cmd/appeal.js';
import { runOrg } from '../../cmd/org.js';
import { runCollaborator } from '../../cmd/collaborator.js';
import { runTransfer } from '../../cmd/transfer.js';
import { runVisibility } from '../../cmd/visibility.js';
import { runDelete } from '../../cmd/delete.js';
import { str, type CommandArgs, type CommandSpec } from '../command.js';
import { UsageError } from '../errors.js';

/**
 * hub：与 practihub 往来的命令。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行；
 * run 里的调用原样搬运（含 limit 解析这类小胶水）；输出已统一成 JSON（4b-3）。
 */

/** collection 的 parseArgs 选项袋：原 case 对所有子命令一次解析，照原样给每个子命令都挂全（不收紧可接受的写法） */
const COLLECTION_OPTIONS = {
  json: { type: 'boolean' as const },
  name: { type: 'string' as const },
  description: { type: 'string' as const },
  public: { type: 'boolean' as const },
  private: { type: 'boolean' as const },
  anonymous: { type: 'boolean' as const },
  yes: { type: 'boolean' as const },
  'dry-run': { type: 'boolean' as const },
  fork: { type: 'boolean' as const },
  mirror: { type: 'boolean' as const },
  to: { type: 'string' as const },
  alias: { type: 'string' as const },
  org: { type: 'string' as const },
} as const;

/** collection 子命令共用：把解析出的 values 原样转给 runCollection */
function collectionRun(action: 'ls' | 'new' | 'show' | 'set' | 'delete' | 'add' | 'remove' | 'move') {
  return (args: CommandArgs) =>
    runCollection({
      dataDir: str(args.values['data-dir']),
      action,
      positional: args.positionals,
      name: args.values.name as string | undefined,
      description: args.values.description as string | undefined,
      public: args.values.public === true,
      private: args.values.private === true,
      anonymous: args.values.anonymous === true,
      yes: args.values.yes === true,
      dryRun: args.values['dry-run'] === true,
      fork: args.values.fork === true,
      mirror: args.values.mirror === true,
      to: args.values.to as string | undefined,
      alias: args.values.alias as string | undefined,
      org: args.values.org as string | undefined,
    });
}

/** appeal 的选项袋：原 case 对 submit/list 共用一套 */
const APPEAL_OPTIONS = {
  root: { type: 'string' as const },
  reason: { type: 'string' as const },
  json: { type: 'boolean' as const },
} as const;

/** 创建型与改署名命令共用的 --alias 选项与说明（查无就建：2026-12-12 用户定） */
const ALIAS_OPTION = { alias: { type: 'string' as const } } as const;

/** org 的选项袋：各子命令共用（分发器对整组并集解析） */
const ORG_OPTIONS = {
  bio: { type: 'string' as const },
  permissions: { type: 'string' as const },
  role: { type: 'string' as const },
  yes: { type: 'boolean' as const },
} as const;

/** collaborator 的选项袋：各子命令共用 */
const COLLABORATOR_OPTIONS = {
  role: { type: 'string' as const },
  yes: { type: 'boolean' as const },
} as const;

/** org 子命令共用：values → runOrg */
function orgRun(action: Parameters<typeof runOrg>[0]['action']) {
  return (args: CommandArgs) =>
    runOrg({
      dataDir: str(args.values['data-dir']),
      action,
      positional: args.positionals,
      bio: args.values.bio as string | undefined,
      permissions: args.values.permissions as string | undefined,
      role: args.values.role as string | undefined,
      yes: args.values.yes === true,
    });
}

/** collaborator 子命令共用：values → runCollaborator */
function collaboratorRun(action: Parameters<typeof runCollaborator>[0]['action']) {
  return (args: CommandArgs) =>
    runCollaborator({
      dataDir: str(args.values['data-dir']),
      action,
      positional: args.positionals,
      role: args.values.role as string | undefined,
      yes: args.values.yes === true,
    });
}
const ALIAS_OPTION_NOTE: Record<string, string> = {
  alias: 'sign this content as an alias — a free name is created under your account on the spot ("" = main account name; default: PRACTI_ALIAS or `practi alias use` record)',
};
/** 组织落点（2026-12-16 组织席位）：四个创建入口共用的 --org 选项与说明。
 *  组织里的内容没有别名署名——与别名署名同给是 E_USAGE（本地拦截，不发请求） */
const ORG_OPTION = { org: { type: 'string' as const } } as const;
const ORG_OPTION_NOTE: Record<string, string> = {
  org: 'create this content under an organization (`/o/<org>`) — members only; conflicts with an alias signature (drop --alias / PRACTI_ALIAS)',
};
const ALIAS_SET_OPTION_NOTE: Record<string, string> = {
  alias: 'move under an alias — a free name is created under your account on the spot ("" = back to the main account name; omit to leave the signature unchanged)',
};
/** collection add：只有 --fork/--mirror 会产生新内容；落点跟随实践集所在的署名空间
 *  （2026-12-12），显式 --alias 只在与它一致时接受——查无就建不再适用于 add */
const ALIAS_ADD_OPTION_NOTE: Record<string, string> = {
  alias: 'with --fork/--mirror the fork lands under the collection\'s signature; --alias is accepted only when it matches that signature ("" = main account name) — a mismatch is E_ALIAS_MISMATCH',
};

export const hubCommands: CommandSpec[] = [
  {
    name: 'push',
    usage: ['push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--no-origin] [-m <msg>]'],
    summary: 'push a working draft to the hub (pending attachments first)',
    notes: [
      'runs the same preflight as lint, uploads the draft\'s pending attachments',
      '(blobs stored with `practi blob add`), then writes the document; without',
      '--to the draft goes back to where it was pulled from, or is created under',
      'your current signature (instance name = draft name, private — publish it',
      'with `practi visibility <owner>/<name> public`)',
      '',
      'pushing onto an existing practice declares what the draft is based on',
      '(--base, or the base recorded by pull): a base behind the branch head is',
      'refused locally with three ways out — pull into a fresh draft, push as a',
      'new practice, or start a new branch; changed nodes automatically carry',
      'origin (POP 3.0.0) unless --no-origin; --amend replaces the head revision',
      '(older ones stay), --force replaces the whole chain',
    ],
    options: {
      to: { type: 'string' as const },
      base: { type: 'string' as const },
      amend: { type: 'boolean' as const },
      force: { type: 'boolean' as const },
      'no-origin': { type: 'boolean' as const },
      message: { type: 'string' as const, short: 'm' },
    },
    optionNotes: {
      to: 'landing address <owner>/<name>[@branch]; a bare <name> means your own account — another owner must be one of your aliases or an organization you belong to',
      base: 'the revision the draft is based on: v<N> (by seq on the branch) or a full hash (prefix OK)',
      amend: 'replace the head revision instead of appending (its message is reused unless -m)',
      force: 'replace the whole chain with this one document (earlier versions become unreachable)',
      'no-origin': 'do not write origin even where the diff would (opt-out of POP 3.0.0 lineage)',
    },
    positionals: { min: 1, max: 1 },
    run: (args) =>
      runPush({
        positional: args.positionals,
        to: args.values.to as string | undefined,
        base: args.values.base as string | undefined,
        amend: args.values.amend === true,
        force: args.values.force === true,
        noOrigin: args.values['no-origin'] === true,
        message: args.values.message as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'pull',
    usage: [
      'pull <owner>/<name>[@branch] [draft] [--rev <hash|vN>]',
      'pull anonymous/<name>/<seq> [draft] [--rev <hash|vN>]',
      'pull <hash> [draft]',
      'pull <name> [draft]   (one of your own)',
    ],
    summary: 'pull one revision of a pop document into a working draft',
    notes: [
      'fetches a single document (not a chain of revisions) and stores it as a',
      'draft in the config home, recording the source and the revision it was',
      'taken from (the base); push sends your edits back as a new revision on',
      'that base',
      '',
      'a full <hash> pulls any document by its content address (draft named',
      'after the first 8 hex characters); a bare <name> means one of your own',
      'practices; --rev picks v<N> on the branch or a specific hash (default:',
      'the branch head)',
      '',
      'when a draft of that name already exists: unchanged content answers',
      '"unchanged", a moved-ahead head on the same source updates it, and a',
      'draft with changes of its own is refused — pull under a new name',
    ],
    options: {
      rev: { type: 'string' as const },
    },
    optionNotes: {
      rev: 'which revision to take: v<N> (by seq on the branch) or a full hash; default is the branch head',
    },
    positionals: { min: 1, max: 2 },
    run: (args) =>
      runDraftPull({
        positional: args.positionals,
        rev: args.values.rev as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'clone',
    usage: ['clone <owner>/<name>[@branch] [--dir <path>]', 'clone <name> [--dir <path>]'],
    summary: 'clone a hub practice into a local practice folder',
    notes: ['just <name> = one of your own; find names with `practi ls --remote` / `practi search --remote`'],
    options: { dir: { type: 'string' as const } },
    run: (args) => runClone({ positional: args.positionals, dir: args.values.dir as string | undefined }),
  },
  {
    name: 'set',
    usage: ['set <owner>/<name> [--name <n>] [--description <text>] [--refines <hash>] [--mirror on|off] [--issues on|off] [--alias <name|"">]'],
    summary: 'update instance metadata',
    notes: [
      '(--description "" clears); a fork can mirror its upstream, any instance\'s',
      "discussions can be switched off or on",
    ],
    options: {
      name: { type: 'string' as const },
      description: { type: 'string' as const },
      refines: { type: 'string' as const },
      mirror: { type: 'string' as const },
      issues: { type: 'string' as const },
      ...ALIAS_OPTION,
    },
    optionNotes: ALIAS_SET_OPTION_NOTE,
    positionals: { min: 1, max: 1 },
    run: (args) =>
      runSet({
        dataDir: str(args.values['data-dir']),
        positional: args.positionals,
        name: args.values.name as string | undefined,
        description: args.values.description as string | undefined,
        refines: args.values.refines as string | undefined,
        mirror: args.values.mirror as string | undefined,
        issues: args.values.issues as string | undefined,
        alias: args.values.alias as string | undefined,
      }),
  },
  {
    name: 'fork',
    usage: ['fork <owner>/<name> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>] [--clone [--dir <path>]]'],
    summary: 'fork a public practice into your account',
    notes: [
      'a copy of its public versions you can edit; --private keeps the copy',
      "private, --mirror makes it follow the upstream's public versions instead,",
      '--clone also brings it down as a local folder; --org puts the copy',
      'under an organization (members only)',
    ],
    options: {
      name: { type: 'string' as const },
      private: { type: 'boolean' as const },
      mirror: { type: 'boolean' as const },
      clone: { type: 'boolean' as const },
      dir: { type: 'string' as const },
      ...ALIAS_OPTION,
      ...ORG_OPTION,
    },
    optionNotes: { ...ALIAS_OPTION_NOTE, ...ORG_OPTION_NOTE },
    positionals: { min: 1, max: 1 },
    run: (args) =>
      runFork({
        dataDir: str(args.values['data-dir']),
        positional: args.positionals,
        name: args.values.name as string | undefined,
        makePrivate: args.values.private === true,
        mirror: args.values.mirror === true,
        alias: args.values.alias as string | undefined,
        org: args.values.org as string | undefined,
        clone: args.values.clone === true,
        dir: args.values.dir as string | undefined,
      }),
  },
  {
    name: 'source',
    usage: ['source <hash> [--json]'],
    summary: 'which practice first registered this content on the hub',
    notes: ['provenance; a full hash — bare 64-hex is fine, prefixes are not'],
    options: { json: { type: 'boolean' as const } },
    run: (args) =>
      runSource({ dataDir: str(args.values['data-dir']), positional: args.positionals }),
  },
  {
    name: 'outdated',
    usage: ['outdated [<owner>/<name>[@branch] | <hash>] [--choose <node-hash>:<branch-hash>…]'],
    summary: "find the leaves whose upstream authors published newer versions",
    notes: [
      'no argument = the head of the practice folder you are in;',
      'leaf hashes and their declared origins go to the hub\'s lineage check',
      '(batches of 50), and only upstream=true rows come back as updates:',
      'direction "children" = a verbatim-reused leaf has a newer version,',
      '"siblings" = the origin of a rewritten leaf got a newer child',
      '',
      'interface_compatible is a hint, not a gate: true = the derived',
      '*what you need / what you get* lists are word-for-word equal (directly',
      'substitutable), false = look before replacing; while a choice in the new',
      'version is undecided the key is absent and the row carries choices_needed',
      '(--choose <node-hash>:<branch-hash>, repeatable, prefixes ≥4 hex OK)',
      '',
      'apply an update: GET /api/v1/pop/<latest_hash>, replace the leaf verbatim,',
      '`practi commit` (origin is written automatically), `practi push`',
    ],
    options: {
      choose: { type: 'string' as const },
      dir: { type: 'string' as const },
    },
    optionNotes: {
      choose: '<node-hash>:<branch-hash> — derive the interface along this selection when comparing (repeatable)',
    },
    positionals: { max: 1 },
    run: (args) =>
      runOutdated({
        positional: args.positionals,
        choose: args.values.choose as string[] | undefined,
        dir: args.values.dir as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'ls',
    usage: ['ls [<owner>] [--shared]   |   practi ls --remote [<owner>]'],
    summary: 'your working drafts, or the practices of an account on the hub',
    notes: [
      'without arguments: your working drafts — name, path, where it came from,',
      'the base revision, whether the file changed since that base and whether',
      'it was pushed (the resume surface for an agent)',
      '',
      'ls me lists your instances on the hub (private ones included);',
      'ls <owner> lists that account\'s public practices (an organization\'s when',
      'the name is no account and you are logged in); --shared lists the',
      'instances you collaborate on; --remote is a pre-1.0 alias for the hub',
      'views above',
    ],
    options: {
      json: { type: 'boolean' as const },
      remote: { type: 'boolean' as const },
      shared: { type: 'boolean' as const },
    },
    positionals: { max: 1 },
    run: (args) =>
      runDraftLs({
        dataDir: str(args.values['data-dir']),
        remote: args.values.remote === true,
        shared: args.values.shared === true,
        positional: args.positionals,
      }),
  },
  {
    name: 'collection',
    usage: ['collection <subcommand>'],
    summary: 'manage collections on the hub',
    subcommands: [
      {
        name: 'ls',
        usage: ['collection ls [<owner>] [--json]'],
        summary: "your collections on the hub, or another account's public ones",
        options: COLLECTION_OPTIONS,
        run: collectionRun('ls'),
      },
      {
        name: 'new',
        usage: ['collection new <name> [--description <text>] [--public] [--alias <n>] [--org <org>]'],
        summary: 'create a collection (private unless --public; names may be Chinese)',
        options: COLLECTION_OPTIONS,
        optionNotes: { ...ALIAS_OPTION_NOTE, ...ORG_OPTION_NOTE },
        run: collectionRun('new'),
      },
      {
        name: 'show',
        usage: ['collection show <[owner/]name> [--json]'],
        summary: 'a collection and its items, in order',
        options: COLLECTION_OPTIONS,
        run: collectionRun('show'),
      },
      {
        name: 'set',
        usage: ['collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous] [--alias <name|"">]'],
        summary: 'rename, re-describe, switch visibility',
        options: COLLECTION_OPTIONS,
        optionNotes: ALIAS_SET_OPTION_NOTE,
        run: collectionRun('set'),
      },
      {
        name: 'delete',
        usage: ['collection delete <[owner/]name> --yes'],
        summary: 'delete the collection — its practices stay',
        notes: ['--dry-run prints what would be deleted without touching the hub'],
        options: COLLECTION_OPTIONS,
        run: collectionRun('delete'),
      },
      {
        name: 'add',
        usage: ['collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror] [--alias <n>]'],
        summary: 'collect a practice; --fork / --mirror collect a fork (a mirror) of it into your account',
        options: COLLECTION_OPTIONS,
        optionNotes: ALIAS_ADD_OPTION_NOTE,
        run: collectionRun('add'),
      },
      {
        name: 'remove',
        usage: ['collection remove <[owner/]collection> <[owner/]practice|#N>'],
        summary: 'remove an item',
        notes: ['#N = the item\'s number in `collection show`'],
        options: COLLECTION_OPTIONS,
        run: collectionRun('remove'),
      },
      {
        name: 'move',
        usage: ['collection move <[owner/]collection> <[owner/]practice|#N> --to <N>'],
        summary: 'move an item to position N',
        notes: ['#N = the item\'s number in `collection show`'],
        options: COLLECTION_OPTIONS,
        run: collectionRun('move'),
      },
    ],
  },
  {
    name: 'notifications',
    usage: ['notifications [-n <limit>] [--since YYYY-MM-DD|ISO] [--until YYYY-MM-DD|ISO] [--json]'],
    summary: 'mailbox from the hub',
    notes: ['recent N, or a since/until range; YYYY-MM-DD or ISO datetime'],
    options: {
      limit: { type: 'string' as const, short: 'n' },
      since: { type: 'string' as const },
      until: { type: 'string' as const },
      json: { type: 'boolean' as const },
    },
    run: (args) => {
      const limit = args.values.limit !== undefined ? Number(args.values.limit) : undefined;
      if (limit !== undefined && !Number.isFinite(limit)) {
        throw new UsageError('--limit/-n expects a number', 'notifications [-n <limit>] [--since YYYY-MM-DD|ISO] [--until YYYY-MM-DD|ISO] [--json]');
      }
      return runNotifications({
        dataDir: str(args.values['data-dir']),
        limit,
        since: args.values.since as string | undefined,
        until: args.values.until as string | undefined,
      });
    },
  },
  {
    name: 'appeal',
    usage: ['appeal submit|list'],
    summary: 'review appeals',
    subcommands: [
      {
        name: 'submit',
        usage: ['appeal submit <owner>/<name> --root <hash> --reason <text>'],
        summary: 'file a review appeal for a rejected version',
        notes: ['the hub targets the offending pop server-side'],
        options: APPEAL_OPTIONS,
        run: (args) =>
          runAppeal({
            dataDir: str(args.values['data-dir']),
            action: 'submit',
            positional: args.positionals,
            root: args.values.root as string | undefined,
            reason: args.values.reason as string | undefined,
          }),
      },
      {
        name: 'list',
        usage: ['appeal list <owner>/<name> [--json]'],
        summary: 'your appeals for this instance + head review state',
        options: APPEAL_OPTIONS,
        run: (args) =>
          runAppeal({
            dataDir: str(args.values['data-dir']),
            action: 'list',
            positional: args.positionals,
            root: args.values.root as string | undefined,
            reason: args.values.reason as string | undefined,
          }),
      },
    ],
  },
  {
    name: 'org',
    usage: ['org <subcommand>'],
    summary: 'organizations: membership, invites and their practices',
    notes: [
      'members are owner / admin / member; invites are accepted by the invitee',
      '(`org invitations` → `org accept <id>`). Only transfer and dissolution',
      'are web-only: those two subcommands answer E_WEB_ONLY with the',
      "organization's page (<hub>/o/<org>?tab=settings); an API token cannot do",
      'them. Rename and settings (profile, publish permissions) work from the CLI —',
      'PATCH /api/v1/orgs/<org> with the org:manage scope',
    ],
    // 位置参数只写上限（2026-12-17 发版前审查）：给少了由各命令自己报更具体的原因；给多了原先被
    // 分发器静默吞掉——`org invite <org> <account> admin` 会按默认角色发出邀请并退出 0
    subcommands: [
      {
        name: 'ls',
        usage: ['org ls'],
        summary: 'the organizations you belong to, with your role in each',
        options: ORG_OPTIONS,
        positionals: { max: 0 },
        run: orgRun('ls'),
      },
      {
        name: 'show',
        usage: ['org show <org>'],
        summary: 'an organization: profile, your role, pending transfer flags',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('show'),
      },
      {
        name: 'create',
        usage: ['org create <name> [--bio <text>]'],
        summary: 'create an organization (you become its owner)',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        optionNotes: { bio: 'a short description shown on the organization page' },
        run: orgRun('create'),
      },
      {
        name: 'instances',
        usage: ['org instances <org>'],
        summary: 'the practices the organization owns',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('instances'),
      },
      {
        name: 'members',
        usage: ['org members <org>'],
        summary: 'the member roster with roles',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('members'),
      },
      {
        name: 'invite',
        usage: ['org invite <org> <account> [--role member|admin]'],
        summary: 'invite an account (default role: member) — the invitee accepts it themselves',
        options: ORG_OPTIONS,
        positionals: { max: 2 },
        optionNotes: { role: 'member or admin (default: member)' },
        run: orgRun('invite'),
      },
      {
        name: 'withdraw',
        usage: ['org withdraw <org> <id> --yes'],
        summary: 'withdraw a pending invitation',
        options: ORG_OPTIONS,
        positionals: { max: 2 },
        run: orgRun('withdraw'),
      },
      {
        name: 'role',
        usage: ['org role <org> <account> <member|admin>'],
        summary: "change a member's role",
        options: ORG_OPTIONS,
        positionals: { max: 3 },
        run: orgRun('role'),
      },
      {
        name: 'remove',
        usage: ['org remove <org> <account> --yes'],
        summary: 'remove a member (content they created there stays)',
        options: ORG_OPTIONS,
        positionals: { max: 2 },
        run: orgRun('remove'),
      },
      {
        name: 'leave',
        usage: ['org leave <org> --yes'],
        summary: 'leave the organization (the owner cannot)',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('leave'),
      },
      {
        name: 'invitations',
        usage: ['org invitations [<org>]'],
        summary: 'without <org>: invitations addressed to you; with <org>: the ones it sent (owners/admins)',
        options: ORG_OPTIONS,
        run: orgRun('invitations'),
      },
      {
        name: 'accept',
        usage: ['org accept <id>'],
        summary: 'accept an invitation addressed to you',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('accept'),
      },
      {
        name: 'reject',
        usage: ['org reject <id>'],
        summary: 'decline an invitation addressed to you',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('reject'),
      },
      {
        name: 'transfer',
        usage: ['org transfer <org>'],
        summary: 'WEB-ONLY — transfer the ownership (the command just points at the web page)',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('transfer'),
      },
      {
        name: 'dissolve',
        usage: ['org dissolve <org>'],
        summary: 'WEB-ONLY — dissolve the organization',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        run: orgRun('dissolve'),
      },
      {
        name: 'rename',
        usage: ['org rename <org> <new-name>'],
        summary: 'rename the organization — the old /o/<name> address 307-redirects to the new one',
        options: ORG_OPTIONS,
        positionals: { max: 2 },
        run: orgRun('rename'),
      },
      {
        name: 'set',
        usage: ['org set <org> [--bio <text>] [--permissions public,anonymous|none]'],
        summary: 'edit the profile / publish permissions (at least one of --bio / --permissions)',
        options: ORG_OPTIONS,
        positionals: { max: 1 },
        optionNotes: {
          bio: 'a short description shown on the organization page (up to 200 characters; "" clears it)',
          permissions:
            'what the organization may publish: a comma list of public (real-name), anonymous — or none for private content only; the whole set is replaced (owner only)',
        },
        run: orgRun('set'),
      },
    ],
  },
  {
    name: 'collaborator',
    usage: ['collaborator <subcommand>'],
    summary: "manage an instance's collaborators (viewers read and discuss, editors also push)",
    notes: ['invites are accepted by the invitee (`collaborator invitations` → `collaborator accept <id>`)'],
    // 位置参数上限同 org：给多了在分发器就拦，不发请求
    subcommands: [
      {
        name: 'list',
        usage: ['collaborator list <owner>/<name>'],
        summary: 'who collaborates on the instance, with roles',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 1 },
        run: collaboratorRun('list'),
      },
      {
        name: 'invite',
        usage: ['collaborator invite <owner>/<name> <account> [--role viewer|editor]'],
        summary: 'invite a collaborator (default viewer) — the invitee accepts it themselves',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 2 },
        optionNotes: { role: 'viewer or editor (default: viewer)' },
        run: collaboratorRun('invite'),
      },
      {
        name: 'role',
        usage: ['collaborator role <owner>/<name> <account> <viewer|editor>'],
        summary: "change a collaborator's role",
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 3 },
        run: collaboratorRun('role'),
      },
      {
        name: 'remove',
        usage: ['collaborator remove <owner>/<name> <account> --yes'],
        summary: 'remove a collaborator',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 2 },
        run: collaboratorRun('remove'),
      },
      {
        name: 'invitations',
        usage: ['collaborator invitations'],
        summary: 'instance invitations addressed to you',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 0 },
        run: collaboratorRun('invitations'),
      },
      {
        name: 'accept',
        usage: ['collaborator accept <id>'],
        summary: 'accept an instance invitation',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 1 },
        run: collaboratorRun('accept'),
      },
      {
        name: 'reject',
        usage: ['collaborator reject <id>'],
        summary: 'decline an instance invitation',
        options: COLLABORATOR_OPTIONS,
        positionals: { max: 1 },
        run: collaboratorRun('reject'),
      },
    ],
  },
  {
    name: 'transfer',
    usage: ['transfer [<owner>/<name>] --to <org> --yes'],
    summary: 'move one of your personal practices under an organization',
    notes: [
      'the address becomes <org>/<name> and the old one stops resolving;',
      'without an address the practice in the current directory is taken',
      '(needs the practice:delete scope; a matching local copy follows)',
    ],
    options: {
      to: { type: 'string' as const },
      yes: { type: 'boolean' as const },
    },
    optionNotes: { to: 'the organization to move the practice under (required)' },
    run: (args) =>
      runTransfer({
        dataDir: str(args.values['data-dir']),
        positional: args.positionals,
        to: args.values.to as string | undefined,
        yes: args.values.yes === true,
      }),
  },
  {
    name: 'visibility',
    usage: ['visibility <owner>/<name> public|private|anonymous'],
    summary: "make the instance public, revert to private, or hide your account behind the instance's anonymous address",
    notes: [
      '(needs an approved head version); versions not yet approved stay hidden',
      'from others until they pass review',
    ],
    options: { json: { type: 'boolean' as const } },
    run: (args) =>
      runVisibility({ dataDir: str(args.values['data-dir']), positional: args.positionals }),
  },
  {
    name: 'delete',
    usage: ['delete <owner>/<name> --yes [--local <dir>]'],
    summary: 'permanently delete the hub instance and its revisions',
    notes: [
      '--local also removes that practice folder (same name only)',
      '--dry-run prints what would be deleted without touching the hub',
    ],
    options: {
      yes: { type: 'boolean' as const },
      local: { type: 'string' as const },
      'dry-run': { type: 'boolean' as const },
    },
    run: (args) =>
      runDelete({
        dataDir: str(args.values['data-dir']),
        positional: args.positionals,
        yes: args.values.yes === true,
        local: str(args.values.local),
        dryRun: args.values['dry-run'] === true,
      }),
  },
];
