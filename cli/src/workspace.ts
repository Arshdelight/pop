import path from 'node:path';
import type { Workspace } from '@arshdelight/pop-sdk';

/**
 * 预检的子树文件集（与 SDK validateWorkspace 的 issue.file 同形态的键）——预检只看根子树内的
 * 校验问题，不连坐取回来的引用文档里别的历史问题（1.0 起本地没有节点池，文件集只作筛选用）。
 */
export function subtreeFiles(ws: Workspace, root: string): Set<string> {
  const out = new Set<string>();
  const walk = (h: string): void => {
    // 与 sdk validateWorkspace 的 issue.file 同构（nodeFile 用 path.join——Windows 反斜杠）
    const f = path.join('nodes', `${h.slice('sha256:'.length)}.md`);
    if (out.has(f)) return;
    out.add(f);
    const n = ws.nodes.get(h);
    if (n && n.type !== 'action') {
      for (const c of n.children) walk(c.hash);
    }
  };
  walk(root);
  return out;
}
export function poolPathFor(dir: string): string {
  return path.join(dir, '.practi');
}
