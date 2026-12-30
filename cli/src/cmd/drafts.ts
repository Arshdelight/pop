import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { parseDocument, toLabelForm } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { hasIdentity } from '../cli/identity.js';
import {
  fetchDirectInstance,
  fetchDirectRevision,
  fetchMyUsername,
  grantedScopes,
  hubRefPath,
  HubApiError,
  normalizeHashRef,
  readFetch,
  type DirectInstanceView,
} from '../client.js';
import { runLsRemote, runLsRemoteAccount, runLsShared } from './discover.js';
import { parseCloneRef } from '../ref.js';
import { CliError, EXIT, UsageError, hubErrorMessage } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import {
  collectChildRefs,
  draftExists,
  draftFile,
  draftNameMessage,
  fileFingerprint,
  listDrafts,
  loadDraftMeta,
  newDraftMeta,
  readDraftStatus,
  saveDraftDocument,
  saveDraftMeta,
  validateDraftName,
  type DraftBase,
  type DraftMeta,
  type DraftSource,
} from '../drafts.js';

/**
 * 工作稿四命令（practi 1.0 第 1a 步，2026-12-19 定案）：new / pull / edit / ls。
 * 本地只有工作稿（drafts/ 下的明文文档＋来历），实践住在 hub——pull 只取一版文档，
 * 不拉提交链。失败一律 throw（统一错误出口）；stdout 恰好一个 JSON 值，提示走 stderr。
 */

/* ── new <稿名> [--from <文件|->]（不上网） ── */

export interface DraftNewOpts {
  positional: string[];
  /** --from <文件|->：用一份现成 JSON 文档预填（原样写入，不校验合法性）；- 读标准输入 */
  from?: string;
  /** --wip：根节点带 `wip: true`（POP 3.1.0 过渡态）——骨架随之变成带一步的 practice；--from
   *  起稿要求根是带步骤的 practice（单步 action 没有「没做完」可言，本地拦下） */
  wip?: boolean;
  dataDir?: string;
}

const NEW_USAGE = 'new <name> [--from <file|->] [--wip]   (create a working draft — no network)';

/** 骨架默认带的复用条款（2026-12-30，Hub 公开内容审计后定）：POP 规定 license 空 ≡ 无、hub 没有默认——
 *  公开实践不写就等于没授予任何复用权。骨架先替作者写上 CC-BY-4.0，作者看得见，不合适就改或删；
 *  `--from` 的文件是作者写的，原样写入不替它补（skill 的字段表让作者自己写）。 */
const DEFAULT_LICENSE = 'CC-BY-4.0';

/** new 与空支 pull 的骨架：一个合法的动作节点——不写 children: []（带 children 就得至少有一个子节点） */
function blankSkeleton(name: string): Record<string, unknown> {
  return { name, description: '', license: DEFAULT_LICENSE };
}

/** --wip 的骨架：根是 practice（wip 只落在 practice 上），children 至少一步——给一个占位步骤，
 *  作者改写它；空 children 不合法（SDK 要求带 children 的节点至少有一个子节点） */
function wipSkeleton(name: string): Record<string, unknown> {
  return {
    ...blankSkeleton(name),
    op: 'seq',
    wip: true as const,
    children: [{ name: 'Step 1', description: '', content: '' }],
  };
}

/** --from + --wip：根必须是带步骤的 practice（没有 children 的根是 action），过了才写 `wip: true` */
function applyWipToSeed(name: string, doc: Record<string, unknown>): void {
  if (!Array.isArray(doc.children) || doc.children.length === 0) {
    throw new CliError(
      'E_LOCAL',
      `--wip describes a whole practice — the root of "${name}" is a single action with no steps`,
      EXIT.FAILED,
      undefined,
      undefined,
      `write the practice with at least one step first, or start the draft and run practi wip on ${name} afterwards`,
    );
  }
  doc.wip = true;
}

/**
 * practi new <name> [--from <file|->] [--wip]：工作台里新建一份工作稿（不上网）。不给 --from
 * 写入骨架；给了就读文件或标准输入，必须是 JSON 对象（E_JSON），原样写入——合法性是
 * lint/push 的事。--wip 把根节点标成未完成（骨架随之变成带一步的 practice；--from 起稿的根
 * 必须是带步骤的 practice）。同名工作稿已存在 → E_DRAFT_EXISTS；稿名不合法 → 用法错（64）。
 */
export async function runDraftNew(opts: DraftNewOpts): Promise<number> {
  const raw = opts.positional[0];
  const checked = raw !== undefined ? validateDraftName(raw) : null;
  if (raw === undefined || checked === null || !checked.ok) {
    throw new UsageError(draftNameMessage(raw ?? ''), NEW_USAGE);
  }
  const name = checked.name;
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (draftExists(dataDir, name)) {
    throw new CliError(
      'E_DRAFT_EXISTS',
      `a draft named "${name}" already exists`,
      EXIT.FAILED,
      undefined,
      undefined,
      `edit it with practi edit ${name}, or pick another name`,
    );
  }
  let doc: Record<string, unknown>;
  if (opts.from !== undefined) {
    let text: string;
    try {
      text = opts.from === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opts.from, 'utf8');
    } catch {
      throw new CliError('E_LOCAL', `cannot read ${opts.from === '-' ? 'stdin' : opts.from}`, EXIT.FAILED);
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CliError('E_JSON', '--from must contain a JSON object (the pop document)', EXIT.FAILED);
      }
      doc = authoringForm(parsed) as Record<string, unknown>;
      if (opts.wip === true) applyWipToSeed(name, doc);
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError('E_JSON', (e as Error).message, EXIT.FAILED);
    }
  } else {
    // 骨架是一个合法的动作节点——不写 children: []（SDK 要求带 children 的节点至少有一个
    // 子节点，sdk/src/doc.ts）；作者加步骤时自然会写上 children。--wip 时骨架必须是
    // practice（wip 只落在 practice 上），见 wipSkeleton
    doc = opts.wip === true ? wipSkeleton(name) : blankSkeleton(name);
  }
  saveDraftDocument(dataDir, name, doc);
  const meta = newDraftMeta(name);
  meta.file_hash = fileFingerprint(draftFile(dataDir, name));
  saveDraftMeta(dataDir, meta);
  const file = draftFile(dataDir, name);
  hint(`next: write the practice into ${file}, check it with practi lint ${name}, then practi push ${name}`);
  printJson({ action: 'created', draft: name, path: file });
  return 0;
}

/* ── pull <ref> [稿名] [--rev <哈希|vN>]（只取一版文档） ── */

export interface DraftPullOpts {
  positional: string[];
  /** --rev <hash|vN>：实例源取那一版（缺省支头）；与哈希源互斥 */
  rev?: string;
  dataDir?: string;
}

const PULL_USAGE =
  'pull <owner>/<name>[@branch] [draft] [--rev <hash|vN>]   |   practi pull anonymous/<name>/<seq> [draft]   |   practi pull <hash> [draft]   |   practi pull <name> [draft]   (one of your own)';

/** hub 回 404 时的照实话术：不泄露存在性（私密与不存在同答 404，AUDIT-022 口径） */
const NOT_FOUND_HINT = 'not found, or private to someone else (the hub answers 404 for both) — if you are sure it exists, practi login first';

function textOrNull(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** pull 途中的 hub 404 → 原码原话保留、hint 换成照实的那句（其余错误原样上抛） */
function withNotFoundHint(e: unknown): never {
  if (e instanceof HubApiError && e.status === 404) {
    // 404 没有 scope 语义，currentScope 传 undefined（构造器只在 403 E_SCOPE 时用它）
    throw new HubApiError(e.status, e.code, e.message, undefined, NOT_FOUND_HINT);
  }
  throw e as Error;
}

/** 两种来源同一份结果对象（stdout）；base 是这次取到的那一版（空实践的骨架稿为 null） */
interface PullOutcome {
  action: 'created' | 'updated' | 'unchanged';
  draft: string;
  path: string;
  source: DraftSource;
  base: DraftBase | null;
}

function sourceEquals(a: DraftSource | null, b: DraftSource): boolean {
  if (a === null || a.kind !== b.kind) return false;
  if (a.kind === 'hash' && b.kind === 'hash') return a.hash === b.hash;
  if (a.kind === 'instance' && b.kind === 'instance') {
    return a.owner === b.owner && a.name === b.name && a.branch === b.branch;
  }
  return false;
}

/** JSON 值的深度相等（键序不敏感）：unchanged 分支判断“磁盘上的书写形式要不要重写”只看值——
 *  同一份文档的哈希接线与 @标签接线是不同的值，键序差异不算 */
function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!(k in (b as Record<string, unknown>))) return false;
    if (!jsonValuesEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

function emitPull(outcome: PullOutcome): number {
  hint(`next: edit ${outcome.path}, practi lint ${outcome.draft}, then practi push ${outcome.draft}`);
  printJson({
    action: outcome.action,
    draft: outcome.draft,
    path: outcome.path,
    source: outcome.source,
    base: outcome.base,
  });
  return 0;
}

/**
 * practi pull <ref> [draft] [--rev <hash|vN>]：把一份 POP（不是实例）拉成工作稿。
 * ref＝实例地址（<owner>/<name>[@branch]、匿名三段）、完整哈希（sha256: 前缀可省）、
 * 或裸 <name>＝我自己的实例（owner 补当前账号名）。只取一版的文档，记下来历（source）
 * 与基准（base：支上的 seq＋根哈希；哈希源 seq 为 null）。草稿按书写形式落盘：文档内的
 * 接线是 "@<步骤名>"（SDK toLabelForm，根哈希不变）。还没有任何版本的实践（空支）
 * 答一份骨架工作稿（文档同 new，base 为 null）——下一次 push 落回那条支。同名工作稿已存在时三态：
 * 未改过且根相同 → unchanged 不写；未改过、同源、根不同（头往前走了）→ updated；
 * 改过或来源不同 → E_DRAFT_EXISTS（不覆盖、不自动起名）。
 */
export async function runDraftPull(opts: DraftPullOpts): Promise<number> {
  const ref = opts.positional[0];
  if (ref === undefined) throw new UsageError('pull takes a practice address, a document hash, or a bare name of your own', PULL_USAGE);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();

  // 哈希源最先认（64 位小写 hex，sha256: 前缀可省）；不足 64 位一律不是哈希
  const hashRef = normalizeHashRef(ref);
  if (hashRef !== null) {
    if (opts.rev !== undefined) {
      throw new UsageError('--rev does not combine with a hash ref — pulling <hash> already pins the revision', PULL_USAGE);
    }
    return emitPull(await pullHash(dataDir, hashRef, opts.positional[1]));
  }

  const parsed = parseCloneRef(ref);
  if (!parsed) {
    throw new UsageError(
      'pull takes <owner>/<name>[@branch], anonymous/<name>/<seq>, a full document hash, or a bare <name> of your own',
      PULL_USAGE,
    );
  }
  // 显式稿名的名字规则预检留在联网之前（64、零请求）——pullInstance 里还会按同一规则再取一次
  if (opts.positional[1] !== undefined) resolveDraftName(parsed.name, opts.positional[1]);
  return emitPull(await pullInstance(dataDir, remote, parsed, opts.positional[1], opts.rev));
}

/** 缺省稿名：实例源取 <name>（匿名三段取 <名>）；显式给了就按给的（过名字规则） */
function resolveDraftName(defaultName: string, explicit: string | undefined): string {
  if (explicit === undefined) return defaultName;
  const checked = validateDraftName(explicit);
  if (!checked.ok) throw new UsageError(draftNameMessage(explicit), PULL_USAGE);
  return checked.name;
}

/**
 * 改名前 pull 的旧稿（2026-12-30）：实例改过名时，本机往往已有一份改名前 pull 的稿——文件名
 * 是旧 slug，meta.source 记的却是改名后的地址（本机 `set --name` 会带着稿一起搬）。缺省稿名
 * （没显式给第二位置参数）且没有与实例名同名的稿时，先在本机草稿里找 meta.source 指向同一
 * 实例的（kind=instance、owner/name 同为现在的值、branch 相同或两边都缺省 main）：恰好一份
 * → 沿用它（对它走原有三态 settle），stderr 提示一行；找不到 → 照旧新建；多于一份 → 文件名
 * 与实例名相同的那份优先，否则 E_DRAFT_EXISTS 列出候选、不猜。用户显式给了稿名时行为不变。
 */
function resolvePullDraftName(dataDir: string, owner: string, parsed: NonNullable<ReturnType<typeof parseCloneRef>>): string {
  if (draftExists(dataDir, parsed.name)) return parsed.name;
  const targetBranch = parsed.branch ?? 'main';
  const candidates = listDrafts(dataDir).filter((n) => {
    const s = loadDraftMeta(dataDir, n)?.source;
    return s !== null && s !== undefined && s.kind === 'instance' && s.owner === owner && s.name === parsed.name && s.branch === targetBranch;
  });
  if (candidates.length === 0) return parsed.name;
  const sameName = candidates.filter((n) => n === parsed.name); // 防御：走到这里说明同名稿不存在，理论上空
  if (sameName.length === 1) return sameName[0]!;
  if (candidates.length === 1) {
    hint(
      `draft "${candidates[0]!}" already tracks this practice (it was pulled under a former name) — ` +
        `updated it instead of creating "${parsed.name}"`,
    );
    return candidates[0]!;
  }
  throw new CliError(
    'E_DRAFT_EXISTS',
    `several drafts on this machine track ${hubRefPath(owner, parsed.name, parsed.seq)} (${candidates.join(', ')}) — not guessing which one to update`,
    EXIT.FAILED,
    candidates.map((n) => ({ code: 'E_DRAFT_EXISTS', message: `draft "${n}" already tracks this practice` })),
    undefined,
    `update one of them directly: practi pull ${hubRefPath(owner, parsed.name, parsed.seq)} <draft-name>`,
  );
}

/** 实例源：fetchDirectInstance 定位支与版本，再 fetchDirectRevision 取文档（带出处查询） */
async function pullInstance(
  dataDir: string,
  remote: string,
  parsed: NonNullable<ReturnType<typeof parseCloneRef>>,
  explicitName: string | undefined,
  revOpt: string | undefined,
): Promise<PullOutcome> {
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  const view: DirectInstanceView = await fetchDirectInstance(
    dataDir,
    remote,
    owner,
    parsed.name,
    parsed.seq,
    parsed.branch,
  ).catch(withNotFoundHint);
  const draftName =
    explicitName !== undefined ? resolveDraftName(parsed.name, explicitName) : resolvePullDraftName(dataDir, owner, parsed);
  const address = hubRefPath(view.owner.account, view.name, parsed.seq);
  const ref = `${address}${parsed.branch !== undefined ? `@${parsed.branch}` : ''}`;

  // 定位要拉的版本：--rev vN 按支上的 seq；--rev <完整哈希> 直取；不给 → 支头
  let target: string;
  let seq: number | null;
  if (revOpt !== undefined) {
    const vm = /^v(\d+)$/i.exec(revOpt.trim());
    if (vm) {
      const wanted = Number(vm[1]);
      const found = view.revisions.find((r) => r.seq === wanted) ?? null;
      if (found === null) {
        throw new CliError('E_LOCAL', `no revision v${wanted} on ${ref} (this branch has ${view.revisions.length})`, EXIT.FAILED);
      }
      target = found.root_hash;
      seq = wanted;
    } else {
      const full = normalizeHashRef(revOpt);
      if (full === null) {
        throw new UsageError('--rev expects v<N> or a full document hash (sha256: prefix optional)', PULL_USAGE);
      }
      target = full;
      seq = view.revisions.find((r) => r.root_hash === full)?.seq ?? null;
    }
  } else {
    const head = view.branch_head_hash;
    if (head === null) {
      // 10.2 第 5 条：空支＝还没有版本的实践——给骨架工作稿（文档同 new），把它与这条支
      // 绑在一起：实例页的空态提示对空实践与非空实践是同一句 pull → 改 → push
      const draftDoc = blankSkeleton(draftName);
      const skeletonSource: DraftSource = {
        kind: 'instance',
        owner: view.owner.account,
        name: view.name,
        branch: view.branch,
        seq: parsed.seq ?? null,
      };
      const outcome = settlePull(dataDir, draftName, draftDoc, skeletonSource, null, ref);
      hint(`this practice has no versions yet — the next practi push ${draftName} lands here`);
      return outcome;
    }
    target = head;
    seq = view.revisions.find((r) => r.root_hash === head)?.seq ?? null;
  }

  const fetched = await fetchDirectRevision(dataDir, remote, view.owner.account, view.name, parsed.seq, target, {
    withSource: true,
  }).catch(withNotFoundHint);
  const verified = verifyRoot(target, fetched.root_hash, fetched.document);
  const source: DraftSource = {
    kind: 'instance',
    owner: view.owner.account,
    name: view.name,
    branch: view.branch,
    seq: parsed.seq ?? null,
  };
  const base: DraftBase = { seq, root_hash: verified };
  return settlePull(dataDir, draftName, authoringForm(fetched.document), source, base, ref);
}

/** 哈希源：GET /api/v1/pop/<哈希>（readFetch：没登录读公开节点）；稿名缺省取哈希前 8 位 hex */
async function pullHash(dataDir: string, hash: string, explicitName: string | undefined): Promise<PullOutcome> {
  const draftName = resolveDraftName(hash.slice('sha256:'.length, 'sha256:'.length + 8), explicitName);
  const res = await readFetch(dataDir, hubUrl(), `/api/v1/pop/${encodeURIComponent(hash)}`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new HubApiError(
      res.status,
      textOrNull(body.code),
      hubErrorMessage(res.status, body),
      grantedScopes(dataDir),
      res.status === 404 ? NOT_FOUND_HINT : undefined,
    );
  }
  if (body.document === undefined || body.document === null) {
    throw new CliError('E_HUB_ERROR', `${hash} — response missing document`, EXIT.FAILED);
  }
  const verified = verifyRoot(hash, textOrNull(body.root_hash), body.document);
  const source: DraftSource = { kind: 'hash', hash };
  const base: DraftBase = { seq: null, root_hash: verified };
  return settlePull(dataDir, draftName, authoringForm(body.document), source, base, hash);
}

/** 落盘前的书写形式：文档内的哈希接线改写成 "@<步骤名>"（SDK toLabelForm，根哈希不变）——
 *  改了产出步骤，下游接线不会再断。解析不了的原样落盘（new --from 不校验内容；pull 这边
 *  verifyRoot 已经先解析过） */
function authoringForm(doc: unknown): unknown {
  try {
    return toLabelForm(doc);
  } catch {
    return doc;
  }
}

/**
 * 内容寻址的客户端责任：hub 回来的文档验根，对照的是**应答里的 root_hash**（应答没带
 * 这个键才等于请求的哈希），名实不符拒绝。hub 有宽容查找——请求的哈希只命中某行的
 * stripped_hash 时会应答那一行、root_hash 与请求值不同（POP 3.0.0 的设计），这时照收；
 * 返回验过的那个根（base.root_hash 记它）。
 */
function verifyRoot(requested: string, responseRoot: string | null, document: unknown): string {
  const expected = responseRoot ?? requested;
  const parsed = parseDocument(document);
  if (parsed.rootHash !== expected) {
    throw new CliError(
      'E_HUB_ERROR',
      `${requested} — hash mismatch: the hub answered root ${expected}, but the document it returned hashes to ${parsed.rootHash} (refusing to write it)`,
      EXIT.FAILED,
    );
  }
  return expected;
}

/** 同名工作稿已存在时的三态（unchanged 不写；updated 只动来历；改过或换源 → E_DRAFT_EXISTS）。
 *  base 为 null＝空实践的骨架稿（还没有可对照的基准，unchanged 判不出，照三态的其余规则走） */
function settlePull(
  dataDir: string,
  draftName: string,
  document: unknown,
  source: DraftSource,
  base: DraftBase | null,
  ref: string,
): PullOutcome {
  if (!draftExists(dataDir, draftName)) {
    saveDraftDocument(dataDir, draftName, document);
    const meta = newDraftMeta(draftName);
    meta.source = source;
    meta.base = base;
    meta.file_hash = fileFingerprint(draftFile(dataDir, draftName));
    saveDraftMeta(dataDir, meta);
    return { action: 'created', draft: draftName, path: draftFile(dataDir, draftName), source, base };
  }
  const meta: DraftMeta = loadDraftMeta(dataDir, draftName) ?? newDraftMeta(draftName);
  const status = readDraftStatus(dataDir, draftName);
  const existsError = (): CliError =>
    new CliError(
      'E_DRAFT_EXISTS',
      status.changed
        ? `draft "${draftName}" has changes of its own — pulling ${ref} would overwrite them`
        : `draft "${draftName}" was pulled from a different source — pulling ${ref} would reset its history`,
      EXIT.FAILED,
      undefined,
      undefined,
      `this draft has changes of its own — pull under a new name: practi pull ${ref} ${draftName}-2`,
    );
  // 未改过且这次取到的根就是基准根 → 内容已经一致（换过源也一样）。但磁盘上的书写形式可能
  // 是旧版 CLI 落的哈希接线：与这次的书写形式（settlePull 收到的 document 已是
  // authoringForm(取回文档)）深度不等就把文件改写成新形式并重记 file_hash——典型是老 pull
  // 留下的 "from": "<哈希>"，新版落成 "from": "@<步骤名>"。action 仍是 unchanged，meta.base 不动
  if (base !== null && !status.changed && meta.base !== null && meta.base.root_hash === base.root_hash) {
    const file = draftFile(dataDir, draftName);
    let onDisk: unknown;
    try {
      onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      onDisk = undefined; // 解析不了的文件不比（照旧不动文件、不重记哈希）
    }
    // 留文件不动的第二种情况：磁盘上的稿用 {hash} 引用组合（hub 只存展开后的树，取回来的
    // 是展开形）——内容没变就不该把作者的引用形式翻成内联副本
    if (onDisk !== undefined && collectChildRefs(onDisk).length === 0 && !jsonValuesEqual(onDisk, document)) {
      saveDraftDocument(dataDir, draftName, document);
      saveDraftMeta(dataDir, { ...meta, file_hash: fileFingerprint(file) });
    }
    return { action: 'unchanged', draft: draftName, path: file, source, base };
  }
  if (status.changed || !sourceEquals(meta.source, source)) throw existsError();
  // 未改过、同源、支头往前走了 → 更新文档与来历（file_hash 是同步点，跟着重记）
  saveDraftDocument(dataDir, draftName, document);
  saveDraftMeta(dataDir, { ...meta, source, base, file_hash: fileFingerprint(draftFile(dataDir, draftName)) });
  return { action: 'updated', draft: draftName, path: draftFile(dataDir, draftName), source, base };
}

/* ── edit <稿名> [--open] [--editor <命令>] ── */

export interface DraftEditOpts {
  positional: string[];
  /** --open：用编辑器打开工作稿，等它退出再回报状态 */
  open?: boolean;
  /** --editor <命令>：优先于 $EDITOR、$VISUAL */
  editor?: string;
  dataDir?: string;
}

const EDIT_USAGE = 'edit <name> [--open] [--editor <command>]';

/**
 * practi edit <name> [--open] [--editor <command>]：交回工作稿的路径与当前状态。文件不合法
 * 不报错（valid: false、root_hash: null，stderr 提示 lint）；含 {hash} 引用时 valid 为 null
 * （离线算不出根哈希），stderr 提示 practi lint 会解析引用。--open 用 --editor，否则 $EDITOR、
 * $VISUAL（都没有是用法错），等它退出后重算再输出；编辑器非零退出只写一行 stderr，不改变输出。
 */
export async function runDraftEdit(opts: DraftEditOpts): Promise<number> {
  const raw = opts.positional[0];
  if (raw === undefined) throw new UsageError('edit takes a draft name', EDIT_USAGE);
  const checked = validateDraftName(raw);
  const name = checked.ok ? checked.name : null;
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 稿名不合法＝不可能有这份工作稿（我们只按合法名建）——按查无说话，不用法错
  if (name === null || !draftExists(dataDir, name)) {
    throw new CliError('E_DRAFT_NOT_FOUND', `no draft named "${raw}"`, EXIT.FAILED, undefined, undefined, 'list drafts with practi ls');
  }
  const file = draftFile(dataDir, name);
  if (opts.open === true) {
    const editor = opts.editor ?? process.env.EDITOR ?? process.env.VISUAL;
    if (editor === undefined || editor === '') {
      throw new UsageError('no editor to open the draft with — pass --editor <command>, or set $EDITOR / $VISUAL', EDIT_USAGE);
    }
    const code = await runEditor(editor, file);
    if (code !== 0) hint(`editor exited with code ${code} — reporting the draft as it is on disk`);
  }
  const meta = loadDraftMeta(dataDir, name);
  const status = readDraftStatus(dataDir, name);
  if (status.valid === false) hint(`this draft is not valid POP yet — check it with: practi lint ${name}`);
  else if (status.valid === null) hint(`this draft carries {hash} child references — practi lint ${name} resolves them against the hub and validates the result`);
  printJson({
    draft: name,
    path: file,
    source: meta?.source ?? null,
    base: meta?.base ?? null,
    changed: status.changed,
    valid: status.valid,
    root_hash: status.root_hash,
    last_push: meta?.last_push ?? null,
  });
  return 0;
}

/** 编辑器走 shell（--editor 可能带自己的参数，编辑器路径可能带空格），路径加引号 */
function runEditor(editor: string, file: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(`${editor} "${file}"`, { shell: true, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

/* ── ls [<owner>] [--shared] ── */

export interface DraftLsOpts {
  dataDir?: string;
  /** 列我协作的实例（照旧） */
  shared?: boolean;
  /** [<owner>]：缺省列工作稿；me＝我的实例；其余照账号/组织视角 */
  positional?: string[];
}

const LS_USAGE = 'ls [<owner>] [--shared]';

/**
 * practi ls（practi 1.0，规格 2.7）：无参数＝列工作稿（稿名、路径、来历、基准、改没改、
 * 推过没有）——agent 的断点续作面。ls me＝我在 hub 上的实例（含私密）；ls <owner>＝那个
 * 账号的公开实践（等于我的账号名时同 ls me；查无且已登录时试组织）；ls --shared＝我协作的。
 */
export async function runDraftLs(opts: DraftLsOpts): Promise<number> {
  const owner = opts.positional?.[0];
  if (opts.shared === true) {
    if (owner !== undefined) {
      throw new UsageError('--shared lists the instances you collaborate on — it takes no account name', LS_USAGE);
    }
    return runLsShared({ dataDir: opts.dataDir });
  }
  if (owner === undefined) {
    const dataDir = opts.dataDir ?? defaultDataDir();
    const withRefs: string[] = [];
    const drafts = listDrafts(dataDir).map((name) => {
      const meta = loadDraftMeta(dataDir, name);
      const status = readDraftStatus(dataDir, name);
      if (status.valid === null) withRefs.push(name);
      return {
        name,
        path: draftFile(dataDir, name),
        source: meta?.source ?? null,
        base: meta?.base ?? null,
        changed: status.changed,
        last_push: meta?.last_push ?? null,
      };
    });
    if (drafts.length === 0) {
      hint('no drafts yet — `practi new <name>` starts one, `practi pull <owner>/<name>` copies a practice from the hub');
    }
    for (const name of withRefs) {
      hint(`"${name}" carries {hash} child references — practi lint ${name} resolves them against the hub and validates the result`);
    }
    printJson({ drafts });
    return 0;
  }
  // ls me ／ ls <owner>：hub 实例视角（规格 2.7；me 是站内保留名）
  if (owner.toLowerCase() === 'me') return runLsRemote({ dataDir: opts.dataDir });
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (hasIdentity(dataDir)) {
    const me = await fetchMyUsername(dataDir, hubUrl());
    if (owner.toLowerCase() === me.toLowerCase()) return runLsRemote({ dataDir: opts.dataDir });
  }
  return runLsRemoteAccount({ dataDir: opts.dataDir, owner });
}
