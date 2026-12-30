import path from 'node:path';
import { aggregateView, extractMediaRefs, qualityWarnings, type Workspace } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { EXIT, UsageError } from '../cli/errors.js';
import { printQualityHints } from '../quality.js';
import { collectAttachmentHashes } from '../client.js';
import { draftExists, draftFile, loadDraftMeta, validateDraftName } from '../drafts.js';
import { errorToFinding, isAuthOrUsageError, issueToFinding, stageDoc, type PreflightFinding, type StageCore } from '../preflight.js';
import { parseChooseArgs, resolveInMap } from './show.js';

export interface LintOpts {
  positional: string[];
  /** --choose <选择节点哈希>:<分支哈希>（可重复，POP 3.0.0 §7）：两张表沿所选分支推导 */
  choose?: string[];
  dataDir?: string;
}

const LINT_USAGE = 'lint <draft|file> [--choose <node-hash>:<branch-hash>…]';

/**
 * practi lint <稿名|文件>（practi 1.0，规格 2.4）：上传前自检。参数是已存在的工作稿名就按
 * 工作稿，否则按文件路径。预检（preflight.ts，与 push 共用）：读 → JSON.parse → 解析
 * {hash} 子引用（联网取回，需要登录）→ 导入临时工作台 → 校验根子树（忽略 E_BLOB_MISSING）。
 * **报告式**：文档本身的问题（读不到文件、JSON 坏、引用 404、导入被拒 E_SCHEMA/E_MEDIA_REF/
 * E_HASH_FORMAT/E_FLOW_FROM 等、导入后的校验问题）都进 errors 清单退出 1——这时
 * root_hash 为 null、needs/gets 为空；只有用法错（64）与未登录／缺范围（2／3）照旧走统一
 * 错误出口。输出形状只有一种，agent 不必分两处读。W_* 提示进 warnings 且照
 * printQualityHints 打 stderr，退出码不变。needs/gets 是 SDK aggregateView 的
 * externalInputs / finalOutputs 两张对外清单（按稿名时顺带回 pending_blobs，并给没被文档
 * 引用的附件发 W_BLOB_UNATTACHED）。--choose（POP 3.0.0 §7）：路径上有未决的选择时两张
 * 表本就不得产出——没选就报 choices_needed（照 SDK 行形状透传）并在 stderr 提醒，选完
 * 才沿所选分支计算；未决选择不是错，退出码不变。
 */
export async function runLint(opts: LintOpts): Promise<number> {
  const arg = opts.positional[0];
  if (arg === undefined) throw new UsageError('lint takes a draft name or a document file', LINT_USAGE);
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 已存在的工作稿名 → 按工作稿；否则按文件路径（含路径分隔符或指向现存文件）
  const checked = validateDraftName(arg);
  const draftName = checked.ok && draftExists(dataDir, checked.name) ? checked.name : null;
  const file = draftName !== null ? draftFile(dataDir, draftName) : path.resolve(arg);
  const pending = draftName !== null ? (loadDraftMeta(dataDir, draftName)?.pending_blobs ?? []) : [];

  let staged: StageCore;
  try {
    staged = await stageDoc(file, dataDir);
  } catch (e) {
    if (isAuthOrUsageError(e)) throw e;
    // 文档本身的问题 → 报告式：一条 error、根哈希 null、needs/gets 空，退出 1
    printJson({
      target: arg,
      ...(draftName !== null ? { draft: draftName } : {}),
      path: file,
      root_hash: null,
      errors: [errorToFinding(e)],
      warnings: [],
      needs: [],
      gets: [],
      choices_needed: [],
      pending_blobs: pending,
    });
    return EXIT.FAILED;
  }
  try {
    const { root, ws } = staged;
    const errors: PreflightFinding[] = staged.issues.map((i) => issueToFinding(ws, i));

    const warnings: PreflightFinding[] = qualityFindings(ws, root);

    // 本地提示：attachments 里有、本步骤自己的 content 没用 ![说明](<名字>) 引用到的附件
    // （spec §5.1：附件表与正文引用是两笔账，挂上了不引用＝读者打不开）——每个附件一条 W_
    for (const finding of unreferencedAttachments(staged.expanded)) {
      warnings.push(finding);
      hint(`W_ATTACH_UNREFERENCED  ${finding.message}`);
    }

    // 本地提示：pending_blobs 里有、但展开后的文档任何节点都没引用的附件
    const attached = collectAttachmentHashes(staged.expanded);
    for (const blob of pending) {
      if (attached.has(blob.hash)) continue;
      const finding: PreflightFinding = {
        code: 'W_BLOB_UNATTACHED',
        message: `attachment "${blob.name}" (${blob.hash}) is stored in the local blob store but no node of this document references it`,
        hash: blob.hash,
        name: blob.name,
        hint: 'paste the entry into an action\'s "attachments", or attach the file again with practi blob add',
      };
      warnings.push(finding);
      hint(`W_BLOB_UNATTACHED  ${finding.message}`);
    }

    // 两张对外清单（§7）：没有被树内供给的 declared input ＝需要准备的；没被消费的 output ＝最终交出的。
    // --choose 先拆文法（错 → UsageError/64）、前缀在本工作台展开（认不出 → E_NOT_FOUND，
    // 撞多个 → E_AMBIGUOUS），分支不合法由 SDK 抛 E_NO_SUCH_BRANCH——都是统一错误出口，
    // 不转进 errors 清单。路径上有未决的选择时两张表扣下不产出：choices_needed 列出待选，
    // stderr 提醒；两张表保持空表（键恒在），退出码不变（未决选择不是错）
    const choices = parseChooseArgs(opts.choose, (ref) => resolveInMap(staged.ws.nodes, ref));
    const view = aggregateView(root, ws.nodes, choices === undefined ? undefined : { choices });

    if (view.choicesNeeded !== undefined) {
      hint(
        `${view.choicesNeeded.length} choice(s) still undecided — needs/gets stay empty until each is decided; ` +
          'rerun with --choose <node-hash>:<branch-hash> (repeatable; see choices_needed)',
      );
    }

    printQualityHints(ws.nodes, root);
    printJson({
      target: arg,
      ...(draftName !== null ? { draft: draftName } : {}),
      path: file,
      root_hash: root,
      errors,
      warnings,
      needs: view.externalInputs ?? [],
      gets: view.finalOutputs ?? [],
      choices_needed: view.choicesNeeded ?? [],
      pending_blobs: pending,
    });
    return errors.length > 0 ? EXIT.FAILED : EXIT.OK;
  } finally {
    staged.dispose();
  }
}

/** qualityWarnings 的 W_* → findings（QualityWarning 本来就带 hash 与节点名） */
function qualityFindings(ws: Workspace, root: string): PreflightFinding[] {
  return qualityWarnings([root], ws.nodes).map((w) => ({ code: w.code, message: w.message, hash: w.hash, name: w.name }));
}

/** 展开文档的树走一遍：带 attachments 的节点（action——practice 不带附件表）里，本节点自己的
 *  content 没引用到的附件各一条 W_ATTACH_UNREFERENCED（hash/name 是附件的）。引用提取用 SDK
 *  的 extractMediaRefs——代码围栏与行内代码里的写法不算引用（不自己写正则）。同一附件的同一
 *  条只报一次（DAG 共享的子树在展开文档里出现多份，message 去重把重复行收掉）。 */
function unreferencedAttachments(node: unknown, out: PreflightFinding[] = [], seen: Set<string> = new Set()): PreflightFinding[] {
  if (node === null || typeof node !== 'object') return out;
  const n = node as { attachments?: { name?: unknown; hash?: unknown }[]; content?: unknown; children?: unknown[] };
  if (Array.isArray(n.attachments) && typeof n.content === 'string') {
    const refs = new Set(extractMediaRefs(n.content));
    for (const a of n.attachments) {
      if (typeof a.name !== 'string' || a.name === '' || typeof a.hash !== 'string' || a.hash === '') continue;
      if (refs.has(a.name)) continue;
      const finding: PreflightFinding = {
        code: 'W_ATTACH_UNREFERENCED',
        message: `attachment "${a.name}" (${a.hash}) is not referenced from this step's content`,
        hash: a.hash,
        name: a.name,
        hint: `reference it where the reader should open it — ![${a.name}](${a.name}) in this step's content`,
      };
      if (seen.has(finding.message)) continue;
      seen.add(finding.message);
      out.push(finding);
    }
  }
  for (const c of n.children ?? []) unreferencedAttachments(c, out, seen);
  return out;
}
