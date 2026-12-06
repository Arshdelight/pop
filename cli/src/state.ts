import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 配置家定位。文件夹模型（2026-10-20 终稿）下实例=自包含文件夹，家目录只存凭据
 * （accounts/<账号名>.json 与 practi.client.json）。旧账本 practi.json（remote 等键）
 * 已退役：不读也不删，用户磁盘上已有的文件原样留着——hub 地址只有官方一个
 * （cli/hub.ts），本地测试用 PRACTI_HUB_URL。
 */

/* --------------------------------------------------------------- */
/* Data-directory resolution — one decision, four layers of intent  */
/* --------------------------------------------------------------- */

/**
 * Persistent home pointer: `~/.practi-home`, a single absolute path. Written
 * ONLY by `practi migrate <path>`; most users never have this file.
 */
export const POINTER_FILE = '.practi-home';

export function pointerPath(home: string = os.homedir()): string {
  return path.join(home, POINTER_FILE);
}

/** A pointer counts only when the file exists, is non-empty, and its target
 *  directory exists; every other shape (stale/dangling) reads as no pointer. */
export function readPointer(home: string = os.homedir()): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(pointerPath(home), 'utf8').trim();
  } catch {
    return null;
  }
  return raw !== '' && fs.existsSync(raw) ? raw : null;
}

export function writePointer(dir: string, home: string = os.homedir()): void {
  fs.writeFileSync(pointerPath(home), `${path.resolve(dir)}\n`, 'utf8');
}

/**
 * Single source of truth for "where do I keep config and credentials".
 * Layers, strongest intent first:
 *   session     — $PRACTI_HOME (legacy $POP_HOME still honored); tests & CI
 *   persisted   — ~/.practi-home pointer (`practi migrate <path>` writes it)
 *   convention  — ~/.practi on every platform. Deliberately NOT
 *                 %APPDATA%\practi — that path belongs to the unrelated
 *                 "practi" Electron app's data on Windows.
 * `--data-dir` outranks all layers but is per-invocation, so callers resolve
 * it themselves (`opts.dataDir ?? defaultDataDir()`).
 */
export function dataDirResolution(): { dir: string; via: 'env' | 'pointer' | 'convention' } {
  if (process.env.PRACTI_HOME) return { dir: path.resolve(process.env.PRACTI_HOME), via: 'env' };
  if (process.env.POP_HOME) return { dir: path.resolve(process.env.POP_HOME), via: 'env' };
  const pointer = readPointer();
  if (pointer) return { dir: pointer, via: 'pointer' };
  const fresh = path.join(os.homedir(), '.practi');
  if (fs.existsSync(fresh)) return { dir: fresh, via: 'convention' };
  return { dir: fresh, via: 'convention' };
}

export function defaultDataDir(): string {
  return dataDirResolution().dir;
}

/** Resolution transparency: answers "why this directory" — explicit --data-dir,
 *  session env, persisted pointer, or convention.（原 `practi config` 的判定，
 *  config 退役后由 `practi me` 沿用） */
export function describeDataDir(explicit?: string): { dir: string; via: string } {
  if (explicit) return { dir: path.resolve(explicit), via: '--data-dir' };
  const r = dataDirResolution();
  const via =
    r.via === 'env'
      ? process.env.PRACTI_HOME
        ? '$PRACTI_HOME'
        : '$POP_HOME'
      : r.via === 'pointer'
        ? `pointer ${pointerPath()}`
        : 'convention';
  return { dir: r.dir, via };
}
