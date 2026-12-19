import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { init, json, pop, tempDataDir } from './helpers.js';

/**
 * hub 地址（2026-12-06；practi 1.0 第 2 步起 `remote` 是退役指路）：practi 只连 practihub，
 * 地址由 PRACTI_HUB_URL 给（只给本地测试用），不设就是官方地址。
 * 观测面用 `practi ls me`——hubUrl() 的校验在身份解析之前：非法 URL 在本地就 64（E_USAGE），
 * 合法 URL 走到身份解析、未登录退出 2（E_NOT_LOGGED_IN）——全程不联网（默认官方地址也不会
 * 真被请求）。
 */

describe('hub 地址：PRACTI_HUB_URL（`practi ls me` 当观测面）', () => {
  let savedHub: string | undefined;

  beforeEach(() => {
    savedHub = process.env.PRACTI_HUB_URL;
  });

  afterEach(() => {
    if (savedHub === undefined) delete process.env.PRACTI_HUB_URL;
    else process.env.PRACTI_HUB_URL = savedHub;
  });

  it('不设 → 官方地址可用（未登录走到身份解析：退出 2，不联网）', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['ls', 'me'], { env: { PRACTI_HUB_URL: undefined } });
    expect(r.code).toBe(2);
    expect(json(r.stdout).error.code).toBe('E_NOT_LOGGED_IN');
  });

  it('http 回环（127.0.0.1 / localhost，尾斜杠也是 origin）接受：未登录退出 2，零请求', async () => {
    const dir = tempDataDir();
    await init(dir);
    const a = await pop(dir, ['ls', 'me'], { env: { PRACTI_HUB_URL: 'http://127.0.0.1:54321/' } });
    expect(a.code).toBe(2);
    expect(json(a.stdout).error.code).toBe('E_NOT_LOGGED_IN');
    const b = await pop(dir, ['ls', 'me'], { env: { PRACTI_HUB_URL: 'http://localhost:54321' } });
    expect(b.code).toBe(2);
  });

  it('非回环 http、带路径、带查询串、非 http(s) → 退出 64（E_USAGE）', async () => {
    const dir = tempDataDir();
    await init(dir);
    for (const bad of ['http://example.com', 'https://practihub.com/x', 'https://practihub.com?x=1', 'ftp://practihub.com']) {
      const r = await pop(dir, ['ls', 'me'], { env: { PRACTI_HUB_URL: bad } });
      expect(r.code, bad).toBe(64);
      expect(json(r.stdout).error.code, bad).toBe('E_USAGE');
      expect(json(r.stdout).error.message, bad).toContain('PRACTI_HUB_URL');
    }
  });

  it('垃圾串 → 退出 64（E_USAGE）', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['ls', 'me'], { env: { PRACTI_HUB_URL: 'not a url' } });
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
  });

  it('`practi remote`（指路）提 PRACTI_HUB_URL，不再配置任何东西', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['remote', 'set', 'http://127.0.0.1:1'], { env: { PRACTI_HUB_URL: undefined } });
    expect(r.code).toBe(64);
    const body = json(r.stdout).error;
    expect(body.code).toBe('E_RETIRED');
    expect(body.message).toContain('PRACTI_HUB_URL');
    expect(body.message).toContain('practihub.com');
  });
});
