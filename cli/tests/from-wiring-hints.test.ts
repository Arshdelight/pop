import { describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { json, pop, tempDataDir, writeDoc } from './helpers.js';

/**
 * practi lint 的接线报错要带「可照着修」的 hint（issue #10/#13）：存量哈希指认生产步骤、
 * 输出名当标签给出 "@<步骤名>" 写法——证明 SDK 的 hint 一路出现在 lint 的报告里。
 * 文档不含 {hash} 引用，不需要 mock hub、不需要登录：裸配置家直接 lint 文件路径。
 */

/* 步骤名和输出名刻意不同，才能测出「按输出名写 @」的错 */
const PRODUCER = {
  name: 'Backup the site',
  description: 'Take a full backup first.',
  content: 'Run the database dump and copy the uploads folder aside, then check both archives open without errors before going on to the next step.',
  outputs: [{ name: 'backup archive', spec: 'opens cleanly' }],
};
const CONSUMER = {
  name: 'Restore the site',
  description: 'Put the backup back.',
  content: 'Upload the archive to the server, unpack it over the web root and drop the database dump back in, then load the home page to confirm.',
  inputs: [{ name: 'backup archive', from: '@Backup the site' }],
  outputs: [{ name: 'restored site', spec: 'home page loads' }],
};
const DOC = {
  name: 'Move a site',
  description: 'From backup to restored site.',
  children: [PRODUCER, CONSUMER],
};
// 「存量哈希」的取法：先按原稿解析取出生产步骤的哈希，之后把 PRODUCER 的 content 改掉（哈希即变）
const STALE = [...parseDocument(DOC).nodeHashes].find(([, n]) => n.name === 'Backup the site')![0];
/** 存量哈希场景的文档：PRODUCER 的 content 改掉，CONSUMER 拿着改前的哈希（浅拷贝夹具，互不污染） */
function staleDoc(): unknown {
  return {
    ...DOC,
    children: [
      { ...PRODUCER, content: `${PRODUCER.content} Also verify the dump restores on a clean machine.` },
      { ...CONSUMER, inputs: [{ name: 'backup archive', from: STALE }] },
    ],
  };
}

describe('lint：接线报错的 hint 指认生产步骤', () => {
  it('存量哈希指向被编辑的步骤 → exit 1，errors[0] E_FLOW_FROM，hint 给出 "from": "@<生产步骤>"', async () => {
    const out = await pop(tempDataDir(), ['lint', writeDoc(tempDataDir(), 'stale.json', staleDoc())]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(1);
    const body = json(out.stdout);
    expect(body.errors[0].code).toBe('E_FLOW_FROM');
    expect(body.errors[0].hint).toContain('"from": "@Backup the site"');
  });

  it('把输出名当 @ 标签 → exit 1，errors[0] E_SCHEMA，hint 给出 "from": "@<生产步骤>"', async () => {
    const doc = { ...DOC, children: [PRODUCER, { ...CONSUMER, inputs: [{ name: 'backup archive', from: '@backup archive' }] }] };
    const out = await pop(tempDataDir(), ['lint', writeDoc(tempDataDir(), 'label.json', doc)]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(1);
    const body = json(out.stdout);
    expect(body.errors[0].code).toBe('E_SCHEMA');
    expect(body.errors[0].hint).toContain('"from": "@Backup the site"');
  });
});
