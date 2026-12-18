import { exportSubtree, createFromDoc, readBlob } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, authedFetchSigned, collectAttachmentHashes, grantedScopes, hubRefPath, uploadBlob, blobOnHub } from '../client.js';
import { CliError, EXIT, hubFailure, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';
import { mirrorStoppedNote } from './fork.js';
import { shortHash } from '../render.js';
import { orgLandingHint } from '../cli/hub-hints.js';
import {
  ADDRESS_GONE_HINT,
  chainHead,
  healRenamedOwner,
  openPool,
  resolveRepo,
  saveChain,
  type ChainCommit,
  type Repo,
} from '../practice.js';
import { resolveSigning, type Signing } from '../signature.js';
import { assertOrgLanding, resolveOrgLanding } from '../org.js';
import { originRejectedHint } from '../cli/hub-hints.js';

export interface PushOpts {
  dataDir?: string;
  /** 定位覆盖：实例文件夹（--dir）；缺省=cwd 向上找 .practi */
  dir?: string;
  /** 强推：本地链覆盖远端支头（hub 清不可达对象）；分叉时必须 */
  force?: boolean;
  /** --alias <n>：首推创建实例时的署名（显式档，""=主名）；实例已存在时地址已携带署名，不参与请求 */
  alias?: string;
  /** --org <组织名>：首推把实例建到组织名下（2026-12-16 组织席位）；与别名署名互斥、
   *  仅首推有意义——落点在首推时就定了。带 org 时创建请求不带 alias 键 */
  org?: string;
}

/** push 的结果对象（契约第四节）：revisions=这次推上去的条数；blobs_uploaded 只在传过字节时带 */
interface PushOutcome {
  practice: string;
  branch: string;
  created: boolean;
  action: 'up-to-date' | 'pushed' | 'forced';
  revisions: number;
  head: string;
  seq?: number;
  dropped?: number;
  blobs_uploaded?: number;
  warnings?: string[];
  /** 落点种类（"profile" | "org"）；创建应答带了才带（2026-12-16 组织席位） */
  owner_kind?: string;
}

const PUSH_USAGE = 'push [--force] [--alias <name>] [--org <org>]';

/**
 * hub 政策（2026-09-03）：hub 不收附件指针 url（E_ATTACH_URL 整篇拒收）——push 前置空。
 * url 不进哈希（§3.2 剥离），置空不改变 root_hash/文档身份；纯函数重建，本地原件保留 url。
 */
export function stripAttachmentUrls<T>(node: T): T {
  const out = { ...(node as Record<string, unknown>) };
  if (Array.isArray(out.attachments)) {
    out.attachments = (out.attachments as Record<string, unknown>[]).map(
      ({ url: _url, ...rest }) => rest,
    );
  }
  if (Array.isArray(out.children)) {
    out.children = (out.children as unknown[]).map(stripAttachmentUrls);
  }
  return out as unknown as T;
}

/** hub E_BLOB_MISSING 应答里的缺失 hash 列表（body.missing；非该错误/无数组 → null）。
 *  push 与直写 commit（cmd/commit.ts）共用 */
export function missingBlobsOf(body: Record<string, unknown>): string[] | null {
  if (body.code !== 'E_BLOB_MISSING' || !Array.isArray(body.missing)) return null;
  const hashes = body.missing.filter((h): h is string => typeof h === 'string' && h !== '');
  return hashes.length > 0 ? hashes : null;
}

/** 实例视图原始对象里的 fork 镜像信息（mirrorStoppedNote 的入参形态）；
 *  非 fork / 非镜像 / 字段缺失 → null */
function mirrorForkOf(view: Record<string, unknown>): { mirror_on: boolean; upstream: { owner: string; name: string; ref?: string } | null } | null {
  const fork = typeof view.fork === 'object' && view.fork !== null ? (view.fork as Record<string, unknown>) : null;
  if (fork === null || fork.mirror_on !== true) return null;
  const up = typeof fork.upstream === 'object' && fork.upstream !== null ? (fork.upstream as Record<string, unknown>) : null;
  const owner = up !== null && typeof up.owner === 'string' && up.owner !== '' ? up.owner : null;
  const name = up !== null && typeof up.name === 'string' && up.name !== '' ? up.name : null;
  const ref = up !== null && typeof up.ref === 'string' && up.ref !== '' ? up.ref : null;
  return { mirror_on: true, upstream: owner !== null && name !== null ? { owner, name, ...(ref !== null ? { ref } : {}) } : null };
}

/** 把本地池里的缺失 blob 逐个 PUT 上 hub（blob 正门，2026-11-18）。
 *  err = 给用户看的失败原因（本地无字节/上传被拒）；uploaded = 这次补传成功的个数 */
async function ensureRemoteBlobs(
  hashes: string[],
  repo: Repo,
  ctx: { dataDir: string; remote: string }
): Promise<{ err: string | null; uploaded: number }> {
  let uploaded = 0;
  for (const hash of hashes) {
    const bytes = readBlob(repo.poolDir, hash);
    if (bytes === null) {
      return {
        err: `blob ${hash.slice(0, 13)}… is referenced by the document but has no local bytes — re-add it with \`practi blob add <file>\``,
        uploaded,
      };
    }
    const err = await uploadBlob(ctx.dataDir, ctx.remote, hash, bytes);
    if (err !== null) return { err, uploaded };
    uploaded++;
  }
  return { err: null, uploaded };
}

/** 实例在 hub 侧不存在时创建（首次 push 诞生），回填 owner。
 *  幂等：hub 已有同名实例（换机器重推/上次创建后中断）→ owner=署名非空 ? 署名 : 登录账号
 *  （撞名按请求的目标命名空间判——首推请求带署名段，实例名归属于该命名空间；带 org 时
 *  请求的目标就是那个组织，owner 回填组织名）。
 *  署名是命令上显式 --alias 给的而 hub 查无 → 替人建别名再发一遍（authedFetchSigned）。
 *  带 org 的创建请求不带 alias 键（组织里的内容没有别名署名）。失败一律 throw；
 *  返回 owner 与创建应答的 owner_kind（hub 给了才带）。 */
async function ensureHubInstance(
  repo: Repo,
  dataDir: string,
  remote: string,
  signing: Signing,
  org?: string
): Promise<{ owner: string; ownerKind?: string }> {
  const signature = signing.name;
  const res = await authedFetchSigned(
    dataDir,
    signing,
    () =>
      authedFetch(dataDir, '/api/v1/instances', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: repo.chain.name,
          visibility: 'PRIVATE',
          ...(org !== undefined ? { org } : { alias: signature }),
        }),
      })
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) {
    const owner = typeof body.owner === 'string' && body.owner !== '' ? body.owner : null;
    if (owner === null) {
      // 2xx 但应答读不懂（没有 owner）——按 hub 错误口径抛
      throw new CliError(
        'E_HUB_ERROR',
        'push failed: the hub accepted the instance but did not name its owner (hub version too old for the two-software model?)',
        EXIT.FAILED,
      );
    }
    // 带组织落点时校验落点真的进了组织（老 hub 对不认识的 org 键静默忽略——内容会悄悄建到
    // 个人名下）。校验在回填本地坐标之前：不能把 chain.json.owner 写成组织名
    assertOrgLanding(body, org, { noun: 'practice', owner, name: repo.chain.name });
    repo.chain.owner = owner;
    return {
      owner,
      ...(typeof body.owner_kind === 'string' && body.owner_kind !== '' ? { ownerKind: body.owner_kind } : {}),
    };
  }
  // 已有同名实例（E_DUPLICATE）→ 归属请求的目标命名空间：带 org=组织名，署名非空=署名段，否则=登录账号
  if (res.status === 409 || body.code === 'E_DUPLICATE') {
    if (org !== undefined) {
      // 老 hub 对不认识的 org 键静默忽略：撞名可能指个人名下的同名实例。先读组织名下的
      // 同名实例确认组织里真有它，才回填 owner=组织名；读不到（404）＝撞的是个人名下的
      // 实例（老 hub 把落点当成了个人）——报 E_HUB_UNSUPPORTED，chain.owner 保持 null
      const probe = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(org, repo.chain.name)}`);
      if (probe.status === 404) {
        throw new CliError(
          'E_HUB_UNSUPPORTED',
          `this hub ignored --org — an instance named "${repo.chain.name}" already exists under your account instead of the organization; nothing was created — push without --org to update it`,
          EXIT.FAILED,
        );
      }
      if (!probe.ok) {
        // 探得到但读不了（403 等）：按 hub 的错误口径抛，不冒充“hub 不支持组织”
        const probeBody = (await probe.json().catch(() => ({}))) as Record<string, unknown>;
        throw await hubFailure(probe, orgLandingHint(typeof probeBody.code === 'string' ? probeBody.code : null, true));
      }
      repo.chain.owner = org;
      return { owner: org };
    }
    const me = await authedFetch(dataDir, '/api/auth/me');
    const meBody = (await me.json().catch(() => ({}))) as { username?: unknown };
    const meName = me.ok && typeof meBody.username === 'string' && meBody.username !== '' ? meBody.username : null;
    const owner = signature !== '' ? signature : meName;
    if (owner !== null) {
      repo.chain.owner = owner;
      return { owner };
    }
    throw new CliError(
      'E_DUPLICATE',
      'push failed: an instance with that name already exists and it is not yours — pick another practice name',
      EXIT.FAILED,
    );
  }
  const code = typeof body.code === 'string' && body.code !== '' ? body.code : null;
  throw await hubFailure(res, orgLandingHint(code, org !== undefined));
}

/** 从实例节点池导出某 root 的完整文档（附件 url 剥离） */
function exportDoc(repo: Repo, root: string): unknown | null {
  try {
    const ws = openPool(repo);
    const node = ws.nodes.get(root);
    if (!node) return null;
    return stripAttachmentUrls(exportSubtree(node, ws.nodes));
  } catch {
    return null;
  }
}

/**
 * 把实例仓库同步到 hub（push 共用核心）：成功返回结果对象（调用方 printJson），失败一律 throw。
 * - 首推：hub 无此实例则创建（owner 回填；带 org 时建到组织名下）
 * - FF：待推路径=从本地支头沿 parent 走到 hub 头（反序逐条 POST revisions）
 * - 分叉：hub 头不在本地链 → 拒（--force 走 force 全链端点，hub 重建+清不可达）
 */
export async function pushRepo(
  repo: Repo,
  opts: { dataDir: string; remote: string; force?: boolean; alias?: string; org?: string }
): Promise<PushOutcome> {
  // 首推：hub 无此实例 → 创建（owner 回填；诞生门）。署名三级选法在这里定一次：
  // 创建请求恒带 body.alias（''＝主名）或 org（组织落点时带 org、不带 alias）；
  // 实例已存在时 flag 不参与请求（地址携带署名/落点）
  let created = false;
  let ownerKind: string | undefined;
  if (repo.chain.owner === null) {
    const landed = await ensureHubInstance(repo, opts.dataDir, opts.remote, resolveSigning(opts.dataDir, opts.alias), opts.org);
    created = true;
    ownerKind = landed.ownerKind;
    saveChain(repo);
    hint(`invisible to others — request publication with: practi visibility ${landed.owner}/${repo.chain.name} public`);
  }
  const kindOf = () => (ownerKind !== undefined ? { owner_kind: ownerKind } : {});
  const { name } = repo.chain;
  // 首推分支后 owner 必已就位（ensureHubInstance 失败即 throw）——地址直接取链
  let address = `${repo.chain.owner}/${name}`;
  let base = `/api/v1/instances/${hubRefPath(repo.chain.owner ?? '', name)}`;
  const branch = repo.chain.current;
  const head = chainHead(repo.chain);
  // 结果对象里的 head/seq：链上查得到就带（全部成功路径都查得到）
  const seqOf = (root: string | null): number | undefined =>
    root === null ? undefined : repo.chain.commits.find((c) => c.root === root)?.seq;

  // 远端链视图（对账基准）。本地新建的支 hub 侧还没有支行，视图对显式未知支名
  // 诚实 404（E_BRANCH_NOT_FOUND）——分支先在本地诞生（本地链权威），据此建支后重取。
  let viewRes = await authedFetch(opts.dataDir, `${base}?branch=${encodeURIComponent(branch)}`);
  let view = (await viewRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!viewRes.ok && view.code === 'E_BRANCH_NOT_FOUND') {
    const mk = await authedFetch(opts.dataDir, `${base}/branches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: branch }),
    });
    if (!mk.ok) throw await hubFailure(mk, undefined, grantedScopes(opts.dataDir));
    viewRes = await authedFetch(opts.dataDir, `${base}?branch=${encodeURIComponent(branch)}`);
    view = (await viewRes.json().catch(() => ({}))) as Record<string, unknown>;
  }
  if (!viewRes.ok) {
    // 已推送过的实践地址解析不到（改署名／删别名回迁／实例被删）：改名自愈到不了（视图不是 200），
    // 给一条能照着做的提示
    throw await hubFailure(
      viewRes,
      view.code === 'E_INSTANCE_NOT_FOUND' ? ADDRESS_GONE_HINT : undefined,
      grantedScopes(opts.dataDir)
    );
  }
  // 改名自愈：视图应答的现用账号名 ≠ 本地记录（账号在别处改过名）→ 链文件改记新名，
  // 这次 push 余下的地址（POST 路径、结果对象的 practice）都用新名
  if (healRenamedOwner(repo, view)) {
    address = `${repo.chain.owner}/${name}`;
    base = `/api/v1/instances/${hubRefPath(repo.chain.owner ?? '', name)}`;
  }
  const hubHead = typeof view.branch_head_hash === 'string' ? view.branch_head_hash : null;

  if (hubHead === head) {
    const dirtyChain = repo.chain.commits.some((c) => c.pushedAt === undefined);
    if (dirtyChain) {
      // 头相同但本地链元数据被重写过（reword/squash 后清戳）——FF 推不上去；
      // --force 走 force 端点同步链元数据（root_hash 未变的内容幂等保留，只落新 message）
      if (opts.force !== true) {
        throw new CliError(
          'E_LOCAL',
          'push rejected: the head matches the hub, but your local chain was rewritten (history edit) —' +
            ' `practi push --force` to sync the chain metadata (the hub drops unreachable objects)',
          EXIT.FAILED,
        );
      }
      return forcePush(repo, { dataDir: opts.dataDir, remote: opts.remote, base, branch, hubHead, mirrorFork: mirrorForkOf(view), created, seqOfHead: seqOf(head), ownerKind: kindOf() });
    }
    return {
      practice: address,
      branch,
      created,
      action: 'up-to-date',
      revisions: 0,
      head: head as string,
      ...(seqOf(head) !== undefined ? { seq: seqOf(head)! } : {}),
      ...kindOf(),
    };
  }

  // 待推路径：从支头沿 parent 回溯到 hubHead（hubHead=null=全链）
  const byRoot = new Map(repo.chain.commits.map((c) => [c.root, c]));
  const path: ChainCommit[] = [];
  let cursor = head;
  let diverged = false;
  while (cursor !== null && cursor !== hubHead) {
    const c = byRoot.get(cursor);
    if (!c) {
      diverged = true;
      break;
    }
    path.unshift(c);
    cursor = c.parent;
  }
  if (cursor !== hubHead) diverged = true; // 走到链尾仍不是 hub 头 = 分叉（hub 有本地没有的历史）
  if (diverged) {
    if (opts.force !== true) {
      throw new CliError(
        'E_LOCAL',
        `push rejected: the hub's ${name}@${branch} is at ${shortHash(hubHead ?? '')}, which is not in your local chain —` +
          ` the histories have diverged. Rewrite to match, or force with \`practi push --force\` (the hub drops unreachable objects)`,
        EXIT.FAILED,
      );
    }
    return forcePush(repo, { dataDir: opts.dataDir, remote: opts.remote, base, branch, hubHead, mirrorFork: mirrorForkOf(view), created, seqOfHead: seqOf(head), ownerKind: kindOf() });
  }

  if (path.length === 0) {
    return {
      practice: address,
      branch,
      created,
      action: 'up-to-date',
      revisions: 0,
      head: head as string,
      ...(seqOf(head) !== undefined ? { seq: seqOf(head)! } : {}),
      ...kindOf(),
    };
  }

  // FF 逐条推（每条带 parent_hash：第一条=推送开始时看到的 hub 头，空支为 null，
  // 之后每条=上一条的根；hub 回 409 E_HEAD_MOVED 说明推送中途有并发写入，不落版本）。
  // 附件字节缺失（E_BLOB_MISSING）时自动从本地池补传后重推一次——正常路径零额外
  // 请求，blob 已在 hub 的重复推送无感
  let parent: string | null = hubHead;
  let blobsUploaded = 0;
  for (const c of path) {
    const doc = exportDoc(repo, c.root);
    if (doc === null) {
      throw new CliError('E_LOCAL', `push failed: node not found in the practice pool: ${c.root}`, EXIT.FAILED);
    }
    const post = () =>
      authedFetch(opts.dataDir, `${base}/branches/${encodeURIComponent(branch)}/revisions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          c.message !== ''
            ? { document: doc, message: c.message, parent_hash: parent }
            : { document: doc, parent_hash: parent }
        ),
      });
    let res = await post();
    let body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const missing = res.ok ? null : missingBlobsOf(body);
    if (missing !== null) {
      const up = await ensureRemoteBlobs(missing, repo, opts);
      if (up.err !== null) {
        throw new CliError('E_BLOB_MISSING', `push failed at v${c.seq} (${shortHash(c.root)}): ${up.err}`, EXIT.FAILED);
      }
      blobsUploaded += up.uploaded;
      res = await post();
      body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    }
    if (!res.ok) {
      if (res.status === 409 && body.code === 'E_HEAD_MOVED') {
        throw new CliError(
          'E_HEAD_MOVED',
          `push failed at v${c.seq} (${shortHash(c.root)}): the hub's head moved during the push (E_HEAD_MOVED)` +
            ` — run \`practi pull\` to reconcile, then push again`,
          EXIT.FAILED,
          undefined,
          res.status,
        );
      }
      // 老 hub 不认识 origin 字段（E_SCHEMA、消息带 origin）→ 专项 hint：等升级，或回退后
      // --no-origin 重做（POP 3.0.0 发版窗口的降级路径）
      throw await hubFailure(res, originRejectedHint(body, doc), grantedScopes(opts.dataDir));
    }
    parent = c.root;
    c.pushedAt = new Date().toISOString();
  }
  saveChain(repo);
  // 往镜像里写：hub 自动让实例退出镜像（变成有自己版本的普通 fork），明说这件事
  const mirrorNote = mirrorStoppedNote(mirrorForkOf(view), address);
  return {
    practice: address,
    branch,
    created,
    action: 'pushed',
    revisions: path.length,
    head: head as string,
    seq: path[path.length - 1]!.seq,
    ...(blobsUploaded > 0 ? { blobs_uploaded: blobsUploaded } : {}),
    ...(mirrorNote !== null ? { warnings: [mirrorNote] } : {}),
    ...kindOf(),
  };
}

/** force：本地全链+缺失文档一次性上传，hub 重建支链并清除不可达对象 */
async function forcePush(
  repo: Repo,
  ctx: {
    dataDir: string;
    remote: string;
    base: string;
    branch: string;
    hubHead: string | null;
    /** 推送开始时视图里的 fork 镜像信息（null=非镜像）；成功后据此提示退出镜像 */
    mirrorFork: { mirror_on: boolean; upstream: { owner: string; name: string } | null } | null;
    /** 本次 push 是否诞生了实例（结果对象透传） */
    created: boolean;
    /** 强推前本地支头的 seq（dirtyChain 强推时头不变，seq 就按它算） */
    seqOfHead?: number;
    /** 创建应答的 owner_kind（结果对象透传；hub 给了才带） */
    ownerKind?: Record<string, unknown>;
  }
): Promise<PushOutcome> {
  const commits = repo.chain.commits.map((c) => ({
    seq: c.seq,
    root_hash: c.root,
    parent_hash: c.parent,
    message: c.message,
  }));
  // 支指针表随链上传（hub 侧全部支都必须落在新链上，悬空指针拒收）
  const branches: Record<string, string | null> = {};
  for (const [b, r] of Object.entries(repo.chain.branches)) branches[b] = r;
  // 只随链上传 hub 可能缺的文档：无法确知，干脆全带（内容寻址，hub 幂等）
  const documents: { root_hash: string; document: unknown }[] = [];
  for (const c of repo.chain.commits) {
    const doc = exportDoc(repo, c.root);
    if (doc !== null) documents.push({ root_hash: c.root, document: doc });
  }
  // blob 预检（批量首缺失即整单拒收，逐批重试太贵）：全链附件 hash 逐个探在架，
  // 缺的从本地池补传后再整批推
  const allHashes = new Set<string>();
  for (const d of documents) collectAttachmentHashes(d.document, allHashes);
  const missing: string[] = [];
  for (const hash of allHashes) {
    try {
      if (!(await blobOnHub(ctx.remote, hash))) missing.push(hash);
    } catch (e) {
      throw new CliError('E_HUB_UNREACHABLE', `force push failed: probing blob ${shortHash(hash)} — ${(e as Error).message}`, EXIT.FAILED);
    }
  }
  let blobsUploaded = 0;
  if (missing.length > 0) {
    const up = await ensureRemoteBlobs(missing, repo, { dataDir: ctx.dataDir, remote: ctx.remote });
    if (up.err !== null) {
      throw new CliError('E_BLOB_MISSING', `force push failed: ${up.err}`, EXIT.FAILED);
    }
    blobsUploaded = up.uploaded;
  }
  const res = await authedFetch(ctx.dataDir, `${ctx.base}/branches/${encodeURIComponent(ctx.branch)}/revisions?force=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commits, documents, branches }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw await hubFailure(res, originRejectedHint(body, documents), grantedScopes(ctx.dataDir));
  const now = new Date().toISOString();
  for (const c of repo.chain.commits) c.pushedAt = now;
  saveChain(repo);
  const dropped = typeof body.dropped === 'number' ? body.dropped : 0;
  const address = `${repo.chain.owner}/${repo.chain.name}`;
  // 往镜像里写：hub 自动让实例退出镜像（变成有自己版本的普通 fork），明说这件事
  const mirrorNote = mirrorStoppedNote(ctx.mirrorFork, address);
  const head = repo.chain.branches[ctx.branch] ?? '';
  return {
    practice: address,
    branch: ctx.branch,
    created: ctx.created,
    action: 'forced',
    revisions: repo.chain.commits.length,
    head,
    ...(ctx.seqOfHead !== undefined ? { seq: ctx.seqOfHead } : { seq: repo.chain.commits.length }),
    dropped,
    ...(blobsUploaded > 0 ? { blobs_uploaded: blobsUploaded } : {}),
    ...(mirrorNote !== null ? { warnings: [mirrorNote] } : {}),
    ...(ctx.ownerKind ?? {}),
  };
}

/**
 * practi push [--force] [--dir <path> | --practice <name>]：本地实例 → hub。
 * 首推在 hub 诞生实例（此前它只在本地；--org 建到组织名下）；FF 逐条推；分叉报错，
 * --force 用本地链覆盖远端支头（hub 清不可达对象——spec §9.1 留存按链可达性的落地）。
 */
export async function runPush(opts: PushOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 组织落点的互斥预检在进实例文件夹判定之前（本地可判的先拦，零请求）
  const org = resolveOrgLanding(dataDir, opts.org, opts.alias, PUSH_USAGE);
  const repo = resolveRepo({ dir: opts.dir, verb: 'push' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'push works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  // 落点在首推时就定了：链文件已记 owner 的实例带 --org 是用法错（本地拦，不发请求）
  if (org !== undefined && repo.chain.owner !== null) {
    throw new UsageError(
      `--org applies to the first push only — "${repo.chain.owner}/${repo.chain.name}" already records its owner; the landing was set then`,
      PUSH_USAGE,
    );
  }
  const head = chainHead(repo.chain);
  if (head === null) {
    throw new CliError('E_LOCAL', `practice "${repo.chain.name}" has no revisions yet — write the working file and \`practi commit -m "..."\` first`, EXIT.FAILED);
  }
  printJson(await pushRepo(repo, { dataDir, remote: hubUrl(), force: opts.force, alias: opts.alias, org }));
  return 0;
}
