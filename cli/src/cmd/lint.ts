import path from 'node:path';
import { aggregateView, qualityWarnings, type ValidationIssue, type Workspace } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printQualityHints } from '../quality.js';
import { collectAttachmentHashes } from '../client.js';
import { draftExists, draftFile, loadDraftMeta, validateDraftName } from '../drafts.js';
import { stageDoc } from '../preflight.js';

export interface LintOpts {
  positional: string[];
  dataDir?: string;
}

/** stdout 的 errors/warnings 每项（规格 2.4）：{ code, message, hash?, name?, hint? } */
interface LintFinding {
  code: string;
  message: string;
  hash?: string;
  name?: string;
  hint?: string;
}

const LINT_USAGE = 'lint <draft|file>';

/**
 * practi lint <稿名|文件>（practi 1.0，规格 2.4）：上传前自检。参数是已存在的工作稿名就按
 * 工作稿，否则按文件路径。预检（preflight.ts，与 push 共用）：读 → JSON.parse → 解析
 * {hash} 子引用（联网取回，需要登录）→ 导入临时工作台 → 校验根子树（忽略 E_BLOB_MISSING）。
 * 读不了、JSON 坏、引用 404、导入被拒（E_SCHEMA/E_MEDIA_REF 等）走统一错误出口（退出 1）；
 * 根子树的 E_* 校验问题进 errors（退出 1），W_* 提示进 warnings 且照 printQualityHints 打
 * stderr，退出码不变。needs/gets 是 SDK aggregateView 的 externalInputs / finalOutputs
 * 两张对外清单（按稿名时顺带回 pending_blobs，并给没被文档引用的附件发 W_BLOB_UNATTACHED）。
 */
export async function runLint(opts: LintOpts): Promise<number> {
  const arg = opts.positional[0];
  if (arg === undefined) throw new UsageError('lint takes a draft name or a document file', LINT_USAGE);
  const dataDir = opts.dataDir ?? defaultDataDir();
  // 已存在的工作稿名 → 按工作稿；否则按文件路径（含路径分隔符或指向现存文件）
  const checked = validateDraftName(arg);
  const draftName = checked.ok && draftExists(dataDir, checked.name) ? checked.name : null;
  const file = draftName !== null ? draftFile(dataDir, draftName) : path.resolve(arg);

  const staged = await stageDoc(file, dataDir);
  try {
    const { root, ws } = staged;
    const errors: LintFinding[] = staged.issues.map((i) => issueToFinding(ws, i));

    const warnings: LintFinding[] = qualityFindings(ws, root);

    // 本地提示：pending_blobs 里有、但展开后的文档任何节点都没引用的附件
    const pending = draftName !== null ? (loadDraftMeta(dataDir, draftName)?.pending_blobs ?? []) : [];
    const attached = collectAttachmentHashes(staged.expanded);
    for (const blob of pending) {
      if (attached.has(blob.hash)) continue;
      const finding: LintFinding = {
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
    // 路径上有未决的选择时 aggregateView 不产出这两张表——按空表报告
    const view = aggregateView(root, ws.nodes);

    printQualityHints(ws, root);
    printJson({
      target: arg,
      ...(draftName !== null ? { draft: draftName } : {}),
      path: file,
      root_hash: root,
      errors,
      warnings,
      needs: view.externalInputs ?? [],
      gets: view.finalOutputs ?? [],
      pending_blobs: pending,
    });
    return errors.length > 0 ? EXIT.FAILED : EXIT.OK;
  } finally {
    staged.dispose();
  }
}

/** 校验问题 → findings：file（nodes/<hex>.md）还原成节点哈希，名字从 workspace 补 */
function issueToFinding(ws: Workspace, i: ValidationIssue): LintFinding {
  const hex = path.basename(i.file).replace(/\.md$/, '');
  const hash = /^[0-9a-f]{64}$/.test(hex) ? `sha256:${hex}` : undefined;
  const name = hash !== undefined ? ws.nodes.get(hash)?.name : undefined;
  return {
    code: i.code,
    message: i.message,
    ...(hash !== undefined ? { hash } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(i.hint !== undefined ? { hint: i.hint } : {}),
  };
}

/** qualityWarnings 的 W_* → findings（QualityWarning 本来就带 hash 与节点名） */
function qualityFindings(ws: Workspace, root: string): LintFinding[] {
  return qualityWarnings([root], ws.nodes).map((w) => ({ code: w.code, message: w.message, hash: w.hash, name: w.name }));
}
