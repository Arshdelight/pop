import { runLogin, runLogout, runMe } from '../../cmd/login.js';
import { runApi } from '../../cmd/api.js';
import { runAccountAvatar, runAccountList, runAccountRename, runAccountSet, runAccountUse } from '../../cmd/account.js';
import { runAlias, type AliasAction } from '../../cmd/alias.js';
import { runRemote } from '../../cmd/remote.js';
import { str, type CommandArgs, type CommandSpec } from '../command.js';
import { CliError, EXIT } from '../errors.js';

/** alias 子命令共用：把解析出的 values 原样转给 runAlias */
function aliasRun(action: AliasAction) {
  return (args: CommandArgs) =>
    runAlias({
      dataDir: str(args.values['data-dir']),
      action,
      positional: args.positionals,
      permissions: args.values.permissions as string | undefined,
      bio: args.values.bio as string | undefined,
      avatarRemove: args.values.remove === true,
      code: args.values.code as string | undefined,
      deleteContent: args.values['delete-content'] === true,
    });
}

/** 账号与配置：登录态、账号信息、hub 地址。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行 */
export const accountCommands: CommandSpec[] = [
  {
    name: 'login',
    usage: ['login [--scopes <a b …>] [--no-open]'],
    summary: 'OAuth sign-in to the hub — credentials are stored per account',
    notes: [
      'default scopes are the non-dangerous ones; only `practice:delete` must be asked for explicitly.',
      'Logs in one account; credentials are stored per account and it becomes the current identity.',
      '--no-open prints the authorization URL to stderr (one JSON line) instead of opening a browser.',
    ],
    options: {
      scopes: { type: 'string' as const },
      'no-open': { type: 'boolean' as const },
      reauth: { type: 'boolean' as const },
    },
    optionNotes: {
      scopes: 'scopes to request (space- or comma-separated; repeatable values in one string)',
      reauth: 'accepted for compatibility, does nothing',
    },
    run: (args) =>
      runLogin({
        dataDir: str(args.values['data-dir']),
        noOpen: args.values['no-open'] === true,
        reauth: args.values.reauth === true,
        scopes: str(args.values['scopes']),
      }),
  },
  {
    name: 'logout',
    usage: ['logout'],
    summary: 'revoke and drop one stored identity (the current one unless --as)',
    run: (args) => runLogout({ dataDir: str(args.values['data-dir']) }),
  },
  {
    name: 'me',
    usage: ['me'],
    summary: 'show version, config home, hub and the signed-in identity (JSON)',
    run: (args) => runMe({ dataDir: str(args.values['data-dir']) }),
  },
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
    name: 'remote',
    usage: ['remote'],
    summary: 'retired stub — practi connects to practihub only; prints where it points',
    notes: ['`remote set`/`remove` no longer configure anything; local testing uses PRACTI_HUB_URL.'],
    run: () => runRemote(),
  },
  {
    name: 'account',
    usage: ['account <rename|set|avatar|list|use>'],
    summary: 'rename the signed-in account, edit its profile and avatar, switch stored identities',
    subcommands: [
      {
        name: 'rename',
        usage: ['account rename <new-name> [--code <code>]'],
        summary:
          "rename your own account; without --code it only sends an SMS code to the main account's phone, with --code it renames",
        notes: [
          'the code is sent to the main account\'s phone and is valid for 5 minutes; rerun with --code <code> to rename.',
          'credentials keep working after the rename; old addresses (old account name / practice names) keep resolving until someone else registers the old name.',
        ],
        options: { code: { type: 'string' as const } },
        optionNotes: { code: 'the 6-digit code from the SMS' },
        positionals: { min: 1, max: 1 },
        run: (args) =>
          runAccountRename({
            dataDir: str(args.values['data-dir']),
            positional: args.positionals,
            code: args.values.code as string | undefined,
          }),
      },
      {
        name: 'set',
        usage: ['account set [--bio <text>]'],
        summary: "edit the signed-in account's profile bio (the account name is the only name attribute — nicknames are retired)",
        notes: [
          'an empty --bio string clears the field; limits are the hub web app\'s: bio up to 100 characters.',
          'needs the profile:write scope (an access key carries all scopes).',
        ],
        options: {
          bio: { type: 'string' as const },
        },
        optionNotes: {
          bio: 'the profile bio, up to 100 characters; "" clears it',
        },
        run: (args) =>
          runAccountSet({
            dataDir: str(args.values['data-dir']),
            bio: args.values.bio as string | undefined,
          }),
      },
      {
        name: 'avatar',
        usage: ['account avatar <file>'],
        summary: 'upload a profile picture (png, jpeg, webp or gif, up to 5 MB); the hub crops it to a square and reviews it',
        positionals: { min: 1, max: 1 },
        run: (args) =>
          runAccountAvatar({
            dataDir: str(args.values['data-dir']),
            positional: args.positionals,
          }),
      },
      {
        name: 'list',
        usage: ['account list'],
        summary: 'the identities stored on this machine, with the current one marked',
        run: (args) => runAccountList({ dataDir: str(args.values['data-dir']) }),
      },
      {
        name: 'use',
        usage: ['account use <name>'],
        summary: 'make a stored identity the current one (later commands run as it unless --as)',
        positionals: { min: 1, max: 1 },
        run: (args) =>
          runAccountUse({
            dataDir: str(args.values['data-dir']),
            positional: args.positionals,
          }),
      },
    ],
  },
  {
    name: 'alias',
    usage: ['alias <list|create|rename|set|avatar|delete|use>'],
    summary: 'manage the signing names (aliases) your account publishes content under',
    subcommands: [
      {
        name: 'list',
        usage: ['alias list'],
        summary: 'your aliases, with publish permissions, bio/avatar and per-alias content counts',
        run: aliasRun('list'),
      },
      {
        name: 'create',
        usage: ['alias create <name>'],
        summary: 'create an alias — a signing name under your account (letters first, 1-20 characters)',
        positionals: { min: 1, max: 1 },
        run: aliasRun('create'),
      },
      {
        name: 'rename',
        usage: ['alias rename <old> <new>'],
        summary: 'rename an alias; old addresses keep resolving (they redirect to the new name)',
        positionals: { min: 2, max: 2 },
        run: aliasRun('rename'),
      },
      {
        name: 'set',
        usage: ['alias set <name> [--permissions <comma-list|none>] [--bio <text>]'],
        summary: 'change what the alias may publish and set its profile bio — its content keeps its current state either way',
        notes: [
          'give at least one of --permissions / --bio; both go out in one PATCH.',
          'an empty --bio string clears the alias\'s bio (it then falls back to the main account\'s); up to 100 characters.',
        ],
        options: { permissions: { type: 'string' as const }, bio: { type: 'string' as const } },
        optionNotes: {
          permissions:
            'what the alias may publish: a comma list of public (real-name), anonymous — or none for private content only; the whole set is replaced',
          bio: 'the alias\'s profile bio, up to 100 characters; "" clears it',
        },
        positionals: { min: 1, max: 1 },
        run: aliasRun('set'),
      },
      {
        name: 'avatar',
        usage: ['alias avatar <name> <file>', 'alias avatar <name> --remove'],
        summary:
          'upload the alias\'s own profile picture (png, jpeg, webp or gif, up to 5 MB) — or --remove to drop it and fall back to the main account\'s',
        notes: [
          'an alias without its own avatar shows the main account\'s picture; removing an unset avatar succeeds (idempotent).',
        ],
        options: { remove: { type: 'boolean' as const } },
        optionNotes: {
          remove: 'drop the alias\'s own avatar (falls back to the main account\'s); a file and --remove are mutually exclusive',
        },
        positionals: { min: 1, max: 2 },
        run: aliasRun('avatar'),
      },
      {
        name: 'delete',
        usage: ['alias delete <name> [--code <code>] [--delete-content]'],
        summary:
          'delete an alias — without --code it only sends an SMS code to your phone, with --code it deletes; its content reverts to the main account name unless --delete-content',
        notes: [
          'the code is sent to your account\'s phone and is valid for 5 minutes; rerun with --code <code> to delete.',
          '--delete-content removes the practices and collections under the alias along with it (default: they revert to the main account name); old /u/<alias>/… addresses stop resolving either way.',
        ],
        options: { code: { type: 'string' as const }, 'delete-content': { type: 'boolean' as const } },
        optionNotes: {
          code: 'the 6-digit code from the SMS',
          'delete-content': 'delete the alias\'s practices and collections along with it, instead of reverting them to the main account name',
        },
        positionals: { min: 1, max: 1 },
        run: aliasRun('delete'),
      },
      {
        name: 'use',
        usage: ['alias use <name>'],
        summary: 'record the default signature this machine signs content with (the main account name or "" clears it)',
        notes: [
          'purely local (writes the signature store, no hub call); the name is not checked against the hub — a typo surfaces as E_ALIAS_NOT_FOUND on the next publish.',
        ],
        positionals: { min: 1, max: 1 },
        run: aliasRun('use'),
      },
    ],
  },
  {
    name: 'sub-account',
    usage: ['sub-account <list|create|rotate-ak|revoke|set-cap|delete>'],
    summary: 'RETIRED — sub-accounts no longer exist',
    // 旧子命令的旧选项（--cap、--code）仍留在选项袋里：老脚本带旗调用也能穿过解析、
    // 落到下面的退役错误，而不是泛化 E_USAGE
    options: { cap: { type: 'string' as const }, code: { type: 'string' as const } },
    // 保留命令名是为了老脚本的错误可读：未知命令只有泛化 E_USAGE，存根给指向性 hint。
    // 单一 run：六个旧子命令无论怎么调用，一律同一个退役错误
    run: () => {
      throw new CliError(
        'E_RETIRED',
        'sub-accounts are retired — signing names are `practi alias …`; credentials come from `practi login`',
        EXIT.USAGE,
        undefined,
        undefined,
        'run `practi alias list` to see your aliases, `practi login` to sign in',
      );
    },
  },
];
