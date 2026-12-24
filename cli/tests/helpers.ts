import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';

/**
 * Test helpers: every test spawns the real CLI as a subprocess, exercising the
 * shipped surface (arg parsing, exit codes, stdout/stderr) rather than
 * internal functions. Filesystem state is asserted with plain node fs.
 *
 * practi 1.0：配置家（凭据 + drafts/ + blobs/）是唯一的本地状态——全部命令走
 * pop(cfgHome, args)（--data-dir 指配置家）；hub 指向用 PRACTI_HUB_URL（useHubUrl）。
 * （本地实例模式的 runIn/chainOf 等文件夹夹具随第 2 步退役删除。）
 */

const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The CLI entry we spawn — src, via the tsx loader (a cli devDependency). */
const require = createRequire(import.meta.url);
const TSX_LOADER = pathToFileURL(require.resolve('tsx')).href;

/** The CLI entry we spawn */
export const CLI_ENTRY = path.join(CLI_ROOT, 'src', 'index.ts');

export interface PopResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface PopOptions {
  /** stdin for the child; empty by default so stdin-reading commands see EOF immediately, never hang */
  input?: string;
  /** Extra/overridden child env. Applied last; an undefined value drops the key. */
  env?: Record<string, string | undefined>;
}

/**
 * Config-home commands: data-dir isolation, doubly enforced (--data-dir + PRACTI_HOME).
 * dataDir=null spawns a bare run.
 */
export async function pop(dataDir: string | null, args: string[], opts: PopOptions = {}): Promise<PopResult> {
  const argv = dataDir === null ? [...args] : [...args, '--data-dir', dataDir];
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--import', TSX_LOADER, CLI_ENTRY, ...argv],
      {
        cwd: CLI_ROOT,
        env: {
          ...process.env,
          ...(dataDir === null ? {} : { PRACTI_HOME: dataDir }),
          // 禁版本注入：裸跑（dataDir=null）解析到的是真实配置家，不关就会
          // 真联网并写用户的 ~/.practi/version-check.json（测试不联网、不碰真实工作区）
          PRACTI_NO_VERSION_CHECK: '1',
          ...opts.env,
        },
        windowsHide: true,
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') reject(err);
        else resolve({ code: err ? err.code : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    child.stdin.on('error', () => {}); // EPIPE when the child never reads — fine
    child.stdin.end(opts.input ?? '');
  });
}

/** tempDataDir() 建过的配置家，由下面的 afterAll 统一删掉。原先从不清理：每跑一遍全量，
 *  os.tmpdir() 里就多出两千来个 practi-test-*（2026-12-24 清过一次，积了 3.8 万个）。 */
const tempDirs: string[] = [];

// 本模块在测试文件收集阶段被 import，钩子挂在那个文件的根套件上——每个测试文件跑完删自己建的
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 删不掉（Windows 上偶发的 EBUSY／EPERM）就留着：只是临时目录，不值得让测试变红
    }
  }
});

export function tempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practi-test-'));
  tempDirs.push(dir);
  return dir;
}

/* ── hub 指向（2026-12-06）：连哪由 PRACTI_HUB_URL 决定。
 *   pop() 把 process.env 传给子进程，所以测试进程里设好即可；restoreHubUrl()
 *   在 afterAll 里恢复原值（原来是 undefined 就删键），不污染同进程的其它测试文件。 */

let savedHubUrl: string | undefined;
let hubUrlCaptured = false;

export function useHubUrl(baseUrl: string): void {
  if (!hubUrlCaptured) {
    savedHubUrl = process.env.PRACTI_HUB_URL;
    hubUrlCaptured = true;
  }
  process.env.PRACTI_HUB_URL = baseUrl;
}

export function restoreHubUrl(): void {
  if (!hubUrlCaptured) return;
  if (savedHubUrl === undefined) delete process.env.PRACTI_HUB_URL;
  else process.env.PRACTI_HUB_URL = savedHubUrl;
  hubUrlCaptured = false;
}

/** 命令输出是 JSON（2026-12-06 起） */
export function json(stdout: string): any {
  return JSON.parse(stdout);
}

/**
 * A config home for tests. `practi init` retired (2026-11-27): hub commands default
 * to practihub.com and login builds the home on demand — so tests just
 * create the directory. (Kept async: call sites all `await init(dir)`.)
 */
export async function init(dataDir: string): Promise<void> {
  fs.mkdirSync(dataDir, { recursive: true });
}

/** The sha256 of bytes, as POP writes it everywhere */
export function sha256(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Write a JSON document and return its absolute path (the parent directory is created on demand) */
export function writeDoc(dir: string, name: string, doc: unknown): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  return file;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}
