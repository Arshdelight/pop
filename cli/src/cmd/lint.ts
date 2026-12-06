import { qualityWarnings, type QualityWarning } from '@arshdelight/pop-sdk';
import { openPool, chainHead, resolveRepo } from '../practice.js';
import { printJson } from '../cli/output.js';
import { CliError, EXIT } from '../cli/errors.js';

export interface LintOpts {
  dir?: string;
}

/**
 * practi lint —— 当前实例当前支头的记录质量审计。
 *
 * `W_*` 原本只在创建内容的那一刻出现一次，于是历史提示会静静积在语料里：
 * 你知道「当时该补点什么」，但没有任何命令能把这些欠账列出来。lint 就是那道门：
 * 复用同一份 `qualityWarnings`（口径与创建时完全一致，不另立标准），审当前支的头文档。
 *
 * 纯读、不阻断：退出码恒为 0，它不是门禁，是清单。stdout 只有一个 JSON 值；
 * 空链（还没有首版）也是同一个形状——head 为 null、total/byCode/items 全空。
 */
export function runLint(opts: LintOpts): number {
  const repo = resolveRepo({ dir: opts.dir, verb: 'lint' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'lint works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ws = openPool(repo);
  const head = chainHead(repo.chain);
  const warnings: QualityWarning[] = head === null ? [] : qualityWarnings([head], ws.nodes);

  printJson({
    head,
    practice: repo.chain.owner ? `${repo.chain.owner}/${repo.chain.name}` : repo.chain.name,
    branch: repo.chain.current,
    nodes: ws.nodes.size,
    total: warnings.length,
    byCode: summarise(warnings),
    items: warnings,
  });
  return 0;
}

/** 按码聚合，并带上该类提示的「说明」（取第一条的 message 去掉具体数字前的那截） */
function summarise(warnings: readonly QualityWarning[]): { code: string; count: number; message: string }[] {
  const byCode = new Map<string, { count: number; message: string }>();
  for (const w of warnings) {
    const cur = byCode.get(w.code);
    if (cur === undefined) byCode.set(w.code, { count: 1, message: w.message });
    else cur.count++;
  }
  return [...byCode.entries()]
    .map(([code, v]) => ({ code, count: v.count, message: v.message }))
    .sort((a, b) => (b.count - a.count) || (a.code < b.code ? -1 : 1));
}
