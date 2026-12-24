import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { json, pop, tempDataDir } from './helpers.js';

/**
 * JSON 语法错的报错位置（issue #9）：E_JSON 的 message 是引擎原话，带出错的行号与列号——
 * 手写文档的人第一眼要知道改哪一行。行列号由 Node 的 JSON 引擎给出（22、24 都有），CLI
 * 不另算，所以这里断言“行号列号在、且指到出错的那一行”，不钉死列号。
 * `lint <文件>` 是建稿前的只读校验入口；`new --from` 读到坏 JSON 时不落盘。
 */

/** 第 3 行的字符串里有一个非法转义（`\$` 在 JSON 里不合法） */
const BAD_ESCAPE = ['{', '  "name": "Price",', '  "content": "costs \\$_5 in total"', '}', ''].join('\n');

function writeBad(home: string): string {
  const file = path.join(home, 'bad.json');
  fs.writeFileSync(file, BAD_ESCAPE, 'utf8');
  return file;
}

describe('JSON 语法错的行列号（issue #9）', () => {
  it('lint <文件>：errors[0] 是 E_JSON，message 带出错的行号与列号（只读，不建稿）', async () => {
    const home = tempDataDir();
    const file = writeBad(home);
    const r = await pop(home, ['lint', file]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const body = json(r.stdout);
    expect(body.root_hash).toBeNull();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].code).toBe('E_JSON');
    expect(body.errors[0].message).toMatch(/Bad escaped character in JSON at position \d+ \(line 3 column \d+\)$/);
    expect(fs.existsSync(path.join(home, 'drafts'))).toBe(false);
  });

  it('new --from 同一个文件：E_JSON 退出 1、不落盘，message 同样带行列号', async () => {
    const home = tempDataDir();
    const file = writeBad(home);
    const r = await pop(home, ['new', 'seeded', '--from', file]);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(1);
    const error = json(r.stdout).error;
    expect(error.code).toBe('E_JSON');
    expect(error.message).toMatch(/\(line 3 column \d+\)$/);
    expect(fs.existsSync(path.join(home, 'drafts', 'seeded.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'drafts', 'seeded.meta.json'))).toBe(false);
  });
});
