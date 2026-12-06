import fs from 'node:fs';
import path from 'node:path';
import { openPool, resolveRepo } from '../practice.js';
import { printJson } from '../cli/output.js';
import { CliError, EXIT } from '../cli/errors.js';

/**
 * practi gc — 清架工：清理孤儿 blob（盘上存在、但没有任何已存节点引用的附件字节）。
 * 引用判定刻意取「盘上全部节点」而非「头文档可达」——历史修订留着的节点、间接
 * 节点挂着的附件都算被引用，清架只清真正无主的字节（edit 的 GC 不碰 blobs，字节
 * 只有这道手动门）。默认 dry-run 只报不清，--apply 才动手；nodes 不归它管。
 * stdout 只有一个 JSON 值：orphans 逐项 hash+size、bytes 合计、removed 是否真删了。
 */

export interface GcOpts {
  dir?: string;
  apply: boolean;
}

export function runGc(opts: GcOpts): number {
  const repo = resolveRepo({ dir: opts.dir, verb: 'gc' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'gc works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ws = openPool(repo);

  // 附件只长在 action 上（schema 保证 practice 无 attachments），扫一遍全部节点即可
  const referenced = new Set<string>();
  for (const node of ws.nodes.values()) {
    if (node.type !== 'action') continue;
    for (const att of node.attachments ?? []) referenced.add(att.hash);
  }

  const orphans: { hash: string; file: string; size: number }[] = [];
  const blobsDir = path.join(repo.poolDir, 'blobs');
  if (fs.existsSync(blobsDir)) {
    for (const shard of fs.readdirSync(blobsDir)) {
      const shardDir = path.join(blobsDir, shard);
      let names: string[];
      try {
        names = fs.readdirSync(shardDir);
      } catch {
        continue; // 非目录条目（人手放的杂物）：不删不报，只跳过
      }
      for (const name of names) {
        if (!/^[0-9a-f]{64}$/.test(name)) continue; // 抽屉里的杂物（.DS_Store 等）：不删不报
        const hash = `sha256:${name}`;
        if (referenced.has(hash)) continue;
        const file = path.join(shardDir, name);
        let size: number;
        try {
          size = fs.statSync(file).size;
        } catch {
          continue; // 扫描瞬间被人拿走：跳过
        }
        orphans.push({ hash, file, size });
      }
    }
  }

  const removed = opts.apply === true && orphans.length > 0;
  if (removed) {
    for (const o of orphans) fs.unlinkSync(o.file);
    // 抽屉清空了就顺手撤掉（撤不掉=还有东西，不硬来）
    for (const dir of new Set(orphans.map(o => path.dirname(o.file)))) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // 非空或已消失：留着无妨
      }
    }
  }
  printJson({
    orphans: orphans.map((o) => ({ hash: o.hash, size: o.size })),
    bytes: orphans.reduce((s, o) => s + o.size, 0),
    removed,
  });
  return 0;
}
