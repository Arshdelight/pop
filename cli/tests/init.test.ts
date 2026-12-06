import { describe, expect, it } from 'vitest';
import { json, pop, tempDataDir } from './helpers.js';

/**
 * 配置面（2026-12-06）：`practi init` / `practi config` 退役存根不变；`me` 未登录
 * 改为 JSON 错误、退出码 2（E_NOT_LOGGED_IN）。remote 的断言在 hub-url.test.ts
 * （remote 已是退役存根，me 不再打印 remote）。
 */
describe('retired config surface: init/config → practi me', () => {
  it('`practi init` is a retired stub: exit 64, E_RETIRED, points at `practi me`', async () => {
    const dir = tempDataDir();
    const r = await pop(dir, ['init']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_RETIRED');
    expect(parsed.error.message).toContain('`practi init` was retired');
    expect(parsed.error.message).toMatch(/`practi me`/);
  });

  it('`practi config` is a retired stub: exit 64, E_RETIRED, points at `practi me`', async () => {
    const dir = tempDataDir();
    const r = await pop(dir, ['config']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_RETIRED');
    expect(parsed.error.message).toContain('`practi config` was retired');
    expect(parsed.error.message).toMatch(/merged into `practi me`/);
  });

  it('`practi me` unsigned-in: JSON error, exit 2 (E_NOT_LOGGED_IN)', async () => {
    const dir = tempDataDir();
    const r = await pop(dir, ['me']);
    expect(r.code).toBe(2);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_NOT_LOGGED_IN');
    expect(parsed.error.message).toMatch(/not logged in/);
  });
});
