import { resolveNodeRef } from '@arshdelight/pop-sdk';
import { openPool, resolveRepo } from '../practice.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT } from '../cli/errors.js';
import { nodeIndexFields, similarDocs, subtreeHashes, subtreeIndexFields } from '../retrieval.js';

export interface SimilarOpts {
  dir?: string;
  /** 节点引用（全哈希或 ≥4 位唯一前缀） */
  ref: string;
  limit: number;
}

interface SimilarRow {
  hash: string;
  type: string;
  op?: string;
  name: string;
  score: number;
  shared: string[];
}

/**
 * practi similar <hash>：按**内容**找近邻（同一主题的不同措辞）。
 *
 * 与 search 的分工：search 是你记得某个词、要把它找回来；similar 是你已拿着一个
 * 节点、想知道「还有谁在讲同一件事」——中文没有分词，换个说法子串就搜不到，这一
 * 条补的正是那个短板。
 *
 * 边界（help 里也写明）：纯字面近邻（字符 bigram + 拉丁词的 tf-idf 余弦），
 * **不做语义理解**；零依赖、全本地、输出确定。目标文本取整棵子树聚合并排除自身
 * 子树——practice 的根往往只有一句话，信息在步骤里。
 * stdout 只有一个 JSON 值（原 --json 的形状）；字面检索的免责尾注走 stderr。
 */
export function runSimilar(opts: SimilarOpts): number {
  const repo = resolveRepo({ dir: opts.dir, verb: 'similar' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'similar works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ws = openPool(repo);
  const root = resolveNodeRef(ws, opts.ref); // 不存在/前缀歧义 → E_NOT_FOUND / E_AMBIGUOUS
  const node = ws.nodes.get(root)!;

  const target = subtreeIndexFields(root, ws.nodes);
  const exclude = subtreeHashes(root, ws.nodes);
  // 全量节点（哈希升序 → 索引与结果确定），含历史修订的节点
  const docs = [...ws.nodes.keys()].sort().map(h => nodeIndexFields(h, ws.nodes.get(h)!));
  const hits = similarDocs(docs, target, exclude, opts.limit);

  const rows: SimilarRow[] = hits.map((hit) => {
    const n = ws.nodes.get(hit.hash)!;
    return {
      hash: hit.hash,
      type: n.type,
      ...(n.type === 'practice' ? { op: n.op } : {}),
      name: n.name,
      score: hit.score,
      shared: hit.shared,
    };
  });

  const top = rows[0]?.score ?? 0;
  const pct = (s: number): number => (top > 0 ? Math.round((s / top) * 100) : 0);

  if (rows.length > 0) {
    hint(`${rows.length} similar node(s) — literal (character-bigram) neighbours only, no semantics`);
    hint('% is relative to the closest hit; the absolute score (1.0 = identical content) is on every result');
  }
  // score 是绝对比例（1.0 = 内容完全相同，跨节点可比）；scorePct 是同一次结果内的相对刻度
  printJson({
    target: {
      hash: root,
      type: node.type,
      ...(node.type === 'practice' ? { op: node.op } : {}),
      name: node.name,
      nodes: exclude.size,
    },
    results: rows.map((r) => ({ ...r, scorePct: pct(r.score) })),
    total: rows.length,
  });
  return 0;
}
