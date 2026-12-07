import { authedFetch, fetchRemoteDoc, grantedScopes, hubRefPath, HubApiError, hubErrorMessage } from './client.js';

/** 实例在 hub 侧的链上视图（GET /api/v1/instances/<ref 路径>?branch= 的 CLI 侧子集） */
export interface InstanceChainView {
  name: string;
  /** 引用串：实名 `<owner>/<name>`、匿名 `anonymous/<name>/<seq>`（行缺失时回落地址段） */
  ref: string;
  /** 实例主的现用账号名（匿名实例是 "anonymous"；旧版 hub 不给这个键时缺省——pull 的改名自愈用） */
  owner?: { account: string };
  visibility: string;
  branch: string;
  /** 当前支 tip（null=尚无版本） */
  head: string | null;
  /** 当前支历史（tip 在前）；missing=文档行已被硬删（历史痕迹仍可列） */
  revisions: { seq: number; root_hash: string; missing: boolean }[];
}

/** GET 实例链视图（clone/pull 共用的口径）。seq 给了即匿名三段地址 */
export async function fetchInstanceChain(
  dataDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  branch?: string
): Promise<InstanceChainView> {
  const q = branch !== undefined ? `?branch=${encodeURIComponent(branch)}` : '';
  const res = await authedFetch(
    dataDir,
    `/api/v1/instances/${hubRefPath(owner, name, seq)}${q}`
  );
  const body = (await res.json().catch(() => ({}))) as {
    name?: string;
    ref?: string;
    owner?: { account?: unknown };
    visibility?: string;
    branch?: string;
    branch_head_hash?: string | null;
    revisions?: { seq?: number; root_hash?: string; missing?: boolean }[];
    code?: string;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    // pull/clone 的统一错误出口：带 hub 的 code 与 status（E_INSTANCE_NOT_FOUND 等透传）；
    // E_SCOPE 的重登 hint 要带上人已有的范围，第三参传当前身份的 scopes
    throw new HubApiError(res.status, typeof body.code === 'string' && body.code !== '' ? body.code : null, hubErrorMessage(res.status, body), grantedScopes(dataDir));
  }
  const viewName = body.name ?? name;
  const ownerAccount = typeof body.owner?.account === 'string' && body.owner.account !== '' ? body.owner.account : null;
  return {
    name: viewName,
    ref: typeof body.ref === 'string' && body.ref !== '' ? body.ref : hubRefPath(owner, viewName, seq),
    ...(ownerAccount !== null ? { owner: { account: ownerAccount } } : {}),
    visibility: body.visibility ?? 'PRIVATE',
    branch: body.branch ?? branch ?? 'main',
    head: typeof body.branch_head_hash === 'string' ? body.branch_head_hash : null,
    revisions: (body.revisions ?? [])
      .filter((r): r is { seq: number; root_hash: string; missing?: boolean } =>
        typeof r.root_hash === 'string' && typeof r.seq === 'number')
      .map((r) => ({ seq: r.seq, root_hash: r.root_hash, missing: r.missing === true })),
  };
}

export interface SyncResult {
  /** 本次实际拉取入库的文档数（本地已有=跳过不计） */
  fetched: number;
  /** missing 版本数（文档行已被硬删的历史痕迹） */
  missing: number;
  /** 远端支 tip（null=空实例） */
  head: string | null;
  /** 拉取失败的版本（哈希+原因；调用方拼进错误对象的 details，不再打 stderr） */
  failed: { hash: string; message: string }[];
}

/** 把实例链上本地缺失的版本逐个拉进实例的 .practi 池（历史=对象；检出=调用方回写工作文件）。
 *  home=配置家（凭据），poolDir=实例池（字节落地）。 */
export async function syncInstanceObjects(
  home: string,
  poolDir: string,
  remote: string,
  owner: string,
  name: string,
  seq: number | undefined,
  view: InstanceChainView,
  hasObject: (hash: string) => boolean
): Promise<SyncResult> {
  let fetched = 0;
  let missing = 0;
  const failed: { hash: string; message: string }[] = [];
  for (const rev of view.revisions) {
    if (rev.missing) {
      missing++;
      continue;
    }
    if (hasObject(rev.root_hash)) continue;
    try {
      await fetchRemoteDoc(home, poolDir, remote, owner, name, seq, rev.root_hash);
      fetched++;
    } catch (e) {
      failed.push({ hash: rev.root_hash, message: (e as Error).message });
    }
  }
  return { fetched, missing, head: view.head, failed };
}
