import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { init, json, pop, tempDataDir } from './helpers.js';

/**
 * hub 地址（2026-12-06）：practi 只连 practihub，地址由 PRACTI_HUB_URL 给（只给本地测试用），
 * 不设就是官方地址。`practi remote` 是退役存根——不再能改地址，practi.json 里的 remote 键
 * 读时丢弃。断言面用 `practi remote` 存根（它打印 hubUrl() 的取值，不联网）。
 */

describe('hub 地址：PRACTI_HUB_URL 与 remote 存根', () => {
  let savedHub: string | undefined;

  beforeEach(() => {
    savedHub = process.env.PRACTI_HUB_URL;
  });

  afterEach(() => {
    if (savedHub === undefined) delete process.env.PRACTI_HUB_URL;
    else process.env.PRACTI_HUB_URL = savedHub;
  });

  it('不设 → 官方地址 https://practihub.com', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: undefined } });
    expect(r.code).toBe(0);
    const body = json(r.stdout);
    expect(body).toEqual({ deprecated: true, command: 'remote', hub: 'https://practihub.com', use: 'PRACTI_HUB_URL' });
    expect(r.stderr).toContain('PRACTI_HUB_URL');
  });

  it('http 回环（127.0.0.1 / localhost）接受，尾斜杠去掉', async () => {
    const dir = tempDataDir();
    await init(dir);
    const a = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: 'http://127.0.0.1:54321/' } });
    expect(a.code).toBe(0);
    expect(json(a.stdout).hub).toBe('http://127.0.0.1:54321');
    const b = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: 'http://localhost:54321' } });
    expect(b.code).toBe(0);
    expect(json(b.stdout).hub).toBe('http://localhost:54321');
  });

  it('非回环 http、带路径、带查询串、非 http(s) → 退出 64（E_USAGE）', async () => {
    const dir = tempDataDir();
    await init(dir);
    for (const bad of ['http://example.com', 'https://practihub.com/x', 'https://practihub.com?x=1', 'ftp://practihub.com']) {
      const r = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: bad } });
      expect(r.code, bad).toBe(64);
      expect(json(r.stdout).error.code, bad).toBe('E_USAGE');
    }
  });

  it('垃圾串 → 退出 64（E_USAGE）', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: 'not a url' } });
    expect(r.code).toBe(64);
    expect(json(r.stdout).error.code).toBe('E_USAGE');
  });

  it('`practi remote set <url>`：退出 0、打印存根 JSON，不改变连哪里；practi.json 的 remote 键不读', async () => {
    const dir = tempDataDir();
    await init(dir);
    // 数据目录里先放一份带 remote 键的 practi.json（旧布局的残留）
    fs.writeFileSync(path.join(dir, 'practi.json'), JSON.stringify({ schema: 1, remote: { url: 'http://127.0.0.1:9' } }, null, 2));

    const r = await pop(dir, ['remote', 'set', 'http://127.0.0.1:1'], { env: { PRACTI_HUB_URL: undefined } });
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({ deprecated: true, command: 'remote', hub: 'https://practihub.com', use: 'PRACTI_HUB_URL' });

    // 随后再问连哪里：仍是官方地址——remote set 没改任何东西，practi.json 也没被读
    const again = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: undefined } });
    expect(json(again.stdout).hub).toBe('https://practihub.com');
    // PRACTI_HUB_URL 仍在它该在的地方起作用
    const envd = await pop(dir, ['remote'], { env: { PRACTI_HUB_URL: 'http://127.0.0.1:54321' } });
    expect(json(envd.stdout).hub).toBe('http://127.0.0.1:54321');
  });
});
