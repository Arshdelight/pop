import fs from 'node:fs';
import path from 'node:path';
// 身份文件名/指针名用 SDK 的名字归一（trim→NFKC→小写，与 hub 入库值同源）：
// v1 存量身份文件名是旧规则产物（ASCII），归一恒等；userId 是认证库 uuid，归一也是恒等
import { normalizeName } from '@arshdelight/pop-sdk/names';

/**
 * 凭据分账（2026-12-06 定案；2026-12-28 起档案按 hub 的不可变 userId 归档——见
 * hub 仓 docs/discussion/2026-12-28-practi-identity-user-id.md）：身份一个文件一份
 * （<dataDir>/accounts/<身份键>.json），另有「当前身份」指针（accounts/current.json）。
 * 身份键＝记录的 user_id（v2）或归一账号名（v1）；两种布局并存（惰性迁移：拿到 /me
 * 应答的时刻才迁，之前 v1 档照常可用）。三种身份：
 *   oauth v2 — 浏览器登录换来的（带 user_id，2026-12-28 起的新档；账号名只是会自愈的显示字段）
 *   oauth v1 — 惰性迁移前的旧档（下次 login/me 才迁 v2），照常可读可续签
 *   ak       — 子账户访问令牌——已退役（2026-12-11），读旧文件用，选中即报退役错误；
 *              本版零写入方，不再产生新的 AK 身份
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

/** 署名表的文件路径（存储与读写都在 signature.ts；这里只有键迁移要动它，不引 signature.ts
 *  是避免环 import——它 import 本模块的 atomicWrite） */
const SIGNATURE_FILE = 'signature.json';

/** oauth 身份共有的字段（v1/v2 只差 schema 与 user_id） */
interface OAuthFields {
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

/** 凭据身份。oauth＝浏览器登录换来的，可续签；ak＝子账户访问令牌——已退役，读旧文件用，选中即报退役错误 */
export type Identity =
  /** v2（2026-12-28 起）：user_id 是存储主键（hub 认证库 uuid，不可变）；账号名改名只更新 username 字段 */
  | ({ schema: 2; kind: 'oauth'; user_id: string } & OAuthFields)
  /** v1＝惰性迁移前的旧档与 ak 只读形（下次 login/me 才迁 v2） */
  | ({ schema: 1; kind: 'oauth' } & OAuthFields)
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

/* ── 身份键 ↔ 文件名 ── */

function accountsDir(dataDir: string): string {
  return path.join(dataDir, ACCOUNTS_DIR);
}

/** Windows 的保留设备名当文件名会出问题——前面加一个下划线（账号名不能以下划线开头、
 *  userId 是 uuid，都不会撞） */
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** 身份文件的路径。入参是「存储键」（v2＝userId、v1＝归一账号名），不是任意用户输入 */
export function identityFilePath(dataDir: string, key: string): string {
  const name = normalizeName(key);
  const stem = WINDOWS_RESERVED.has(name) ? `_${name}` : name;
  return path.join(accountsDir(dataDir), `${stem}.json`);
}

/** 这份身份落在哪个键下：v2 用不可变的 user_id，v1 用归一账号名。续签回写、logout 删档、
 *  401 竞态重读都按它定位文件——v1、v2 通用 */
export function identityKeyOf(rec: Identity): string {
  return 'user_id' in rec && rec.user_id !== '' ? rec.user_id : normalizeName(rec.username);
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

/* ── 身份文件 ── */

function parseIdentity(rec: unknown): Identity | null {
  if (typeof rec !== 'object' || rec === null) return null;
  const kind = (rec as { kind?: unknown }).kind;
  if (kind === 'oauth' && typeof (rec as { refresh_token?: unknown }).refresh_token === 'string') {
    // v2（带非空 user_id，2026-12-28 起的布局）与 v1 旧档同走 oauth 分支——字段面只差 schema/user_id
    return rec as Identity;
  }
  if (kind === 'ak' && typeof (rec as { access_token?: unknown }).access_token === 'string') return rec as Identity;
  return null;
}

/** accounts/ 下全部身份（扫目录逐个 parse；跳过指针/署名表/临时文件，坏文件跳过）。按归一 username 排序（码点序，跨平台确定） */
export function listIdentities(dataDir: string): Identity[] {
  const dir = accountsDir(dataDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found: Identity[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry === CURRENT_FILE || entry === SIGNATURE_FILE) continue;
    try {
      const rec = parseIdentity(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8')));
      if (rec !== null) found.push(rec);
    } catch {
      // 读不了的文件跳过（不当身份）
    }
  }
  return found.sort((a, b) => {
    const an = normalizeName(a.username);
    const bn = normalizeName(b.username);
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
}

/** accounts/ 下有哪些账号名（读文件里的 username，不看文件名）；按字母序 */
export function listIdentityNames(dataDir: string): string[] {
  return [...new Set(listIdentities(dataDir).map((rec) => rec.username))].sort();
}

/** 按账号名找身份（扫 accounts/ 读记录比对——名字不再是文件名，不能按路径直查）。返回第一条或 null */
export function loadIdentityByName(dataDir: string, name: string): Identity | null {
  const wanted = normalizeName(name);
  return listIdentities(dataDir).find((rec) => normalizeName(rec.username) === wanted) ?? null;
}

/** 指针文件里的原值（键）：{user_id} → userId；{username} → 归一账号名；不在/形状不对 → null */
function rawCurrent(dataDir: string): string | null {
  let rec: unknown;
  try {
    rec = JSON.parse(fs.readFileSync(currentPath(dataDir), 'utf8'));
  } catch {
    return null;
  }
  const userId = (rec as { user_id?: unknown } | null)?.user_id;
  if (typeof userId === 'string' && userId !== '') return userId;
  const username = (rec as { username?: unknown } | null)?.username;
  return typeof username === 'string' && username !== '' ? normalizeName(username) : null;
}

/** 指针指的身份键（v2＝userId、v1＝归一账号名）；指针文件不在或指的文件不在 → null */
export function currentIdentityKey(dataDir: string): string | null {
  const raw = rawCurrent(dataDir);
  return raw !== null && fs.existsSync(identityFilePath(dataDir, raw)) ? raw : null;
}

/** 指针指的身份记录；指针文件不在或指的文件不在/读不出 → null */
export function currentIdentityRec(dataDir: string): Identity | null {
  const raw = rawCurrent(dataDir);
  return raw !== null ? loadIdentity(dataDir, raw) : null;
}

/** 把一份身份设为当前：v2 写 {user_id}、v1 写 {username}；null 删指针文件 */
export function setCurrentIdentity(dataDir: string, identity: Identity | null): void {
  const file = currentPath(dataDir);
  if (identity === null) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  const pointer =
    'user_id' in identity && identity.user_id !== ''
      ? { user_id: identity.user_id }
      : { username: normalizeName(identity.username) };
  atomicWrite(file, `${JSON.stringify(pointer, null, 2)}\n`);
}

export function loadIdentity(dataDir: string, key: string): Identity | null {
  try {
    return parseIdentity(JSON.parse(fs.readFileSync(identityFilePath(dataDir, key), 'utf8')));
  } catch {
    return null;
  }
}

/** 写身份文件（按记录自己的键落位）；当前身份为空时顺手设为当前 */
export function saveIdentity(dataDir: string, identity: Identity): void {
  atomicWrite(identityFilePath(dataDir, identityKeyOf(identity)), `${JSON.stringify(identity, null, 2)}\n`);
  if (currentIdentityKey(dataDir) === null) setCurrentIdentity(dataDir, identity);
}

/** 删身份文件；删的是当前身份时，当前身份改成剩下的唯一一个，一个不剩就清空（多个剩余则不指） */
export function deleteIdentity(dataDir: string, identity: Identity): void {
  const key = identityKeyOf(identity);
  const file = identityFilePath(dataDir, key);
  if (!fs.existsSync(file)) return;
  // 指针先读原值再删文件——删完后按 key 比对会因文件不在而失灵
  const pointer = rawCurrent(dataDir);
  fs.unlinkSync(file);
  if (pointer === key) {
    const rest = listIdentities(dataDir);
    setCurrentIdentity(dataDir, rest.length === 1 ? rest[0]! : null);
  }
}

/**
 * v2 记录的账号名更新（2026-12-28 定案：档案按 userId 归档，改名是本地零事件）：只把
 * username 字段改成归一新名，原子写回同一路径——文件名不动（键是 user_id）、指针不动、
 * 署名表不动。仅 v2（有 user_id）支持。返回更新后的记录。
 */
export function updateIdentityUsername(dataDir: string, identity: Identity, newName: string): Identity {
  if (!('user_id' in identity) || identity.user_id === '') {
    throw new Error('updateIdentityUsername needs a v2 identity (keyed by user_id)');
  }
  const updated: Identity = { ...identity, username: normalizeName(newName) };
  atomicWrite(identityFilePath(dataDir, identityKeyOf(updated)), `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

/**
 * v1 档案改名后的本地迁移（hub 改名成功之后才调；2026-12-28 起仅 v1 档走这条路径——
 * v2 档案改用 updateIdentityUsername）：
 *  - 盘上没有旧名的身份文件（PRACTI_TOKEN、旧单文件凭据、档案已是 v2）→ 返回 false，什么也不动
 *  - 有：把记录里的 username 改成新名（归一值），原子写到新名的文件，删旧文件（不留副本）
 *  - 当前身份指针指向旧名时改成新名，否则不动
 *  - 署名表的旧名键跟着迁到新名（2026-12-28 补：此前不迁，CLI 改名后当前署名静默回落主名）
 * 返回是否迁移了。磁盘错误原样往上抛——调用方负责把它报成「hub 已改名、本地没挪成」。
 */
export function renameIdentity(dataDir: string, oldName: string, newName: string): boolean {
  const oldNorm = normalizeName(oldName);
  const newNorm = normalizeName(newName);
  if (oldNorm === newNorm) return true; // 同名没有可迁的（hub 对同名回 400，这层到不了）
  const rec = loadIdentity(dataDir, oldNorm);
  if (rec === null || 'user_id' in rec) return false; // v2 档案不按名字归档，无文件可迁
  // 指针先读原值再动文件——动完后按名字比对就失灵了（同 deleteIdentity）
  const pointer = rawCurrent(dataDir);
  const updated: Identity = { ...rec, username: newNorm };
  atomicWrite(identityFilePath(dataDir, newNorm), `${JSON.stringify(updated, null, 2)}\n`);
  fs.unlinkSync(identityFilePath(dataDir, oldNorm));
  if (pointer === oldNorm) setCurrentIdentity(dataDir, updated);
  migrateSignatureKey(dataDir, oldNorm, newNorm);
  return true;
}

/**
 * v1→v2 迁移（2026-12-28 定案；调用方＝拿到 /me 应答的时刻——login 落盘即 v2，不走这里）：
 * 构造 v2 记录（schema:2、user_id、username＝freshUsername 归一 ?? 原名），原子写到
 * accounts/<userId>.json，删旧路径档；指针原值指向旧键时改指 v2 记录；署名表的旧名键跟着
 * 迁到 userId。返回 v2 记录。
 */
export function migrateIdentityToUserId(
  dataDir: string,
  identity: Identity,
  userId: string,
  freshUsername?: string,
): Identity {
  const migrated: Identity = {
    ...identity,
    schema: 2,
    user_id: userId,
    ...(freshUsername !== undefined ? { username: normalizeName(freshUsername) } : {}),
  } as Identity;
  const oldKey = identityKeyOf(identity);
  atomicWrite(identityFilePath(dataDir, userId), `${JSON.stringify(migrated, null, 2)}\n`);
  const oldFile = identityFilePath(dataDir, oldKey);
  if (oldFile !== identityFilePath(dataDir, userId) && fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
  if (rawCurrent(dataDir) === oldKey) setCurrentIdentity(dataDir, migrated);
  migrateSignatureKey(dataDir, normalizeName(identity.username), userId);
  return migrated;
}

/**
 * 署名表的键跟着身份键走（from → to）。目标键已有记录时目标优先、丢弃源——确定性的取舍：
 * 迁移不该覆盖人后来在新键下另设的署名。源键没有记录或文件读不了就什么都不动，变了才写回。
 */
export function migrateSignatureKey(dataDir: string, from: string, to: string): void {
  if (from === to) return;
  const file = path.join(accountsDir(dataDir), SIGNATURE_FILE);
  let rec: unknown;
  try {
    rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  const map = (rec as { signatures?: unknown } | null)?.signatures;
  if (typeof map !== 'object' || map === null) return;
  const signatures = map as Record<string, unknown>;
  const alias = signatures[from];
  if (typeof alias !== 'string') return;
  delete signatures[from];
  if (typeof signatures[to] !== 'string') signatures[to] = alias;
  atomicWrite(file, `${JSON.stringify(rec, null, 2)}\n`);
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
