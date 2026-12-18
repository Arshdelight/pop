import fs from 'node:fs';
import { loadWorkspace, validateWorkspace } from '@arshdelight/pop-sdk';
// 名字预检用 SDK 的名字规则（与 hub 同源：@arshdelight/pop-sdk/names，1-40 码点）；
// 本地诞生与 --file hub 直建两个分支同一个名字同一条规则，入库值＝归一值
import { INSTANCE_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';
import { createRepo, saveChain } from '../practice.js';
import { printQualityHints, issuesToDetails } from '../quality.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, authedFetchSigned, fetchMyUsername, grantedScopes, hubRefPath } from '../client.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { orgLandingHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { stageRemoteDoc } from '../preflight.js';
import { subtreeFiles } from '../workspace.js';
import { resolveSigning } from '../signature.js';
import { assertOrgLanding, resolveOrgLanding } from '../org.js';

export interface NewOpts {
  positional: string[];
  /** --base <file.json>：用一篇现成的 pop 文档诞生第一版（缺省=空仓库） */
  base?: string;
  /** --file <path|->：直接在 hub 上诞生实例并落第一版，不建任何本地文件夹 */
  file?: string;
  message?: string;
  /** --alias <n>：署名（三级选法的显式档，""=主名）；仅 --file 分支有意义 */
  alias?: string;
  /** --org <组织名>：实例建到组织名下（2026-12-16 组织席位）；仅 --file 分支有意义，
   *  与别名署名互斥——带 org 时创建请求不带 alias 键 */
  org?: string;
  /** 配置家（远程模式读凭据与 remote）；本地模式不用 */
  dataDir?: string;
}

/** usage 进错误对象（reportFatal 补 "practi " 前缀后与旧的 stderr 用法行同形） */
const NEW_USAGE = 'new <name> [--base <file.json>] [-m <msg>]   (birth a practice folder in cwd)   |   practi new <name> --file <path|-> [-m <msg>] [--alias <n>] [--org <org>]   (create it on the hub — no local folder)';

/** 结果对象（契约第四节）：revision 是首版（--base/--file 建了才有，否则 null）；
 *  path 只在本地诞生时给（--file 不建任何文件夹）；instance 是 hub 应答原样（仅 --file）；
 *  owner_kind 是落点种类（"profile" | "org"），创建应答带了才带（仅 --file）。 */
interface NewResult {
  practice: string;
  path?: string;
  revision: { seq: number; root_hash: string; message: string } | null;
  instance?: Record<string, unknown>;
  owner_kind?: string;
}

/**
 * practi new <name> [--base <file.json>] [-m <msg>]：
 * 在 cwd 诞生实例文件夹 <name>/——工作文件 <name>.json（pop 本体，任何编辑器直接改）
 * + .practi/（历史仓库：链+节点池）。--base 给一篇现成 pop 文档则写入第一版；
 * 实例首次 push 才在 hub 诞生。目录已存在=拒绝。
 * --file <path|->：不经本地文件夹——POST /instances 私有实例 + main 落第一版；
 * 与 --base 互斥；重名 409 指去 `practi commit`，实例建成而首版失败则实例保留可重试。
 * 成功 printJson 结果对象；失败一律 throw（统一错误出口）。
 */
export async function runNew(opts: NewOpts): Promise<number> {
  const raw = opts.positional[0];
  const checked = raw !== undefined ? validateNameInput(raw, { maxLength: INSTANCE_NAME_MAX }) : null;
  if (raw === undefined || checked === null || !checked.ok) {
    throw new UsageError(
      `name: 1-${INSTANCE_NAME_MAX} characters — a Unicode letter or digit first, letters, digits, combining marks, hyphens or underscores inside, no hyphen or underscore at the end, no spaces or / ~ @ . % — got "${raw ?? ''}"`,
      NEW_USAGE,
    );
  }
  const name = checked.value;
  if (opts.file !== undefined && opts.base !== undefined) {
    throw new UsageError('--file and --base are mutually exclusive — --file births the practice on the hub, --base in a local folder', NEW_USAGE);
  }
  // 本地 new 不连 hub，署名与组织落点都无处生效——静默忽略是坏的，本地就拦
  if (opts.alias !== undefined && opts.file === undefined) {
    throw new UsageError('--alias only applies with --file', NEW_USAGE);
  }
  if (opts.org !== undefined && opts.file === undefined) {
    throw new UsageError('--org only applies with --file — a local folder lands under your account until its first push (then `practi push --org`)', NEW_USAGE);
  }
  // 组织落点的互斥预检（--org 与别名署名同给是 E_USAGE，本地拦下不发请求）
  const org = resolveOrgLanding(opts.dataDir ?? defaultDataDir(), opts.org, opts.alias, NEW_USAGE);
  if (opts.file !== undefined) {
    printJson(await newOnHub(name, opts.file, opts.message, opts.alias, org, opts.dataDir));
    return 0;
  }
  let baseDoc: Record<string, unknown> | undefined;
  if (opts.base !== undefined) {
    let text: string;
    try {
      text = fs.readFileSync(opts.base, 'utf8');
    } catch {
      throw new CliError('E_LOCAL', `cannot read ${opts.base}`, EXIT.FAILED);
    }
    try {
      baseDoc = JSON.parse(text) as Record<string, unknown>;
    } catch (e) {
      throw new CliError('E_JSON', (e as Error).message, EXIT.FAILED);
    }
  }
  // 目录已存在 / base 文档不合法由 createRepo 抛具体的 CliError（统一错误出口），这里不再兜底转述
  const repo = createRepo(process.cwd(), name, baseDoc, opts.message);
  if (baseDoc !== undefined) {
    const root = repo.chain.commits[0]!.root;
    // 与 new/edit 时代同口径的子树门禁：本次内容的 E_* 拦下（链已停在空仓库，
    // 节点留给 gc——内容寻址幂等，不回滚文件）
    const loaded = loadWorkspace(repo.poolDir);
    const mine = subtreeFiles(loaded, root);
    const issues = validateWorkspace(loaded).filter((i) => mine.has(i.file));
    if (issues.length > 0) {
      // 回滚诞生：链清空、工作文件撤掉——干净拒绝，不留「已上链却报未提交」的矛盾态
      repo.chain.commits = [];
      repo.chain.branches = { main: null };
      saveChain(repo);
      if (fs.existsSync(repo.filePath)) fs.unlinkSync(repo.filePath);
      throw new CliError(
        'E_LOCAL',
        'not committed — the folder is born empty; fix the document and `practi commit -m "..."` inside it',
        EXIT.FAILED,
        issuesToDetails(issues),
      );
    }
    printQualityHints(loaded, root);
  }
  hint(`next: cd ${name} — edit ${name}.json, \`practi commit -m "..."\`, then \`practi push\``);
  const first = repo.chain.commits[0];
  printJson({
    practice: name,
    path: repo.dir,
    revision: first ? { seq: first.seq, root_hash: first.root, message: first.message } : null,
  });
  return 0;
}

/** practi new <name> --file：hub 上诞生私有实例并落第一版（不建任何本地文件夹）。
 *  上传前校验与 commit --file 同一套（stageRemoteDoc，临时 workspace，E_BLOB_MISSING
 *  交给 hub）；W 提示在成功后打（临时目录随 finally 删，提示趁目录还在打）。
 *  aliasOpt：--alias 显式署名；创建请求恒带 body.alias＝三级选法的结果（''＝主名，hub 归一），
 *  org 给了则改带 body.org、不带 alias（组织里的内容没有别名署名）。 */
async function newOnHub(name: string, file: string, messageOpt: string | undefined, aliasOpt: string | undefined, org: string | undefined, dataDirOpt?: string): Promise<NewResult> {
  const dataDir = dataDirOpt ?? defaultDataDir();
  const remote = hubUrl();

  const staged = await stageRemoteDoc(file, dataDir);
  const { root, ws: loaded, document, dispose } = staged;
  try {
    const message = messageOpt ?? (typeof document.name === 'string' ? document.name : '');

    // 诞生私有实例（首版失败时实例留着——不会重复建）。署名是显式 --alias 给的而 hub 查无 → 建别名再发一遍
    const signing = resolveSigning(dataDir, aliasOpt);
    const mk = await authedFetchSigned(
      dataDir,
      signing,
      () =>
        authedFetch(dataDir, '/api/v1/instances', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name,
            visibility: 'PRIVATE',
            ...(org !== undefined ? { org } : { alias: signing.name }),
          }),
        })
    );
    const mkBody = (await mk.json().catch(() => ({}))) as Record<string, unknown>;
    if (!mk.ok) {
      if (mk.status === 409 || mkBody.code === 'E_DUPLICATE') {
        const me = await fetchMyUsername(dataDir, remote);
        throw new CliError(
          typeof mkBody.code === 'string' && mkBody.code !== '' ? mkBody.code : 'E_HUB_ERROR',
          `an instance named "${name}" already exists under ${me}`,
          EXIT.FAILED,
          undefined,
          mk.status,
          `add to it with \`practi commit ${me}/${name} --file <path|->\``,
        );
      }
      const code = typeof mkBody.code === 'string' && mkBody.code !== '' ? mkBody.code : null;
      throw await hubFailure(mk, orgLandingHint(code, org !== undefined), grantedScopes(dataDir));
    }
    if (typeof mkBody.owner !== 'string' || mkBody.owner === '') {
      throw new CliError('E_HUB_ERROR', 'the hub accepted the instance but did not name its owner (hub version too old for the two-software model?)', EXIT.FAILED);
    }
    const owner = mkBody.owner;
    // 带组织落点时校验落点真的进了组织（老 hub 静默忽略 org 键）——在落首版之前拦下
    assertOrgLanding(mkBody, org, { noun: 'practice', owner, name });
    const address = `${owner}/${name}`;

    const res = await authedFetch(dataDir, `/api/v1/instances/${hubRefPath(owner, name)}/branches/main/revisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document, message, parent_hash: null }),
    });
    const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new CliError(
        typeof resBody.code === 'string' && resBody.code !== '' ? resBody.code : 'E_HUB_ERROR',
        `the instance ${address} was created on the hub, but its first revision failed`,
        EXIT.FAILED,
        undefined,
        res.status,
        `retry with \`practi commit ${address} --file <path|->\` (the instance is kept; it will not be created twice)`,
      );
    }
    const seq = typeof resBody.seq === 'number' ? resBody.seq : 1;
    hint(`invisible to others — request publication with: practi visibility ${address} public`);
    printQualityHints(loaded, root);
    return {
      practice: name,
      revision: { seq, root_hash: root, message },
      instance: mkBody,
      ...(typeof mkBody.owner_kind === 'string' && mkBody.owner_kind !== '' ? { owner_kind: mkBody.owner_kind } : {}),
    };
  } finally {
    dispose();
  }
}
