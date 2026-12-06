import { runLogin, runLogout, runMe } from '../../cmd/login.js';
import { runRemote } from '../../cmd/remote.js';
import { str, type CommandSpec } from '../command.js';

/** 账号与配置：登录态、账号信息、hub 地址。条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行 */
export const accountCommands: CommandSpec[] = [
  {
    name: 'login',
    usage: ['login [--no-open] [--reauth]'],
    summary: 'OAuth sign-in to the hub',
    notes: ['browser consent'],
    options: {
      'no-open': { type: 'boolean' as const },
      reauth: { type: 'boolean' as const },
    },
    run: (args) =>
      runLogin({
        dataDir: str(args.values['data-dir']),
        noOpen: args.values['no-open'] === true,
        reauth: args.values.reauth === true,
      }),
  },
  {
    name: 'logout',
    usage: ['logout'],
    summary: 'revoke and drop stored credentials',
    run: (args) => runLogout({ dataDir: str(args.values['data-dir']) }),
  },
  {
    name: 'me',
    usage: ['me'],
    summary: 'show the signed-in account, config home and remote',
    run: (args) => runMe({ dataDir: str(args.values['data-dir']) }),
  },
  {
    name: 'remote',
    usage: ['remote set <url> | remove'],
    summary: 'only to use another hub',
    notes: ['hub commands default to https://practihub.com (remove falls back to it)'],
    run: (args) => runRemote({ dataDir: str(args.values['data-dir']), positional: args.positionals }),
  },
];
