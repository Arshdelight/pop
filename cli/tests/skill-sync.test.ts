import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 随 npm 包发布的 use-practi skill（cli/skills/，列在 cli/package.json 的 files 里）与仓库根的源
 * （skills/use-practi/）是两份手工同步的副本，构建时不会自动拷贝。2026-12-17 发版前审查发现包内那份
 * 落后了一版（org set 写成了不存在的 --visibility）——agent 照包内文档敲会直接报用法错。
 * 这里逐文件比内容（换行符差异不算），再漏同步会直接红。
 */

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(cliRoot, '..', 'skills', 'use-practi');
const shipped = path.join(cliRoot, 'skills', 'use-practi');

/** 目录下全部文件：相对路径（/ 分隔）→ 归一化换行后的内容 */
function readTree(root: string, rel = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [file, content] of readTree(root, child)) out.set(file, content);
    } else {
      out.set(child, fs.readFileSync(path.join(root, child), 'utf8').replace(/\r\n/g, '\n'));
    }
  }
  return out;
}

describe('随包发布的 use-practi skill 与仓库根的源一致', () => {
  it('cli/skills/use-practi 与 skills/use-practi 逐文件相同（含 examples）', () => {
    const a = readTree(source);
    const b = readTree(shipped);
    expect(a.size).toBeGreaterThan(1); // SKILL.md ＋ examples
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
    for (const [file, content] of a) {
      expect(b.get(file), file).toBe(content);
    }
  });
});
