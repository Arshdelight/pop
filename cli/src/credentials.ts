import fs from 'node:fs';
import path from 'node:path';
// 身份文件名/指针名用 SDK 的名字归一（trim→NFKC→小写，与 hub 入库值同源）：
// 存量身份文件名是旧规则产物（ASCII），归一恒等，零迁移
import { normalizeName } from '@arshdelight/pop-sdk/names';

/**
 * 凭据分账（2026-12-06 定案）：身份按账号名一个文件存（<dataDir>/accounts/<账号名>.json），
 * 另有「当前身份」指针（<dataDir>/accounts/current.json）。两种身份：
 *   oauth — 浏览器登录换来的（有 refresh token，可续签）
 *   ak    — 子账户访问令牌——已退役（2026-12-11），读旧文件用，选中即报退役错误；
 *           本版零写入方，不再产生新的 AK 身份
 * 升级衔接：旧的单文件凭据（practi.auth.json，更早叫 pop.auth.json）照常可读（legacy），
 * 不迁移不改名，下次登录时才迁入新布局。写入一律原子（tmp + rename）；POSIX 上 chmod 600
 * （Windows 依赖用户级目录权限）。数据目录是 POP workspace、可能在 git 仓库里，密钥不进
 * workspace 状态文件。
 */

/** 旧的单文件凭据名（升级前的布局；只读，续签时原样回写） */
const LEGACY_AUTH_FILE = 'practi.auth.json';
/** 更早的凭据名（改名前的登录不失效） */
const POP_AUTH_FILE = 'pop.auth.json';

const ACCOUNTS_DIR = 'accounts';
const CURRENT_FILE = 'current.json';

/** 凭据身份。oauth＝浏览器登录换来的，可续签；ak＝子账户访问令牌——已退役，读旧文件用，选中即报退役错误 */
export type Identity =
  | {
      schema: 1;
      kind: 'oauth';
      username: string;
      /** 签发它的 hub（origin） */
      hub: string;
      client_id: string;
      resource: string;
      scope?: string;
      client_name?: string;
      access_token?: string;
      expires_at?: number;
      refresh_token: string;
    }
  | { schema: 1; kind: 'ak'; username: string; hub: string; access_token: string };

/** 升级前的单文件凭据（<dataDir>/practi.auth.json，更早叫 pop.auth.json）——字段原样 */
export interface LegacyCredentials {
  schema: 1;
  client_id: string;
  resource: string;
  scope?: string;
  client_name?: string;
  access_token?: string;
  expires_at?: number;
  refresh_token: string;
}

/* ── 账号名 ↔ 文件名 ── */

function accountsDir(dataDir: string): string {
  return path.join(dataDir, ACCOUNTS_DIR);
}

/** Windows 的保留设备名当文件名会出问题——前面加一个下划线（账号名不能以下划线开头，不会撞） */
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

export function identityFilePath(dataDir: string, username: string): string {
  const name = normalizeName(username);
  const stem = WINDOWS_RESERVED.has(name) ? `_${name}` : name;
  return path.join(accountsDir(dataDir), `${stem}.json`);
}

function currentPath(dataDir: string): string {
  return path.join(accountsDir(dataDir), CURRENT_FILE);
}

/** 原子写：先写 <文件>.tmp-<pid> 再 rename；POSIX 上 chmod 600（照旧单文件凭据的做法）。
 *  signature.ts（署名存储）也用它——同一套原子写，单一真相 */
export function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // chmod 失败不阻塞写入（如某些只读挂载）
    }
  }
  fs.renameSync(tmp, file);
}

/* ── 身份文件（新布局） ── */

function parseIdentity(rec: unknown): Identity | null {
  if (typeof rec !== 'object' || rec === null) return null;
  const kind = (rec as { kind?: unknown }).kind;
  if (kind === 'oauth' && typeof (rec as { refresh_token?: unknown }).refresh_token === 'string') return rec as Identity;
  if (kind === 'ak' && typeof (rec as { access_token?: unknown }).access_token === 'string') return rec as Identity;
  return null;
}

/** accounts/ 下有哪些账号名（读文件里的 username，不看文件名）；按字母序 */
export function listIdentityNames(dataDir: string): string[] {
  const dir = accountsDir(dataDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry === CURRENT_FILE) continue;
    try {
      const rec: unknown = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'));
      const username = (rec as { username?: unknown } | null)?.username;
      if (typeof username === 'string' && username !== '') names.push(username);
    } catch {
      // 读不了的文件跳过（不当身份）
    }
  }
  return [...new Set(names)].sort();
}

/** 指针文件里记的账号名（不校验身份文件在不在）；指针文件不在/形状不对 → null */
function rawCurrentName(dataDir: string): string | null {
  let rec: unknown;
  try {
    rec = JSON.parse(fs.readFileSync(currentPath(dataDir), 'utf8'));
  } catch {
    return null;
  }
  const username = (rec as { username?: unknown } | null)?.username;
  return typeof username === 'string' && username !== '' ? username : null;
}

/** 指针指的账号名；指针文件不在或指的文件不在 → null */
export function currentIdentityName(dataDir: string): string | null {
  let rec: unknown;
  try {
    rec = JSON.parse(fs.readFileSync(currentPath(dataDir), 'utf8'));
  } catch {
    return null;
  }
  const username = (rec as { username?: unknown } | null)?.username;
  if (typeof username !== 'string' || username === '') return null;
  return fs.existsSync(identityFilePath(dataDir, username)) ? username : null;
}

export function setCurrentIdentity(dataDir: string, username: string | null): void {
  const file = currentPath(dataDir);
  if (username === null) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  atomicWrite(file, `${JSON.stringify({ username: normalizeName(username) }, null, 2)}\n`);
}

export function loadIdentity(dataDir: string, username: string): Identity | null {
  try {
    return parseIdentity(JSON.parse(fs.readFileSync(identityFilePath(dataDir, username), 'utf8')));
  } catch {
    return null;
  }
}

/** 写身份文件；当前身份为空时顺手设为当前 */
export function saveIdentity(dataDir: string, identity: Identity): void {
  atomicWrite(identityFilePath(dataDir, identity.username), `${JSON.stringify(identity, null, 2)}\n`);
  if (currentIdentityName(dataDir) === null) setCurrentIdentity(dataDir, identity.username);
}

/** 删身份文件；删的是当前身份时，当前身份改成剩下的唯一一个，一个不剩就清空（多个剩余则不指） */
export function deleteIdentity(dataDir: string, username: string): void {
  const file = identityFilePath(dataDir, username);
  if (!fs.existsSync(file)) return;
  // 指针先读原值再删文件——删完后 currentIdentityName 会因文件不在而返回 null，比对就失灵了
  const pointer = rawCurrentName(dataDir);
  fs.unlinkSync(file);
  if (pointer === normalizeName(username)) {
    const rest = listIdentityNames(dataDir);
    setCurrentIdentity(dataDir, rest.length === 1 ? rest[0]! : null);
  }
}

/**
 * 账号改名后的本地身份迁移（2026-12-07 账号名可改，hub 改名成功之后才调）：
 *  - 盘上没有旧名的身份文件（PRACTI_TOKEN、旧单文件凭据）→ 返回 false，什么也不动
 *  - 有：把记录里的 username 改成新名（归一值），原子写写到新名的文件，删旧文件（不留副本）
 *  - 当前身份指针指向旧名时改成新名，否则不动
 * 返回是否迁移了。磁盘错误原样往上抛——调用方负责把它报成「hub 已改名、本地没挪成」。
 */
export function renameIdentity(dataDir: string, oldName: string, newName: string): boolean {
  const oldNorm = normalizeName(oldName);
  const newNorm = normalizeName(newName);
  if (oldNorm === newNorm) return true; // 同名没有可迁的（hub 对同名回 400，这层到不了）
  const rec = loadIdentity(dataDir, oldNorm);
  if (rec === null) return false;
  // 指针先读原值再动文件——动完后按名字比对就失灵了（同 deleteIdentity）
  const pointer = rawCurrentName(dataDir);
  const updated = { ...rec, username: newNorm } as Identity;
  atomicWrite(identityFilePath(dataDir, newNorm), `${JSON.stringify(updated, null, 2)}\n`);
  fs.unlinkSync(identityFilePath(dataDir, oldNorm));
  if (pointer === oldNorm) setCurrentIdentity(dataDir, newNorm);
  return true;
}

/* ── 旧的单文件凭据（legacy，只读 + 续签回写） ── */

function findLegacyFile(dataDir: string): string | null {
  const p = path.join(dataDir, LEGACY_AUTH_FILE);
  if (fs.existsSync(p)) return p;
  const older = path.join(dataDir, POP_AUTH_FILE);
  if (fs.existsSync(older)) return older;
  return null;
}

/** 读旧的单文件凭据：两个文件名都认（practi.auth.json、pop.auth.json） */
export function loadLegacyCredentials(dataDir: string): LegacyCredentials | null {
  const p = findLegacyFile(dataDir);
  if (p === null) return null;
  try {
    const rec: unknown = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (typeof rec === 'object' && rec !== null && typeof (rec as Record<string, unknown>).refresh_token === 'string') {
      return rec as LegacyCredentials;
    }
    return null;
  } catch {
    return null;
  }
}

/** 只在给旧凭据续签时回写用（写 practi.auth.json） */
export function saveLegacyCredentials(dataDir: string, creds: LegacyCredentials): void {
  atomicWrite(path.join(dataDir, LEGACY_AUTH_FILE), `${JSON.stringify(creds, null, 2)}\n`);
}

/** 删旧的单文件凭据：两个旧名都删 */
export function deleteLegacyCredentials(dataDir: string): void {
  for (const f of [path.join(dataDir, LEGACY_AUTH_FILE), path.join(dataDir, POP_AUTH_FILE)]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

/** access token 是否仍有效（未过期 + 有值） */
export function isAccessTokenFresh(creds: { access_token?: string; expires_at?: number }): boolean {
  return !!creds.access_token && !!creds.expires_at && creds.expires_at > Date.now() + 30_000;
}
