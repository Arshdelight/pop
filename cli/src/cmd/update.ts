import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CLI_VERSION } from '../version.js';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT } from '../cli/errors.js';

export const PKG = '@arshdelight/practi';

export interface UpdateOpts {
  dataDir?: string;
}

/** npm.cmd only as a fallback — .cmd files need shell:true on modern Node (DEP0190) */
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * How to invoke npm from this Node: DEP0190 (node ≥18.20/20.12) makes spawning
 * .cmd/.bat without shell:true throw EINVAL, so on Windows we bypass the shim
 * entirely and run the npm-cli.js that ships inside process.execPath's Node —
 * exactly what the npm.cmd shim does internally. Non-standard layouts without
 * that file fall back to npm.cmd with shell:true.
 */
export function npmInvocation(): { cmd: string; prefixArgs: string[]; shell: boolean } {
  if (process.platform === 'win32') {
    const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cli)) return { cmd: process.execPath, prefixArgs: [cli], shell: false };
    return { cmd: NPM, prefixArgs: [], shell: true };
  }
  return { cmd: NPM, prefixArgs: [], shell: false };
}

export function npmOut(args: string[]): string {
  const { cmd, prefixArgs, shell } = npmInvocation();
  const r = spawnSync(cmd, [...prefixArgs, ...args], { encoding: 'utf8', shell });
  return (r.stdout ?? '').trim();
}

/** 点分数值比较：a>b 返回 1，a<b 返回 -1，相等返回 0 */
export function cmpSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * practi update：向 registry 查 latest，比当前新就 npm install -g 自更新。
 * stdout 只有一个 JSON 值 { current, latest, status, log? }；检测过程的话走 stderr。
 * dev 安装（npm link 的符号链接）会被 registry 安装覆盖——检测到时先警告。
 * Windows 的安装是脱钩的后台进程：调用方 shell 正解释执行 practi 的 bin
 * shim（句柄开着），原地 npm 重写必失败；后台进程等本命令链退出后落盘，
 * 输出追加到临时目录日志（detached 进程不再共享 console，时序也不可靠）。
 */

/** version-check.json 缓存路径（缓存生命周期归 update 管——version-check 依赖本模块，反向 import 会成环） */
export function versionCheckCachePath(dataDir: string): string {
  return path.join(dataDir, 'version-check.json');
}

/** 清掉版本检测缓存：update 落地后旧缓存里的 latest 已 ≤ 新当前版，不清会提示「0.23.0 → 0.23.0」 */
export function clearVersionCheckCache(dataDir?: string): void {
  try {
    fs.rmSync(versionCheckCachePath(dataDir ?? defaultDataDir()), { force: true });
  } catch { /* 清不掉只影响下次多测一次，不阻塞 */ }
}

export async function runUpdate(opts: UpdateOpts): Promise<number> {
  const registry = npmOut(['config', 'get', 'registry']) || 'https://registry.npmjs.org';
  hint(`checking ${registry} for ${PKG} …`);
  let res: Response;
  try {
    res = await fetch(`${registry.replace(/\/+$/, '')}/${PKG.replace('/', '%2F')}`);
  } catch (e) {
    // update 连的是 npm registry，不是 hub：失败用自己的码，别让 agent 误以为 hub 不通
    throw new CliError('E_UPDATE_FAILED', `cannot reach the npm registry (${registry}) — ${(e as Error).message}`, EXIT.FAILED);
  }
  if (!res.ok) {
    throw new CliError('E_UPDATE_FAILED', `registry returned HTTP ${res.status}`, EXIT.FAILED);
  }
  let meta: { 'dist-tags'?: { latest?: string } };
  try {
    meta = (await res.json()) as { 'dist-tags'?: { latest?: string } };
  } catch {
    throw new CliError('E_UPDATE_FAILED', 'registry response is not valid JSON', EXIT.FAILED);
  }
  const latest = meta['dist-tags']?.latest;
  if (!latest) {
    throw new CliError('E_UPDATE_FAILED', 'registry response carries no dist-tags.latest', EXIT.FAILED);
  }
  if (cmpSemver(latest, CLI_VERSION) <= 0) {
    clearVersionCheckCache(opts.dataDir); // 顺手清残留缓存（可能还挂着旧 update 态）
    printJson({ current: CLI_VERSION, latest, status: 'up-to-date' });
    return 0;
  }

  const prefix = npmOut(['prefix', '-g']);
  const installedDir = prefix ? path.join(prefix, 'node_modules', PKG) : '';
  if (installedDir && fs.existsSync(installedDir) && fs.lstatSync(installedDir).isSymbolicLink()) {
    console.error(`warning: ${installedDir} is a linked development install — updating replaces the link with a registry install`);
  }

  const { cmd, prefixArgs, shell } = npmInvocation();
  const installArgs = [...prefixArgs, 'install', '-g', `${PKG}@${latest}`];
  if (process.platform === 'win32') {
    const log = path.join(os.tmpdir(), 'practi-update.log');
    const out = fs.openSync(log, 'a');
    try {
      const child = spawn(cmd, installArgs, { detached: true, stdio: ['ignore', out, out], shell });
      child.unref();
    } catch (e) {
      fs.closeSync(out);
      throw new CliError(
        'E_UPDATE_FAILED',
        `could not start the background installer — ${(e as Error).message}`,
        EXIT.FAILED,
        undefined,
        undefined,
        `run it manually: npm install -g ${PKG}@${latest}`,
      );
    }
    fs.closeSync(out);
    clearVersionCheckCache(opts.dataDir); // 新版即将落地，旧检测缓存作废
    hint('verify with: practi --version');
    printJson({ current: CLI_VERSION, latest, status: 'installing', log });
    return 0;
  }
  // npm 安装输出不进 stdout（stdout 只装结果对象）：收下来转 stderr
  const r = spawnSync(cmd, installArgs, { stdio: ['ignore', 'pipe', 'pipe'], shell });
  if (r.stdout) process.stderr.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new CliError(
      'E_UPDATE_FAILED',
      'npm install failed',
      EXIT.FAILED,
      undefined,
      undefined,
      `run it manually: npm install -g ${PKG}@${latest}`,
    );
  }
  clearVersionCheckCache(opts.dataDir); // 新版即将落地，旧检测缓存作废
  hint('takes effect on the next run');
  printJson({ current: CLI_VERSION, latest, status: 'updated' });
  return 0;
}
