import { runLogin, runLogout, runMe } from '../../cmd/login.js';
import { runRemote } from '../../cmd/remote.js';
import { str, type CommandSpec } from '../command.js';

/** 账号与配置：登录态、账号信息、hub 地址。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行 */
export const accountCommands: CommandSpec[] = [
  {
    name: 'login',
    usage: ['login [--scopes <a b …>] [--no-open]'],
    summary: 'OAuth sign-in to the hub — credentials are stored per account',
    notes: [
      'default scopes are the six non-dangerous ones; `practice:delete` and `sub-account:manage` must be asked for explicitly.',
      'Logs in one account; credentials are stored per account and it becomes the current identity.',
      'print the authorization URL to stderr instead of opening a browser.',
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
    name: 'remote',
    usage: ['remote'],
    summary: 'retired stub — practi connects to practihub only; prints where it points',
    notes: ['`remote set`/`remove` no longer configure anything; local testing uses PRACTI_HUB_URL.'],
    run: () => runRemote(),
  },
];
