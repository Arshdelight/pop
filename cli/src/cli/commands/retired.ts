import type { CommandSpec } from '../command.js';

/**
 * 退役命令存根（practi 1.0 第 2 步，规格第 3 节）：只指路，没有 run。
 * 本地实例模式（实践文件夹 + .practi 链）随 1.0 退役——每条新指路话末尾带一句
 * “本地实践文件夹不再读，内容都在 hub 上”。`remote` 并入硬指路；`edit` 已复活
 * （工作稿编辑，不在本表）；`skill import/export` 的指路是子命令级（skill 条目下）。
 * `sub-account` 的旧指路在 account.ts 的存根里，保留不动。
 */
const RETIRED_LOCAL_NOTE = ' (local practice folders are no longer read — their content is on the hub)';

const POINTERS: Record<string, string> = {
  clone: `\`pull <owner>/<name>\` brings the document into a draft${RETIRED_LOCAL_NOTE}`,
  commit: `the draft is the edit — \`pull\` (or \`new\`) it, edit it, \`push\` it${RETIRED_LOCAL_NOTE}`,
  switch: `there is no local checkout — \`pull <owner>/<name>@<branch>\` picks a branch${RETIRED_LOCAL_NOTE}`,
  merge: `\`pull\` both sides, combine them in one draft, \`push\`${RETIRED_LOCAL_NOTE}`,
  export: `\`practi show <ref> --doc\`; a draft is already a plain file${RETIRED_LOCAL_NOTE}`,
  note: `discussions live on the hub — \`practi issue …\`${RETIRED_LOCAL_NOTE}`,
  similar: `\`practi search --node <keywords>\`${RETIRED_LOCAL_NOTE}`,
  web: `the reader lives on the hub — practihub.com${RETIRED_LOCAL_NOTE}`,
  gc: `drafts are plain files under <config-home>/drafts — delete what you no longer need${RETIRED_LOCAL_NOTE}`,
  remote: 'the hub is practihub.com — PRACTI_HUB_URL points the CLI elsewhere for local testing',
  // ── 老话改写（1.0 口径）──
  list: `\`practi ls\` lists your drafts, \`practi ls <owner>\` the practices on the hub${RETIRED_LOCAL_NOTE}`,
  remove: `\`practi delete <owner>/<name> --yes\`; a draft is a plain file — delete it directly${RETIRED_LOCAL_NOTE}`,
  publish: `\`practi push <draft>\`, then \`practi visibility <owner>/<name> public\`${RETIRED_LOCAL_NOTE}`,
  // ── 更早的退役存根（原话保留；1.0 起措辞里不再有本地实践文件夹）──
  claim: 'the pops registry retired — content lives on the hub now',
  unclaim: 'the pops registry retired — content lives on the hub now',
  fetch: '`pull <owner>/<name>` brings the document into a draft; fetch retired',
  repair: 'the claims ledger retired — nothing to repair',
  migrate: 'the config home is tiny — move the folder and point $PRACTI_HOME at it',
  instance: 'retired (2026-10-20) — practices live on the hub at <owner>/<name>',
  practice: 'commands are flat now: `practi new <name>` / `practi log <owner>/<name>` / ... (the practice prefix retired)',
  init: 'nothing to set up — hub commands default to practihub.com and login builds the config home on demand; `practi me` shows it',
  config: 'merged into `practi me` — it shows the account, config home and hub',
};

/** 指路话之外再给一条能直接执行的替代命令——进错误对象的 `hint`（agent 的“下一步”）；没有明确替代的不给 */
const HINTS: Record<string, string> = {
  clone: 'practi pull <owner>/<name>',
  commit: 'practi push <draft>',
  switch: 'practi pull <owner>/<name>@<branch>',
  merge: 'practi push <draft>',
  export: 'practi show <ref> --doc',
  note: 'practi issue new <ref> --title "<title>"',
  similar: 'practi search --node <keywords>',
  list: 'practi ls',
  remove: 'practi delete <owner>/<name> --yes',
  publish: 'practi push <draft>',
  fetch: 'practi pull <owner>/<name>',
};

export const retiredCommands: CommandSpec[] = Object.entries(POINTERS).map(([name, pointer]) => ({
  name,
  retiredPointer: pointer,
  ...(HINTS[name] !== undefined ? { retiredHint: HINTS[name] } : {}),
}));
