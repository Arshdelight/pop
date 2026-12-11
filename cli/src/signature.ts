import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, currentIdentityName } from './credentials.js';

/**
 * 署名存储（2026-12-11 别名署名）：本机“当前署名”按账号名记一份，创建型命令不带
 * --alias 时用它决定以哪个别名署名。文件在 <dataDir>/accounts/signature.json，形状
 * {"schema": 1, "signatures": {"<账号名小写>": "<别名名>"}}；文件不含 username 键，
 * listIdentityNames 不会把它误当身份。写入一律原子（复用 credentials.ts 的 atomicWrite）。
 */

const SIGNATURE_FILE = 'signature.json';

function signaturePath(dataDir: string): string {
  return path.join(dataDir, 'accounts', SIGNATURE_FILE);
}

/** 读署名表；文件不在/形状不对/条目残缺按没有处理 */
function readSignatures(dataDir: string): Record<string, string> {
  let rec: unknown;
  try {
    rec = JSON.parse(fs.readFileSync(signaturePath(dataDir), 'utf8'));
  } catch {
    return {};
  }
  const map = (rec as { signatures?: unknown } | null)?.signatures;
  if (typeof map !== 'object' || map === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
    if (k !== '' && typeof v === 'string') out[k] = v;
  }
  return out;
}

/** 写（或清）一个账号的署名记录：alias=null 删键（回主名），否则记小写别名名 */
export function writeSignature(dataDir: string, accountLower: string, alias: string | null): void {
  const map = readSignatures(dataDir);
  if (alias === null) delete map[accountLower];
  else map[accountLower] = alias;
  atomicWrite(signaturePath(dataDir), `${JSON.stringify({ schema: 1, signatures: map }, null, 2)}\n`);
}

/**
 * 署名三级选法（第二段定案）：--alias 开关 > PRACTI_ALIAS 环境变量 > signature.json 里
 * 当前身份账号名的记录；返回 ''＝主名。
 */
export function resolveSignature(dataDir: string, explicit?: string): string {
  if (explicit !== undefined) return explicit.trim().toLowerCase(); // `--alias ""` 显式回主名
  const env = process.env.PRACTI_ALIAS;
  if (env !== undefined) return env.trim().toLowerCase(); // 空串＝显式主名（agent 可用它强制回主名）
  const current = currentIdentityName(dataDir);
  if (current === null) return '';
  return readSignatures(dataDir)[current.toLowerCase()] ?? '';
}
