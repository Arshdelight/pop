import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/cli/table.js';
import { init, json, pop, tempDataDir } from './helpers.js';

/**
 * 退役面（practi 1.0 第 2 步，规格第 3 节）：本地实例模式的命令一律退出 64、
 * error.code 是 E_RETIRED、message 带指路话。每个退役命令各一条；skill import/export
 * 是子命令级指路（分发器选中子命令后接住）。全部零请求、零落盘。
 */

const LOCAL_NOTE = '(local practice folders are no longer read — their content is on the hub)';

describe('retired commands: exit 64, E_RETIRED, a pointer in the message', () => {
  it('the 1.0 retirement list points at the draft/hub workflow', async () => {
    for (const cmd of ['clone', 'commit', 'switch', 'merge', 'export', 'note', 'similar', 'web', 'gc', 'list', 'remove', 'publish']) {
      const r = await pop(tempDataDir(), [cmd]);
      expect(r.code, cmd).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code, cmd).toBe('E_RETIRED');
      expect(body.message, cmd).toContain(`\`practi ${cmd}\` was retired`);
      expect(body.message, cmd).toContain(LOCAL_NOTE);
    }
  });

  it('`remote` points at practihub.com and PRACTI_HUB_URL', async () => {
    const r = await pop(tempDataDir(), ['remote']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_RETIRED');
    expect(body.message).toContain('the hub is practihub.com');
    expect(body.message).toContain('PRACTI_HUB_URL');
  });

  it('the older retirement stubs keep their pointers (init/config/migrate/instance/…)', async () => {
    for (const cmd of ['claim', 'unclaim', 'fetch', 'repair', 'migrate', 'instance', 'practice', 'init', 'config']) {
      const r = await pop(tempDataDir(), [cmd]);
      expect(r.code, cmd).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code, cmd).toBe('E_RETIRED');
      expect(body.message, cmd).toContain(`\`practi ${cmd}\` was retired`);
    }
  });

  it('the pointers in the table and the dispatch agree (every retired entry is reachable); a replacement command rides in `hint`', async () => {
    let withHint = 0;
    for (const entry of COMMANDS) {
      if (entry.retiredPointer === undefined) continue;
      const r = await pop(tempDataDir(), [entry.name]);
      expect(r.code, entry.name).toBe(64);
      const body = json(r.stdout).error;
      expect(body.message, entry.name).toContain(entry.retiredPointer);
      // hint＝能直接执行的替代命令（没有明确替代的退役命令不带这个键）
      expect(body.hint, entry.name).toBe(entry.retiredHint);
      if (entry.retiredHint !== undefined) withHint += 1;
    }
    expect(withHint).toBeGreaterThan(5);
    expect(json((await pop(tempDataDir(), ['clone'])).stdout).error.hint).toBe('practi pull <owner>/<name>');
  });

  it('skill import/export retire at the subcommand level, with their pointer text and the command to run instead', async () => {
    for (const [sub, needle] of [
      ['import', 'practi new <name> --from <file>'],
      ['export', 'practi show <ref> --doc'],
    ] as const) {
      const r = await pop(tempDataDir(), ['skill', sub]);
      expect(r.code, sub).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code, sub).toBe('E_RETIRED');
      expect(body.message, sub).toContain(`\`practi skill ${sub}\` was retired`);
      expect(body.message, sub).toContain(needle);
      expect(body.message, sub).toContain(LOCAL_NOTE);
      expect(body.hint, sub).toBe(needle);
    }
  });

  it('retired subcommands are not advertised in the help of their parent or the general table', async () => {
    const dir = tempDataDir();
    await init(dir);
    const general = await pop(dir, ['--help']);
    const parent = await pop(dir, ['skill', '--help']);
    expect(general.code).toBe(0);
    expect(parent.code).toBe(0);
    for (const out of [general.stdout, parent.stdout]) {
      expect(out).not.toContain('skill import');
      expect(out).not.toContain('skill export');
    }
  });

  it('`practi help skill import` retires the same way (help answers for retired subcommands too)', async () => {
    const r = await pop(tempDataDir(), ['help', 'skill', 'import']);
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_RETIRED');
    expect(body.message).toContain('`practi skill import` was retired');
  });
});
