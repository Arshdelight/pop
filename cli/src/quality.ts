import { qualityWarnings, type QualityWarning } from '@arshdelight/pop-sdk';
import { shortHash } from './render.js';

/**
 * 打印本次子树的 W_* 提示。
 *
 * 只在**检查通过之后**调用：W_* 永远不阻断，调用点本身就是「放行」的证明。
 * nodes 是「根子树里每个节点的哈希 → 节点」——调用方给最终那份文档的（push 回填 origin 之后
 * 根与节点哈希都变了，拿回填前的工作台来查会一条都查不到）。
 * 输出刻意走 stderr（stdout 留给 JSON），并且刻意不叫 "warning"——new 用 "warning:" 说的是
 * E_* 拒收，两者混用会让 agent 把提示当阻断。
 */
export function printQualityHints(nodes: Parameters<typeof qualityWarnings>[1], root: string): number {
  const warnings = qualityWarnings([root], nodes);
  if (warnings.length === 0) return 0;

  // 按节点分组：一个节点的多条提示合起来才是「这一步要补什么」
  const groups = new Map<string, QualityWarning[]>();
  for (const w of warnings) {
    const list = groups.get(w.hash);
    if (list === undefined) groups.set(w.hash, [w]);
    else list.push(w);
  }

  console.error(`\nquality hints — ${warnings.length} on ${groups.size} node(s). W_* never block: the push went through; they are prompts to go back and fill in content.`);
  for (const [hash, list] of groups) {
    const n = nodes.get(hash);
    const tag = n === undefined ? '' : n.type === 'practice' ? `practice·${n.op}` : 'action';
    console.error(`  "${list[0].name}"  [${tag}]  ${shortHash(hash)}`);
    for (const w of list) console.error(`      ${w.code.padEnd(15)} ${w.message}`);
  }
  console.error('  E_* issues refuse a push (nothing is sent); W_* hints never do — pop-spec §6, SKILL.md "E_ blocks, W_ only prompts".');
  return warnings.length;
}
