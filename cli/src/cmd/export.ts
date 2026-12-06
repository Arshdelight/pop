import fs from 'node:fs';
import { exportSubtree, resolveNodeRef } from '@arshdelight/pop-sdk';
import { openPool, resolveRepo } from '../practice.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface ExportOpts {
  positional: string[];
  /** -o <file>：写入文件（缺省=打印到 stdout，可管道） */
  out?: string;
  dir?: string;
}

/**
 * practi export <hash> [-o <file>]：取实例池中的任意修订为 pop 文档 JSON。
 * 当前版直接改工作文件即可；export 服务于历史旧版（对照/回滚参考）。
 * 管道形态无装饰输出（文档本身就是一个 JSON 值）；-o 落盘时出 { hash, file }。
 */
export function runExport(opts: ExportOpts): number {
  const repo = resolveRepo({ dir: opts.dir, verb: 'export' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'export works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ref = opts.positional[0];
  if (!ref) {
    throw new UsageError('missing the revision to export — give a hash (prefix OK)', 'export <hash> [-o <file>]');
  }
  const ws = openPool(repo);
  // resolveNodeRef 的 PracticeError（E_NOT_FOUND 等）原样上抛——reportFatal 出 JSON
  const hash = resolveNodeRef(ws, ref);
  const node = ws.nodes.get(hash);
  if (!node) {
    throw new CliError('E_LOCAL', `node not found: ${hash}`, EXIT.FAILED);
  }
  const json = JSON.stringify(exportSubtree(node, ws.nodes), null, 2) + '\n';
  if (opts.out) {
    fs.writeFileSync(opts.out, json, 'utf8');
    printJson({ hash, file: opts.out });
  } else {
    process.stdout.write(json);
  }
  return 0;
}
