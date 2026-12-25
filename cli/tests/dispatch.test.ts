import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/cli/table.js';
import { init, json, pop, tempDataDir } from './helpers.js';

/**
 * 骨架面（2026-12-06）：命令表 ⇄ 总表 ⇄ 两级帮助 ⇄ 用法错退出 64。
 * 全部 spawn 真 CLI 子进程，断言 { code, stdout, stderr }；测试不联网。
 */

describe('practi dispatch: 命令表、帮助、用法错', () => {
  it('总表不漏命令：每条（含子命令）都能在 `practi --help` 里找到', async () => {
    const r = await pop(tempDataDir(), ['--help']);
    expect(r.code).toBe(0);
    for (const entry of COMMANDS) {
      if (entry.retiredPointer !== undefined) continue; // 退役命令不上总表
      const specs = (entry.subcommands ?? [entry]).filter((s) => s.retiredPointer === undefined);
      for (const spec of specs) {
        expect(r.stdout, spec.name).toContain(`practi ${spec.usage?.[0]}`);
      }
    }
  });

  it('每条有 run 的命令（含子命令）都能 --help：退出 0、首行是 usage、带 summary', async () => {
    for (const entry of COMMANDS) {
      if (entry.retiredPointer !== undefined || entry.subcommands) continue;
      // version 被 --version 捷径截走（practi version --help 印的是版本，见 basics）
      if (entry.run === undefined || entry.name === 'version') continue;
      const r = await pop(tempDataDir(), [entry.name, '--help']);
      expect(r.code, entry.name).toBe(0);
      expect(r.stdout.split('\n')[0], entry.name).toMatch(/^usage: practi /);
      expect(r.stdout, entry.name).toContain(entry.summary!);
    }
  });

  it('带子命令的父命令 --help：退出 0，列出每个（未退役的）子命令的 usage 与 summary', async () => {
    for (const entry of COMMANDS) {
      if (!entry.subcommands) continue;
      const r = await pop(tempDataDir(), [entry.name, '--help']);
      expect(r.code, entry.name).toBe(0);
      expect(r.stdout, entry.name).toContain(entry.summary!);
      for (const sub of entry.subcommands) {
        if (sub.retiredPointer !== undefined) continue; // 退役子命令不上帮助（指路见 retired.test.ts）
        expect(r.stdout, `${entry.name} ${sub.name}`).toContain(`practi ${sub.usage?.[0]}`);
        expect(r.stdout, `${entry.name} ${sub.name}`).toContain(sub.summary!);
      }
    }
  });

  it('`practi help collection add` 与 `practi collection add --help` 输出一致', async () => {
    const dir = tempDataDir();
    await init(dir);
    const viaHelp = await pop(dir, ['help', 'collection', 'add']);
    const viaFlag = await pop(dir, ['collection', 'add', '--help']);
    expect(viaHelp.code).toBe(0);
    expect(viaFlag.code).toBe(0);
    expect(viaHelp.stdout).toBe(viaFlag.stdout);
    expect(viaHelp.stdout).toContain('usage: practi collection add');
  });

  it('`practi collection` 不带子命令 → 64，message 列出全部子命令名', async () => {
    const r = await pop(tempDataDir(), ['collection']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_USAGE');
    expect(parsed.error.message).toContain('collection needs a subcommand');
    for (const name of ['ls', 'new', 'show', 'set', 'delete', 'add', 'remove', 'move']) {
      expect(parsed.error.message, name).toContain(name);
    }
    expect(parsed.error.usage).toBe('practi collection <subcommand>');
  });

  it('未知子命令 → 64，message 带完整路径', async () => {
    const r = await pop(tempDataDir(), ['collection', 'bogus']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_USAGE');
    expect(parsed.error.message).toContain('unknown subcommand: collection bogus');
  });

  it('缺位置参数 → 64，error.usage 指向正确写法', async () => {
    const r = await pop(tempDataDir(), ['set']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_USAGE');
    expect(parsed.error.usage.startsWith('practi set <ref>'), parsed.error.usage).toBe(true);
  });

  it('不认识的选项、选项缺值 → 64', async () => {
    const unknownOption = await pop(tempDataDir(), ['ls', '--bogus']);
    expect(unknownOption.code).toBe(64);
    expect(json(unknownOption.stdout).error.code).toBe('E_USAGE');

    const missingValue = await pop(tempDataDir(), ['pull', '--rev']);
    expect(missingValue.code).toBe(64);
    expect(json(missingValue.stdout).error.code).toBe('E_USAGE');
  });

  it('用法错只在 stdout 给 JSON，stderr 顶多一行指路', async () => {
    const cases: string[][] = [
      ['set'],
      ['ls', '--bogus'],
      ['pull', '--rev'],
      ['collection'],
      ['collection', 'bogus'],
      ['show'],
      ['frobnicate'],
    ];
    for (const args of cases) {
      const r = await pop(tempDataDir(), args);
      expect(r.code, args.join(' ')).toBe(64);
      expect(() => json(r.stdout), args.join(' ')).not.toThrow();
      const clean =
        r.stderr === '' || r.stderr === 'run `practi --help` to list commands\n';
      expect(clean, `${args.join(' ')} → stderr: ${JSON.stringify(r.stderr)}`).toBe(true);
    }
  });

  it('总表含 practi outcome 组（2026-12-25 由 mark 改名；--mine 形态在 practi outcome list --help 的 usage 行里）与 practi wip；outcome 与三个子命令的 --help 已由上面三个循环覆盖', async () => {
    const r = await pop(tempDataDir(), ['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('practi outcome set <hash>');
    expect(r.stdout).toContain('practi outcome unset <hash>');
    expect(r.stdout).toContain('practi outcome list <hash> [--page <n>]');
    expect(r.stdout).toContain('practi wip [on|off] [<draft>]');
    // 帮助的总表与父命令都只印每条 usage[0]；list 的第二种形态看子命令自己的 --help
    const listHelp = await pop(tempDataDir(), ['outcome', 'list', '--help']);
    expect(listHelp.code).toBe(0);
    expect(listHelp.stdout).toContain('practi outcome list --mine [--page <n>]');
  });

  it('sub-account 退役存根：不带或带任意旧子命令 → E_RETIRED、退出 64、hint 指向 practi alias', async () => {
    for (const args of [['sub-account'], ['sub-account', 'list'], ['sub-account', 'create', 'x'], ['sub-account', 'delete', 'x', '--code', '123456']]) {
      const r = await pop(tempDataDir(), args);
      expect(r.code, args.join(' ')).toBe(64);
      const body = json(r.stdout).error;
      expect(body.code, args.join(' ')).toBe('E_RETIRED');
      expect(body.message, args.join(' ')).toContain('sub-accounts are retired');
      expect(body.hint, args.join(' ')).toContain('practi alias list');
    }
  });

  it('alias 七子命令可达：未登录时各自落到命令本体（E_NOT_LOGGED_IN、退出 2），不是未知命令', async () => {
    const dir = tempDataDir();
    await init(dir);
    // avatar 的文件形态要过得去本地预检：先放一个真实扩展名的非空图片文件
    const avatarFile = path.join(dir, 'avatar.png');
    fs.writeFileSync(avatarFile, Buffer.from('PNGDATA-for-dispatch-test', 'utf8'));
    const cases: string[][] = [
      ['alias', 'list'],
      ['alias', 'create', 'my-agent'],
      ['alias', 'rename', 'old', 'new'],
      ['alias', 'delete', 'my-agent'],
      // 2026-12-17：delete 的两个新选项要接得上（不落地成未知选项的 E_USAGE）
      ['alias', 'delete', 'my-agent', '--code', '123456'],
      ['alias', 'delete', 'my-agent', '--code', '123456', '--delete-content'],
      ['alias', 'use', 'my-agent'],
      // 2026-12-17：set 的 --bio 与 avatar 子命令（两种形态）要接得上
      ['alias', 'set', 'my-agent', '--bio', 'hello'],
      ['alias', 'set', 'my-agent', '--permissions', 'public', '--bio', 'hello'],
      ['alias', 'avatar', 'my-agent', avatarFile],
      ['alias', 'avatar', 'my-agent', '--remove'],
    ];
    for (const args of cases) {
      const r = await pop(dir, args);
      expect(r.code, args.join(' ')).toBe(2);
      const body = json(r.stdout).error;
      expect(body.code, args.join(' ')).toBe('E_NOT_LOGGED_IN');
      expect(body.message, args.join(' ')).not.toContain('unknown subcommand');
    }
  });
});
