import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chainOf, init, json, runIn, tempDataDir, writeDoc } from './helpers.js';

/**
 * practi new 的名字规则（2026-12-14 命名放开）：本地诞生与 --file hub 直建共用
 * @arshdelight/pop-sdk/names 的同一份预检——1-40 码点、任何语言的文字与数字开头、
 * 组合符号、中段可有连字符/下划线；入口归一（trim→NFKC→小写），文件夹、工作文件、
 * chain.json 从诞生起就记归一值（首推即过，hub 不再是第一道闸）。旧规则（1-63 位
 * ASCII）下的 64 位合法名、带点名字现在本地 64 用法错立拒。这里只测本地分支
 * （不连 hub，不需要登录）。
 */

describe('practi new 的名字规则', () => {
  it('中文名诞生：文件夹 绿茶/、绿茶.json、chain.name 绿茶', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const seed = writeDoc(parent, 'seed.json', { name: '怎么泡绿茶', content: 'Boil, steep, pour.' });
    // 带 --base 才有首版与工作文件（裸 new 只诞生文件夹与 .practi/，工作文件首 commit 才落）
    const r = await runIn(parent, home, ['new', '绿茶', '--base', seed]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout).practice).toBe('绿茶');
    const repo = path.join(parent, '绿茶');
    expect(fs.existsSync(repo)).toBe(true);
    expect(fs.existsSync(path.join(repo, '绿茶.json'))).toBe(true);
    expect(chainOf(repo).name).toBe('绿茶');
    expect(r.stderr).toContain('cd 绿茶');
  });

  it('new Tea：入口归一成 tea——文件夹、工作文件、chain 一开始就一致', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const r = await runIn(parent, home, ['new', 'Tea']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(json(r.stdout).practice).toBe('tea');
    const repo = path.join(parent, 'tea');
    expect(fs.existsSync(repo)).toBe(true);
    expect(chainOf(repo).name).toBe('tea'); // 文件系统在 Windows 上不分大小写，只验归一值落盘
  });

  it('旧规则的 64 位合法名现在 64 用法错（> 40 码点），目录不诞生', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const r = await runIn(parent, home, ['new', 'a'.repeat(64)]);
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
    expect(json(r.stdout).error.message).toContain('1-40');
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('41 码点与带点名字立拒（got 带原字面），目录不诞生', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const long = await runIn(parent, home, ['new', '茶'.repeat(41)]);
    expect(long.code).toBe(64);
    expect(json(long.stdout).error.code).toBe('E_USAGE');

    const dotted = await runIn(parent, home, ['new', '有.点']);
    expect(dotted.code).toBe(64);
    expect(json(dotted.stdout).error.code).toBe('E_USAGE');
    expect(json(dotted.stdout).error.message).toContain('有.点');
    expect(fs.readdirSync(parent)).toEqual([]);
  });
});
