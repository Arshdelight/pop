import type { CommandSpec } from '../command.js';

/**
 * 退役命令存根（2026-10-20 转实践文件夹模型，后有小批增补）：只指路，没有 run。
 * 指路话原样搬自原 index.ts 的 retired()；`practi config` 里“config home and remote”
 * 这一版先不动（4a-2 退役 remote 时再改）。
 */
const POINTERS: Record<string, string> = {
  edit: 'the working file IS the edit — open <name>.json with any editor, then `practi commit -m "..."`',
  list: 'practices are folders — browse them in your file manager, or `practi ls` for the overview',
  remove: 'a practice folder is self-contained — deleting the folder removes the practice (the hub copy stays)',
  claim: 'the pops registry retired — content lives in practice folders now',
  unclaim: 'the pops registry retired — content lives in practice folders now',
  publish: 'two steps now: `practi commit -m "..."` then `practi push`',
  fetch: 'clone brings the full chain; fetch retired',
  repair: 'the claims ledger retired — nothing to repair',
  migrate: 'the config home is tiny — move the folder and point $PRACTI_HOME at it',
  instance: 'retired by the practice-folder model (2026-10-20)',
  practice: 'commands are flat now: `practi new <name>` / `practi log` / ... (the practice prefix retired)',
  init: 'nothing to set up — hub commands default to practihub.com and login builds the config home on demand; `practi me` shows it',
  config: 'merged into `practi me` — it shows the account, config home and remote',
};

export const retiredCommands: CommandSpec[] = Object.entries(POINTERS).map(([name, pointer]) => ({
  name,
  retiredPointer: pointer,
}));
