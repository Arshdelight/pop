import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '@arshdelight/pop-sdk';
import { freePort, json, pop, tempDataDir } from './helpers.js';

/**
 * practi blob add（practi 1.0 第 1b-2 步，规格 2.5）：字节存进本地附件库
 * （<配置家>/blobs/，内容寻址）——不联网上传（URL 抓取除外）。两个位置参数且第一个是
 * 现存工作稿名＝挂接模式：条目记进 meta 的 pending_blobs（按哈希去重）；--at 把条目追加
 * 到唯一内联节点的 attachments 并原子写回（不记 file_hash）。mime 非四种图／超 10MB 只
 * stderr 提醒。全程不联网——测试不需要 mock hub，只用临时配置家。
 */

const BLOB_BYTES = Buffer.from('fake png bytes for the blob-draft suite');
const FIG_HASH = `sha256:${createHash('sha256').update(BLOB_BYTES).digest('hex')}`;

/** 两步的工作稿（steep 的 content 引用了附件名——blob add --at 之前媒体引用是悬空的，
 *  但 blob add 不做媒体校验，正好覆盖这个先写引用后挂附件的顺序） */
const DOC_TREE = {
  type: 'practice',
  name: 'Brew tea',
  op: 'seq',
  children: [
    { type: 'action', name: 'boil water', content: 'Boil it.', outputs: [{ name: 'boiled', spec: 'exists' }] },
    { type: 'action', name: 'steep', content: 'See ![fig](fig.png) for the color of the liquor.', outputs: [{ name: 'steeped', spec: 'exists' }] },
  ],
};
/** 重名节点的文档（E_DUP_NAME 的候选） */
const DOC_TWINS = {
  type: 'practice',
  name: 'Twin steps',
  op: 'par',
  children: [
    { type: 'action', name: 'step', content: 'First twin.', outputs: [{ name: 'first', spec: 'exists' }] },
    { type: 'action', name: 'step', content: 'Second twin.', outputs: [{ name: 'second', spec: 'exists' }] },
  ],
};

const draftFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.json`);
const metaFile = (home: string, name: string): string => path.join(home, 'drafts', `${name}.meta.json`);
const readMeta = (home: string, name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(metaFile(home, name), 'utf8')) as Record<string, unknown>;
/** 手写一份 meta（摆 file_hash 用，验「挂接不动指纹」） */
function writeMeta(home: string, name: string, patch: Record<string, unknown>): void {
  fs.writeFileSync(
    metaFile(home, name),
    `${JSON.stringify({ version: 1, name, created_at: '2026-12-19T00:00:00.000Z', file_hash: null, source: null, base: null, last_push: null, pending_blobs: [], ...patch }, null, 2)}\n`,
    'utf8',
  );
}
const hexOf = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const blobPath = (home: string, hash: string): string => {
  const hex = hash.slice('sha256:'.length);
  return path.join(home, 'blobs', hex.slice(0, 2), hex);
};

function writeDraft(home: string, name: string, doc: unknown): string {
  fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
  const file = draftFile(home, name);
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return file;
}

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const port = await freePort();
  server = http.createServer((req, res) => {
    if (req.url === '/fig.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(BLOB_BYTES);
      return;
    }
    if (req.url === '/notes.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(Buffer.from('plain text notes'));
      return;
    }
    // 服务器不认得类型时给 octet-stream：CLI 要自己按内容判
    if (req.url === '/deploy.cnf') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from('PORT=8080\n'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.close();
});

describe('blob add：只暂存（不上网）', () => {
  it('本地文件：条目 + storage local，字节落在 blobs/<2hex>/<hex>，stderr 给粘贴指引', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);
    const out = await pop(home, ['blob', 'add', file]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length, storage: 'local' });
    const stored = fs.readFileSync(blobPath(home, FIG_HASH));
    expect(stored.equals(BLOB_BYTES)).toBe(true);
    expect(out.stderr).toMatch(/paste this object into an action's "attachments"/);
    expect(out.stderr).toMatch(/practi blob add <draft> /);
    expect(out.stderr).toMatch(/--at <node>/);
    // 只暂存：不触碰任何工作稿的 meta（这里压根没有工作稿）
    expect(fs.existsSync(path.join(home, 'drafts'))).toBe(false);
  });

  it('--name 改条目名；URL 抓取（25MB 上限内）：mime 取 content-type、名取路径基名', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);
    const named = await pop(home, ['blob', 'add', file, '--name', 'chart']);
    expect(named.code).toBe(0);
    expect(json(named.stdout)).toMatchObject({ name: 'chart', hash: FIG_HASH, mime: 'image/png' });

    const url = await pop(home, ['blob', 'add', `${baseUrl}/fig.png`]);
    expect(url.code, `stdout=${url.stdout} stderr=${url.stderr}`).toBe(0);
    expect(json(url.stdout)).toEqual({ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length, storage: 'local' });

    const txt = await pop(home, ['blob', 'add', `${baseUrl}/notes.txt`]);
    expect(txt.code).toBe(0);
    expect(json(txt.stdout)).toMatchObject({ name: 'notes.txt', mime: 'text/plain' });
  });

  it('读不到的文件 → E_LOCAL 退出 1；URL 404 → E_LOCAL；缺参数 → 用法错 64', async () => {
    const home = tempDataDir();
    const ghost = await pop(home, ['blob', 'add', './no-such-file.png']);
    expect(ghost.code).toBe(1);
    expect(json(ghost.stdout).error.code).toBe('E_LOCAL');
    expect(json(ghost.stdout).error.message).toMatch(/cannot read/);

    const miss = await pop(home, ['blob', 'add', `${baseUrl}/ghost.png`]);
    expect(miss.code).toBe(1);
    expect(json(miss.stdout).error.message).toMatch(/HTTP 404/);

    const noArgs = await pop(home, ['blob', 'add']);
    expect(noArgs.code).toBe(64);
    expect(json(noArgs.stdout).error.code).toBe('E_USAGE');
  });

  it('非图片 mime、超 10MB → 各一条 stderr 提醒（不拦，条目照给）', async () => {
    const home = tempDataDir();
    const pdf = path.join(tempDataDir(), 'doc.pdf');
    fs.writeFileSync(pdf, Buffer.from('%PDF-1.4 tiny'));
    const pdfOut = await pop(home, ['blob', 'add', pdf]);
    expect(pdfOut.code).toBe(0);
    expect(json(pdfOut.stdout)).toMatchObject({ mime: 'application/pdf', storage: 'local' });
    expect(pdfOut.stderr).toMatch(/not an image \(png\/jpeg\/webp\/gif\) or a text file/);
    expect(pdfOut.stderr).not.toMatch(/10MB cap/);

    const big = path.join(tempDataDir(), 'big.png');
    fs.writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
    const bigOut = await pop(home, ['blob', 'add', big]);
    expect(bigOut.code).toBe(0);
    expect(json(bigOut.stdout)).toMatchObject({ size: 10 * 1024 * 1024 + 1 });
    expect(bigOut.stderr).toMatch(/over the 10MB cap/);
    expect(bigOut.stderr).not.toMatch(/not an image/);
  });

  it('文本附件：.py 当文本不提醒；.txt 超 50000 字符、含 NUL 各出提醒；.png 照旧无提醒', async () => {
    const home = tempDataDir();

    // 代码扩展名按 text/plain 收——合格文本，不出任何提醒
    const script = path.join(tempDataDir(), 'deploy.py');
    fs.writeFileSync(script, Buffer.from('print("hello")\n', 'utf8'));
    const pyOut = await pop(home, ['blob', 'add', script]);
    expect(pyOut.code).toBe(0);
    expect(json(pyOut.stdout)).toMatchObject({ mime: 'text/plain', storage: 'local' });
    expect(pyOut.stderr).not.toMatch(/note: the hub/);

    // 小 .png 照旧合格：不出提醒
    const png = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(png, BLOB_BYTES);
    const pngOut = await pop(home, ['blob', 'add', png]);
    expect(pngOut.code).toBe(0);
    expect(pngOut.stderr).not.toMatch(/note: the hub/);

    // 超 50,000 字符的 .txt → 字符上限提醒（不拦，条目照给）
    const longTxt = path.join(tempDataDir(), 'long.txt');
    fs.writeFileSync(longTxt, Buffer.from('a'.repeat(60_000), 'utf8'));
    const longOut = await pop(home, ['blob', 'add', longTxt]);
    expect(longOut.code).toBe(0);
    expect(json(longOut.stdout)).toMatchObject({ mime: 'text/plain', size: 60_000 });
    expect(longOut.stderr).toMatch(/text attachments are limited to 50000 characters on the hub/);
    expect(longOut.stderr).not.toMatch(/10MB cap/);
    expect(longOut.stderr).not.toMatch(/not an image/);

    // 含 NUL 的 .txt → NUL 提醒（不拦，条目照给）
    const nulTxt = path.join(tempDataDir(), 'nul.txt');
    fs.writeFileSync(nulTxt, Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    const nulOut = await pop(home, ['blob', 'add', nulTxt]);
    expect(nulOut.code).toBe(0);
    expect(json(nulOut.stdout)).toMatchObject({ mime: 'text/plain' });
    expect(nulOut.stderr).toMatch(/text contains NUL or other control bytes/);
    expect(nulOut.stderr).not.toMatch(/limited to 50000 characters/);
  });

  it('表外扩展名按内容判：.css、.html、.zzz 的文本 → text/plain 不提醒；表外的二进制 → octet-stream 提醒；URL 给 octet-stream 的文本也按文本收', async () => {
    const home = tempDataDir();
    // 2026-12-30：.css、.html 漏在扩展名表外，被记成 octet-stream，阅读页把它们当图片渲染成了破图
    const css = path.join(tempDataDir(), 'style.css');
    fs.writeFileSync(css, Buffer.from(':root { color: #333; }\n', 'utf8'));
    const cssOut = await pop(home, ['blob', 'add', css]);
    expect(cssOut.code).toBe(0);
    expect(json(cssOut.stdout)).toMatchObject({ name: 'style.css', mime: 'text/plain', storage: 'local' });
    expect(cssOut.stderr).not.toMatch(/note: the hub/);

    const html = path.join(tempDataDir(), 'index.html');
    fs.writeFileSync(html, Buffer.from('<!doctype html>\n<title>页</title>\n', 'utf8'));
    const htmlOut = await pop(home, ['blob', 'add', html]);
    expect(json(htmlOut.stdout)).toMatchObject({ name: 'index.html', mime: 'text/plain' });

    const odd = path.join(tempDataDir(), 'sheet.zzz');
    fs.writeFileSync(odd, Buffer.from('a,b\n1,2\n', 'utf8'));
    const oddOut = await pop(home, ['blob', 'add', odd]);
    expect(json(oddOut.stdout)).toMatchObject({ name: 'sheet.zzz', mime: 'text/plain' });
    expect(oddOut.stderr).not.toMatch(/note: the hub/);

    // 表外 + 二进制字节：仍是 octet-stream，提醒“不是图也不是文本”
    const bin = path.join(tempDataDir(), 'sheet.dat');
    fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    const binOut = await pop(home, ['blob', 'add', bin]);
    expect(json(binOut.stdout)).toMatchObject({ name: 'sheet.dat', mime: 'application/octet-stream' });
    expect(binOut.stderr).toMatch(/not an image \(png\/jpeg\/webp\/gif\) or a text file/);

    // 表内认得的类型（pdf）不因内容像文本而改判
    const pdf = path.join(tempDataDir(), 'plain.pdf');
    fs.writeFileSync(pdf, Buffer.from('%PDF-1.4 tiny'));
    const pdfOut = await pop(home, ['blob', 'add', pdf]);
    expect(json(pdfOut.stdout)).toMatchObject({ mime: 'application/pdf' });

    // 表内文本 + NUL 之外的控制字符（\x01）：hub 同样当二进制拒，这里要提醒
    const ctl = path.join(tempDataDir(), 'ctl.txt');
    fs.writeFileSync(ctl, Buffer.from([0x61, 0x01, 0x62]));
    const ctlOut = await pop(home, ['blob', 'add', ctl]);
    expect(json(ctlOut.stdout)).toMatchObject({ mime: 'text/plain' });
    expect(ctlOut.stderr).toMatch(/text contains NUL or other control bytes/);

    // URL：服务器给 octet-stream、扩展名表外（.cnf）→ 同样按内容判
    const url = await pop(home, ['blob', 'add', `${baseUrl}/deploy.cnf`]);
    expect(url.code).toBe(0);
    expect(json(url.stdout)).toMatchObject({ name: 'deploy.cnf', mime: 'text/plain' });
  });
});

describe('blob add：挂接模式（两个位置参数）', () => {
  it('第一个不是现存工作稿 → E_DRAFT_NOT_FOUND（hint 指 ls）；不是稿名的写法 → 用法错 64', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);
    const ghost = await pop(home, ['blob', 'add', 'ghost-draft', file]);
    expect(ghost.code).toBe(1);
    expect(json(ghost.stdout).error.code).toBe('E_DRAFT_NOT_FOUND');
    expect(json(ghost.stdout).error.hint).toContain('practi ls');

    const slash = await pop(home, ['blob', 'add', 'tester/ghost', file]);
    expect(slash.code).toBe(64);
    expect(json(slash.stdout).error.code).toBe('E_USAGE');
  });

  it('挂接（不给 --at）：字节入库、meta.pending_blobs 记一条、工作稿文件不动；同一文件再来一次按哈希去重', async () => {
    const home = tempDataDir();
    const draft = writeDraft(home, 'tea', DOC_TREE);
    const bytesFile = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(bytesFile, BLOB_BYTES);
    const before = fs.readFileSync(draft, 'utf8');
    const out = await pop(home, ['blob', 'add', 'tea', bytesFile]);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    expect(json(out.stdout)).toEqual({ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length, storage: 'local', draft: 'tea' });
    expect(out.stderr).toMatch(/paste this object into an action's "attachments"/);
    expect(fs.readFileSync(draft, 'utf8')).toBe(before); // 文件没被改
    const meta = readMeta(home, 'tea');
    expect(meta.pending_blobs).toEqual([{ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length }]);

    const again = await pop(home, ['blob', 'add', 'tea', bytesFile, '--name', 'renamed.png']);
    expect(again.code).toBe(0);
    // 按哈希去重：名字不同也不加第二条
    expect(readMeta(home, 'tea').pending_blobs).toHaveLength(1);
  });

  it('--at 唯一节点：条目追加到 attachments、文件原子写回、file_hash 不动、node 哈希是改写后的真值', async () => {
    const home = tempDataDir();
    const draft = writeDraft(home, 'tea', DOC_TREE);
    const bytesFile = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(bytesFile, BLOB_BYTES);
    const fpBefore = hexOf(draft);
    writeMeta(home, 'tea', { file_hash: fpBefore }); // 先有指纹，才验「挂接不动它」
    const out = await pop(home, ['blob', 'add', 'tea', bytesFile, '--at', 'steep']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as { node: { name: string; hash: string } };
    expect(body.draft).toBe('tea');
    expect(body.node.name).toBe('steep');

    const modified = JSON.parse(fs.readFileSync(draft, 'utf8')) as typeof DOC_TREE;
    const steep = modified.children[1] as { attachments?: { name: string; hash: string; mime: string; size: number }[] };
    expect(steep.attachments).toEqual([{ name: 'fig.png', hash: FIG_HASH, mime: 'image/png', size: BLOB_BYTES.length }]);
    // node 哈希＝改写后文档里该节点的真哈希（SDK parseDocument 算出来的那份）
    const parsed = parseDocument(modified);
    const trueHash = [...parsed.nodeHashes.entries()].find(([, n]) => n.name === 'steep')![0];
    expect(body.node.hash).toBe(trueHash);
    // 不记 file_hash：meta 里的指纹还是挂接前的
    expect(readMeta(home, 'tea').file_hash).toBe(fpBefore);
    expect(out.stderr).toMatch(/referenced in content as !\[caption\]\(fig\.png\)/);
  });

  it('文档含 @标签（inputs[].from 以 "@" 开头）→ node.hash 省略（算出的不是最终值），node.name 照给（1.0 第 9 节先行修复）', async () => {
    const home = tempDataDir();
    const bytesFile = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(bytesFile, BLOB_BYTES);
    // boil water 的输入声明来自 @Steep water（标签写法，hub 解析成哈希）
    const doc = {
      type: 'practice',
      name: 'Label tea',
      op: 'seq',
      children: [
        { type: 'action', name: 'Steep water', content: 'Steep the leaves in hot water.', outputs: [{ name: 'strong tea', spec: 'exists' }] },
        {
          type: 'action', name: 'pour', content: 'Pour it out.',
          inputs: [{ name: 'strong tea', from: '@Steep water' }],
          outputs: [{ name: 'cup of tea', spec: 'exists' }],
        },
      ],
    };
    writeDraft(home, 'labeled', doc);
    const out = await pop(home, ['blob', 'add', 'labeled', bytesFile, '--at', 'pour']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const body = json(out.stdout) as { node?: { name: string; hash?: string } };
    expect(body.node).toBeDefined();
    expect(body.node!.name).toBe('pour');
    expect('hash' in body.node!).toBe(false); // 有标签时不猜哈希——键整个省掉

    // 对照：无标签的文档照旧给真哈希
    writeDraft(home, 'plain', DOC_TREE);
    const plain = await pop(home, ['blob', 'add', 'plain', bytesFile, '--at', 'steep']);
    expect(plain.code).toBe(0);
    const plainBody = json(plain.stdout) as { node: { name: string; hash: string } };
    expect(typeof plainBody.node.hash).toBe('string');
  });

  it('--at 找不到 → E_NODE_NOT_FOUND；重名 → E_DUP_NAME（details 列候选的哈希与父节点）；挂到 practice 节点 → E_SCHEMA', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);

    writeDraft(home, 'tea', DOC_TREE);
    const missing = await pop(home, ['blob', 'add', 'tea', file, '--at', 'no-such-step']);
    expect(missing.code).toBe(1);
    expect(json(missing.stdout).error.code).toBe('E_NODE_NOT_FOUND');
    // 没写任何东西：meta 没被建、文件不动
    expect(fs.existsSync(metaFile(home, 'tea'))).toBe(false);
    expect((JSON.parse(fs.readFileSync(draftFile(home, 'tea'), 'utf8')) as typeof DOC_TREE).children[0]).not.toHaveProperty('attachments');

    const twins = writeDraft(home, 'twins', DOC_TWINS);
    const twinsHashes = [...parseDocument(DOC_TWINS).nodeHashes.entries()].filter(([, n]) => n.name === 'step').map(([h]) => h);
    const dup = await pop(home, ['blob', 'add', 'twins', file, '--at', 'step']);
    expect(dup.code).toBe(1);
    const err = json(dup.stdout).error;
    expect(err.code).toBe('E_DUP_NAME');
    expect(err.details).toHaveLength(2);
    expect(err.details.map((d: { hash: string }) => d.hash).sort()).toEqual(twinsHashes.sort());
    expect(err.details.every((d: { parent: string }) => d.parent === 'Twin steps')).toBe(true);
    expect((JSON.parse(fs.readFileSync(twins, 'utf8')) as typeof DOC_TWINS).children[0]).not.toHaveProperty('attachments');

    writeDraft(home, 'tea2', DOC_TREE);
    const practice = await pop(home, ['blob', 'add', 'tea2', file, '--at', 'Brew tea']);
    expect(practice.code).toBe(1);
    expect(json(practice.stdout).error.code).toBe('E_SCHEMA');
    expect(json(practice.stdout).error.message).toMatch(/practice node/);
  });

  it('同名条目已存在 → E_BLOB_DUP_NAME；--name 换名后可挂', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);
    writeDraft(home, 'tea', DOC_TREE);
    const first = await pop(home, ['blob', 'add', 'tea', file, '--at', 'steep']);
    expect(first.code).toBe(0);
    const second = await pop(home, ['blob', 'add', 'tea', file, '--at', 'steep']);
    expect(second.code).toBe(1);
    const err = json(second.stdout).error;
    expect(err.code).toBe('E_BLOB_DUP_NAME');
    expect(err.message).toMatch(/"fig\.png" already exists/);
    // 换名可挂（同名唯一按条目名判，不同字节按哈希去重 pending——这里同名同哈希，pending 不加第二条）
    const renamed = await pop(home, ['blob', 'add', 'tea', file, '--name', 'photo', '--at', 'steep']);
    expect(renamed.code, `stdout=${renamed.stdout} stderr=${renamed.stderr}`).toBe(0);
    const modified = JSON.parse(fs.readFileSync(draftFile(home, 'tea'), 'utf8')) as typeof DOC_TREE;
    const steep = modified.children[1] as { attachments: { name: string }[] };
    expect(steep.attachments.map((a) => a.name)).toEqual(['fig.png', 'photo']);
    expect(readMeta(home, 'tea').pending_blobs).toHaveLength(1);
  });

  it('文件之前不是合法 JSON → E_JSON、不写；--at 目标文档带 {hash} 引用也能挂（离线找点）', async () => {
    const home = tempDataDir();
    const file = path.join(tempDataDir(), 'fig.png');
    fs.writeFileSync(file, BLOB_BYTES);

    fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
    fs.writeFileSync(draftFile(home, 'broken'), '{ not json', 'utf8');
    const bad = await pop(home, ['blob', 'add', 'broken', file, '--at', 'steep']);
    expect(bad.code).toBe(1);
    expect(json(bad.stdout).error.code).toBe('E_JSON');
    expect(fs.readFileSync(draftFile(home, 'broken'), 'utf8')).toBe('{ not json');

    // 带 {hash} 引用：plan() 用占位节点满足存在性检查，挂接照常（引用保持引用）
    const leafHash = parseDocument({ type: 'action', name: 'Leaf step', content: 'Leaf body.', outputs: [{ name: 'leaf done', spec: 'exists' }] }).rootHash;
    const refDoc = { type: 'practice', name: 'With refs', op: 'seq', children: [{ hash: leafHash }, { type: 'action', name: 'steep', content: 'Body.' }] };
    writeDraft(home, 'refs', refDoc);
    const out = await pop(home, ['blob', 'add', 'refs', file, '--at', 'steep']);
    expect(out.code, `stdout=${out.stdout} stderr=${out.stderr}`).toBe(0);
    const modified = JSON.parse(fs.readFileSync(draftFile(home, 'refs'), 'utf8')) as typeof refDoc;
    expect(modified.children[0]).toEqual({ hash: leafHash }); // 引用没被动
    expect((modified.children[1] as { attachments?: unknown[] }).attachments).toHaveLength(1);
  });
});
