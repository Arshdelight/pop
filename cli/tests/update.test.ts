import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * practi update 的 stdout 结果对象 { current, latest, status, log? }。
 * npm 子进程（spawnSync/spawn）与 registry fetch 全 mock——测试不联网、不装包。
 * npm 安装的输出不允许进 stdout（status=updated/installing 的路径上顺手验证）。
 */

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: () => {} })),
  spawnSync: vi.fn(() => ({ status: 0, stdout: 'https://registry.test', stderr: '' })),
}));

import { runUpdate } from '../src/cmd/update.js';
import { CLI_VERSION } from '../src/version.js';

function stubRegistry(latest: string): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ 'dist-tags': { latest } }),
  })));
}

/** 抓 printJson 写进 stdout 的那一个 JSON 值 */
async function captureStdout(run: () => Promise<number>): Promise<{ rc: number; out: any; stderrText: string }> {
  const chunks: string[] = [];
  const errChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const errWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const rc = await run();
    return { rc, out: JSON.parse(chunks.join('')), stderrText: errChunks.join('') + errLog.mock.calls.map((c) => String(c[0])).join('') };
  } finally {
    vi.mocked(process.stdout.write).mockRestore();
    errSpy.mockRestore();
    errLog.mockRestore();
    errWarn.mockRestore();
    void origOut;
    void origErr;
  }
}

function bump(v: string): string {
  const [a, b, c] = v.split('.').map(Number);
  return `${a}.${b + 1}.${c}`;
}

describe('practi update: the status object', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(__dirname, '.upd-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('registry latest <= current → status up-to-date, no log key', async () => {
    stubRegistry(CLI_VERSION);
    const { rc, out } = await captureStdout(() => runUpdate({ dataDir: home }));
    expect(rc).toBe(0);
    expect(out).toEqual({ current: CLI_VERSION, latest: CLI_VERSION, status: 'up-to-date' });
  });

  it('registry latest > current → installs (npm output never reaches stdout)', async () => {
    stubRegistry(bump(CLI_VERSION));
    const { rc, out, stderrText } = await captureStdout(() => runUpdate({ dataDir: home }));
    expect(rc).toBe(0);
    expect(out.current).toBe(CLI_VERSION);
    expect(out.latest).toBe(bump(CLI_VERSION));
    // Windows 走脱钩后台进程（installing + 日志路径）；非 Windows 同步装完（updated）
    if (process.platform === 'win32') {
      expect(out.status).toBe('installing');
      expect(typeof out.log).toBe('string');
    } else {
      expect(out.status).toBe('updated');
      expect('log' in out).toBe(false);
    }
    // npm 的 stdout/stderr 全部被挪到 stderr，stdout 里只有结果对象
    expect(stderrText).not.toBe('');
  });

  it('registry HTTP failure / network failure / bad response → E_UPDATE_FAILED (update talks to npm, not the hub)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502 })));
    await expect(runUpdate({ dataDir: home })).rejects.toMatchObject({ code: 'E_UPDATE_FAILED', message: expect.stringContaining('HTTP 502') });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed: registry unreachable'); }));
    await expect(runUpdate({ dataDir: home })).rejects.toMatchObject({ code: 'E_UPDATE_FAILED' });
  });

  it('registry response without dist-tags.latest → E_UPDATE_FAILED', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    await expect(runUpdate({ dataDir: home })).rejects.toMatchObject({ code: 'E_UPDATE_FAILED', message: expect.stringContaining('dist-tags') });
  });
});
