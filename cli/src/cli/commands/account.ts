import { runLogin, runLogout, runMe } from '../../cmd/login.js';
import { runApi } from '../../cmd/api.js';
import { runAccountAvatar, runAccountList, runAccountRename, runAccountSet, runAccountUse } from '../../cmd/account.js';
import { runSubAccount, type SubAccountAction } from '../../cmd/sub-account.js';
import { runRemote } from '../../cmd/remote.js';
import { str, type CommandArgs, type CommandSpec } from '../command.js';

/** sub-account 子命令共用：把解析出的 values 原样转给 runSubAccount */
function subAccountRun(action: SubAccountAction) {
  return (args: CommandArgs) =>
    runSubAccount({
      dataDir: str(args.values['data-dir']),
      action,
      positional: args.positionals,
      cap: args.values.cap as string | undefined,
      code: args.values.code as string | undefined,
    });
}

/** 账号与配置：登录态、账号信息、hub 地址。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行 */
export const accountCommands: CommandSpec[] = [
  {
    name: 'login',
    usage: ['login [--scopes <a b …>] [--no-open]'],
    summary: 'OAuth sign-in to the hub — credentials are stored per account',
    notes: [
      'default scopes are the six non-dangerous ones; `practice:delete` and `sub-account:manage` must be asked for explicitly.',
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
          "rename your own account (a sub-account renames itself); without --code it only sends an SMS code to the main account's phone, with --code it renames",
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
        usage: ['account set [--bio <text>] [--display-name <name>]'],
        summary: "edit the signed-in account's profile — bio and display name (the hub's profileUsername, not the login name)",
        notes: [
          'give at least one of --bio / --display-name; an empty string clears the field.',
          "limits are the hub web app's: bio up to 100 characters; display name up to 30 — Chinese characters, letters, digits and \"_\".",
          'needs the profile:write scope (an access key carries all scopes).',
        ],
        options: {
          bio: { type: 'string' as const },
          'display-name': { type: 'string' as const },
        },
        optionNotes: {
          bio: 'the profile bio, up to 100 characters; "" clears it',
          'display-name': 'the display name, up to 30 characters; "" clears it',
        },
        run: (args) =>
          runAccountSet({
            dataDir: str(args.values['data-dir']),
            bio: args.values.bio as string | undefined,
            displayName: args.values['display-name'] as string | undefined,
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
    name: 'sub-account',
    usage: ['sub-account <list|create|rotate-ak|revoke|set-cap|delete>'],
    summary: 'manage sub-accounts of the main account (needs the sub-account:manage scope)',
    subcommands: [
      {
        name: 'list',
        usage: ['sub-account list'],
        summary: 'the sub-accounts of this account, with key prefixes and caps',
        run: subAccountRun('list'),
      },
      {
        name: 'create',
        usage: ['sub-account create <name> [--cap <bytes>]'],
        summary: 'create a sub-account, store its access key as a new identity and make it current',
        notes: [
          'the access key is shown once — it is stored in the identity file; the new identity is a sub-account identity (an AK, never refreshed).',
        ],
        options: { cap: { type: 'string' as const } },
        optionNotes: { cap: 'storage cap for the sub-account, in bytes' },
        positionals: { min: 1, max: 1 },
        run: subAccountRun('create'),
      },
      {
        name: 'rotate-ak',
        usage: ['sub-account rotate-ak <name>'],
        summary:
          'issue a new access key (the old one stops working immediately); updates the stored identity if there is one',
        positionals: { min: 1, max: 1 },
        run: subAccountRun('rotate-ak'),
      },
      {
        name: 'revoke',
        usage: ['sub-account revoke <name>'],
        summary: 'revoke all credentials of a sub-account (sessions, CLI tokens, access key)',
        positionals: { min: 1, max: 1 },
        run: subAccountRun('revoke'),
      },
      {
        name: 'set-cap',
        usage: ['sub-account set-cap <name> <bytes|none>'],
        summary: "set or clear the sub-account's storage cap in bytes (none = no extra cap)",
        positionals: { min: 2, max: 2 },
        run: subAccountRun('set-cap'),
      },
      {
        name: 'delete',
        usage: ['sub-account delete <name> [--code <code>]'],
        summary:
          "delete a sub-account; without --code it only sends an SMS code to the main account's phone, with --code it deletes",
        notes: [
          "the code is sent to the main account's phone and is valid for 5 minutes; rerun with --code <code> to delete.",
        ],
        options: { code: { type: 'string' as const } },
        positionals: { min: 1, max: 1 },
        run: subAccountRun('delete'),
      },
    ],
  },
];
