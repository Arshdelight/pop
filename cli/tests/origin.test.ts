import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalOrigin, loadWorkspace, parseDocument, type PNode } from '@arshdelight/pop-sdk';
import { chainOf, freePort, init, json, pop, runIn, tempDataDir, useHubUrl, restoreHubUrl, writeDoc, workingFile } from './helpers.js';
import { originClosure } from '../src/origin.js';

/**
 * commit 自动写 origin（POP 3.0.0 §2.1，2026-12-18 定案档 §3）：同名判定宁可少写不错写。
 * 覆盖：同路径同名／同名移动／双胞胎同名不写／改名不写／复合自身变／复合因子孙变不写／
 * 首修订不写／来路累积（旧哈希＋旧节点自己声明的来路闭包）／手写外部来路保留／
 * --no-origin／--amend／幂等 none；originClosure 的环防护与跳数上限；
 * 直推路径（commit <owner>/<name> --file，mock hub）；push 的 E_SCHEMA+origin 专项 hint。
 */

const ME = { username: 'tester' };

/** 建一个带两步实践（Boil water / Pour）的本地文件夹，v1 已提交 */
async function seedTea(home: string, parent = tempDataDir()): Promise<{ repo: string; doc: Record<string, unknown> }> {
  await init(home);
  const doc = {
    name: 'Make tea',
    description: 'From kettle to cup',
    children: [
      { name: 'Boil water', description: 'Heat the water.', content: 'Fill the kettle and switch it on.', outputs: [{ name: 'boiling water', spec: '100C' }] },
      { name: 'Pour', description: 'Fill the cup.', content: 'Pour along the wall.', inputs: [{ name: 'boiling water', from: '@Boil water' }], outputs: [{ name: 'cup of tea' }] },
    ],
  };
  const file = writeDoc(parent, 'seed.json', doc);
  await runIn(parent, home, ['new', 'tea', '--base', file]);
  return { repo: path.join(parent, 'tea'), doc };
}

/** 读工作文件、改完写回的往返 */
function editWorking(repo: string, mutate: (doc: Record<string, unknown>) => void): Record<string, unknown> {
  const file = workingFile(repo);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  mutate(doc);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  return doc;
}

/** 池里某修订的子树节点（读 origin 用） */
function poolNodes(repo: string): Map<string, import('@arshdelight/pop-sdk').PNode> {
  return loadWorkspace(path.join(repo, '.practi')).nodes;
}

/** 修订根的第 i 个子节点哈希 */
function childHashOf(repo: string, root: string, i: number): string {
  const node = poolNodes(repo).get(root)! as { children: { hash: string }[] };
  return node.children[i]!.hash;
}

describe('commit 自动写 origin：同名判定（本地路径）', () => {
  it('改一步生产者 → 生产者写 origin=[旧哈希]；只重挂 from 的消费方豁免（不算改写）', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    const oldBoil = childHashOf(repo, v1, 0);

    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle halfway and switch it on.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'half fill']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    // 只有 Boil water 本体；Pour 的 from 被工具重挂到新 Boil（机械改挂，不算作者的改写）
    expect(r.stderr).toContain('origin written to 1 node(s)');
    const out = json(r.stdout) as { action: string; root_hash: string };
    expect(out.action).toBe('commit');

    // 工作文件已回写成含 origin 的最终树（head 一致，不脏）
    const fileDoc = JSON.parse(fs.readFileSync(workingFile(repo), 'utf8')) as { children: Array<{ origin?: string[] }> };
    expect(fileDoc.children[0]!.origin).toEqual([oldBoil]);
    expect(fileDoc.children[1]!.origin).toBeUndefined(); // 只有接线变了 → 不写
    // 池里的新节点文件也带 origin（内容寻址落盘）
    const nodes = poolNodes(repo);
    expect(nodes.get(out.root_hash)).toBeDefined();
  });

  it('消费方自己的文字也改了 → 照写（生产者与消费方各写各的来路）', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    editWorking(repo, (doc) => {
      const children = doc.children as Record<string, unknown>[];
      children[0]!['content'] = 'Fill the kettle to the halfway mark.';
      children[1]!['content'] = 'Pour down the inner wall into a warmed cup.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'rewrite both']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('origin written to 2 node(s)');
    const v2 = (json(r.stdout) as { root_hash: string }).root_hash;
    const rootNode = poolNodes(repo).get(v2)! as { children: { hash: string }[] };
    expect((poolNodes(repo).get(rootNode.children[0]!.hash)! as { origin?: string[] }).origin).toEqual([childHashOf(repo, v1, 0)]);
    expect((poolNodes(repo).get(rootNode.children[1]!.hash)! as { origin?: string[] }).origin).toEqual([childHashOf(repo, v1, 1)]);
  });

  it('改名不写、移动+改写写：v2=[Beta*、Alpha] 只给 Beta 写', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    const oldBeta = childHashOf(repo, v1, 1);

    editWorking(repo, (doc) => {
      const children = doc.children as Record<string, unknown>[];
      doc.children = [children[1], children[0]]; // [Pour, Boil water]
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Pour down the side.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'move and rewrite']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('origin written to 1 node(s)');
    const out = json(r.stdout) as { root_hash: string };
    const fileDoc = JSON.parse(fs.readFileSync(workingFile(repo), 'utf8')) as { children: Array<{ name: string; origin?: string[] }> };
    expect(fileDoc.children[0]!.name).toBe('Pour');
    expect(fileDoc.children[0]!.origin).toEqual([oldBeta]); // 同名移动＋改写 → 写
    expect(fileDoc.children[1]!.name).toBe('Boil water');
    expect(fileDoc.children[1]!.origin).toBeUndefined(); // 只移动、内容没变 → 不写
  });

  it('双胞胎同名一律不写：其一原地改写也不写（名字在旧树里不唯一）', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const doc = {
      name: 'Twins',
      children: [
        { name: 'Step', content: 'first twin body'.repeat(4), outputs: [{ name: 'a' }] },
        { name: 'Step', content: 'second twin body'.repeat(4), outputs: [{ name: 'b' }] },
      ],
    };
    const file = writeDoc(parent, 'seed.json', doc);
    await runIn(parent, home, ['new', 'twins', '--base', file]);
    const repo = path.join(parent, 'twins');

    // 同路径同名（旧 $.0 也是 "Step"），但旧树里这个名字有两个——不认，宁可少写
    editWorking(repo, (d) => {
      (d.children as Record<string, unknown>[])[0]!['content'] = 'rewritten twin body'.repeat(4);
    });
    const r = await runIn(repo, home, ['commit', '-m', 'twin rewrite in place']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('origin written');
    const out = json(r.stdout) as { root_hash: string };
    const rewritten = poolNodes(repo).get(out.root_hash)! as { children: { hash: string }[] };
    expect((poolNodes(repo).get(rewritten.children[0]!.hash)! as { origin?: string[] }).origin).toBeUndefined();
  });

  it('双胞胎同名一律不写：换位＋其一改写也不写（路径锚在换位时会说谎）', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const doc = {
      name: 'Twins',
      children: [
        { name: 'Alpha', content: 'alpha step body'.repeat(4), outputs: [{ name: 'z' }] },
        { name: 'Step', content: 'first twin body'.repeat(4), outputs: [{ name: 'a' }] },
        { name: 'Step', content: 'second twin body'.repeat(4), outputs: [{ name: 'b' }] },
      ],
    };
    const file = writeDoc(parent, 'seed.json', doc);
    await runIn(parent, home, ['new', 'twins', '--base', file]);
    const repo = path.join(parent, 'twins');

    // [Step(twin B 改写), Alpha]：改写的 Step 落在旧树 Alpha 的路径上，旧树里 "Step" 有两个 → 不写；
    // Alpha 原样移动也不写
    editWorking(repo, (d) => {
      const children = d.children as Record<string, unknown>[];
      d.children = [children[2], children[0]];
      (d.children as Record<string, unknown>[])[0]!['content'] = 'rewritten twin body'.repeat(4);
    });
    const r = await runIn(repo, home, ['commit', '-m', 'twin rewrite moved']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('origin written');
    const out = json(r.stdout) as { root_hash: string };
    const root = poolNodes(repo).get(out.root_hash)! as { children: { hash: string }[] };
    const rewritten = poolNodes(repo).get(root.children[0]!.hash)! as { origin?: string[] };
    expect(rewritten.origin).toBeUndefined();
  });

  it('改名不写：换了名字的节点不给 origin', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[1]!['name'] = 'Serve the cup';
      (doc.children as Record<string, unknown>[])[1]!['content'] = 'Pour and serve at once.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'rename']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('origin written');
    const fileDoc = JSON.parse(fs.readFileSync(workingFile(repo), 'utf8')) as { children: Array<{ origin?: string[] }> };
    expect(fileDoc.children[1]!.origin).toBeUndefined();
    expect(fileDoc.children[0]!.origin).toBeUndefined();
  });

  it('复合节点只有自身字段变了才写：根 content 变 → 写；只因子孙变 → 不写', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;

    // 只改叶子：根（practice）因子孙变不写，叶子写
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[1]!['content'] = 'Pour carefully along the wall.';
    });
    const r1 = await runIn(repo, home, ['commit', '-m', 'leaf edit']);
    expect(r1.code, r1.stderr).toBe(0);
    expect(r1.stderr).toContain('origin written to 1 node(s)');
    const v2 = (json(r1.stdout) as { root_hash: string }).root_hash;
    const v2Root = poolNodes(repo).get(v2)! as { origin?: string[] };
    expect(v2Root.origin).toBeUndefined(); // 根只因子孙变 → 不写

    // 根自身 content 变（叶子不动）→ 根写 origin=[v2 根]
    editWorking(repo, (doc) => {
      doc['content'] = 'Start with cold water for a better taste.';
    });
    const r2 = await runIn(repo, home, ['commit', '-m', 'root guidance']);
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.stderr).toContain('origin written to 1 node(s)');
    const v3 = (json(r2.stdout) as { root_hash: string }).root_hash;
    const v3Root = poolNodes(repo).get(v3)! as { origin?: string[] };
    expect(v3Root.origin).toEqual([v2]);
    void v1;
  });

  it('op 变也算复合节点自身字段变（loop 配置同理，这里验 op）', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    editWorking(repo, (doc) => {
      doc['op'] = 'choice';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'branches now']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('origin written to 1 node(s)');
    const out = json(r.stdout) as { root_hash: string };
    expect((poolNodes(repo).get(out.root_hash)! as { origin?: string[] }).origin).toEqual([v1]);
  });

  it('首修订不写（new 不带 --base 诞生空仓后首次 commit）', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    await runIn(parent, home, ['new', 'fresh']);
    const repo = path.join(parent, 'fresh');
    const file = writeDoc(repo, 'fresh.json', { name: 'Fresh', content: 'first body of the practice'.repeat(3) });
    void file;
    const r = await runIn(repo, home, ['commit', '-m', 'first']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('origin written');
    const out = json(r.stdout) as { root_hash: string };
    expect((poolNodes(repo).get(out.root_hash)! as { origin?: string[] }).origin).toBeUndefined();
  });

  it('来路累积：改写时写 [旧哈希＋旧节点自己的来路]（旧节点无来路 → 即 [旧哈希]）；新节点手写的外部来路原样保留', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    const external = `sha256:${'ab'.repeat(32)}`;

    // v2：叶子带着手写 origin [external] 改写——diff 能对上旧叶子 → 重写为直接父
    editWorking(repo, (doc) => {
      const child = (doc.children as Record<string, unknown>[])[0]!;
      child['origin'] = [external];
      child['content'] = 'Fill the kettle from the filter.';
    });
    const r1 = await runIn(repo, home, ['commit', '-m', 'rewrite with claimed origin']);
    expect(r1.code, r1.stderr).toBe(0);
    const v2 = (json(r1.stdout) as { root_hash: string }).root_hash;
    const oldLeaf = childHashOf(repo, v1, 0);
    expect((poolNodes(repo).get(childHashOf(repo, v2, 0))! as { origin?: string[] }).origin).toEqual([oldLeaf]);

    // v3：新节点（旧树里没有的名字）带手写 origin → 原样保留
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[]).push({
        name: 'Brand new step',
        content: 'A step that was never in the old tree.'.repeat(2),
        origin: [external],
        outputs: [{ name: 'new thing' }],
      });
    });
    const r2 = await runIn(repo, home, ['commit', '-m', 'add external']);
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.stderr).not.toContain('origin written'); // 新节点对不上任何旧节点 → 不改写
    const v3 = (json(r2.stdout) as { root_hash: string }).root_hash;
    const v3Root = poolNodes(repo).get(v3)! as { children: { hash: string }[] };
    const added = poolNodes(repo).get(v3Root.children[2]!.hash)! as { origin?: string[] };
    expect(added.origin).toEqual([external]); // 对不上旧节点 → 原样保留
  });

  it('来路累积：M→N1→N2→N3 连改三次，origin 依次 [M]、[N1,M]、[N2,N1,M]（排序后）', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;
    const lineage = [childHashOf(repo, v1, 0)]; // M、N1、N2——中间各版；hub 上没有它们也能追到 M
    const contents = [
      'Fill the kettle to the halfway line.',
      'Fill the kettle to the two-cup line.',
      'Fill the kettle to the four-cup line.',
    ];
    for (let i = 0; i < contents.length; i++) {
      editWorking(repo, (doc) => {
        (doc.children as Record<string, unknown>[])[0]!['content'] = contents[i]!;
      });
      const r = await runIn(repo, home, ['commit', '-m', `rewrite ${i + 1}`]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain('origin written to 1 node(s)');
      const root = (json(r.stdout) as { root_hash: string }).root_hash;
      const leaf = childHashOf(repo, root, 0);
      // 第 i 版的直接父＋父声明来路闭包 = 到上一版为止的整条链
      expect((poolNodes(repo).get(leaf)! as { origin?: string[] }).origin).toEqual(canonicalOrigin(lineage));
      lineage.push(leaf);
    }
  });

  it('来路累积：旧节点的来路指向本地没有的节点 → 只收那个哈希、不展开（外部来路）', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const external = `sha256:${'cd'.repeat(32)}`;
    const doc = {
      name: 'Make tea',
      description: 'From kettle to cup',
      children: [
        { name: 'Boil water', content: 'Fill the kettle and switch it on.', origin: [external], outputs: [{ name: 'boiling water', spec: '100C' }] },
        { name: 'Pour', description: 'Fill the cup.', content: 'Pour along the wall.', inputs: [{ name: 'boiling water', from: '@Boil water' }], outputs: [{ name: 'cup of tea' }] },
      ],
    };
    const file = writeDoc(parent, 'seed.json', doc);
    await runIn(parent, home, ['new', 'tea-ext', '--base', file]);
    const repo = path.join(parent, 'tea-ext');
    const v1 = chainOf(repo).commits[0]!.root;
    const oldLeaf = childHashOf(repo, v1, 0); // 它声明 origin=[external]，external 在本地池里没有节点

    editWorking(repo, (d) => {
      (d.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle from the filter.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'rewrite again']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('origin written to 1 node(s)');
    const root = (json(r.stdout) as { root_hash: string }).root_hash;
    expect((poolNodes(repo).get(childHashOf(repo, root, 0))! as { origin?: string[] }).origin).toEqual(
      canonicalOrigin([oldLeaf, external]),
    );
  });

  it('--no-origin：diff 对得上也不写', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle and press the switch.';
    });
    const r = await runIn(repo, home, ['commit', '-m', 'no lineage', '--no-origin']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('origin written');
    const out = json(r.stdout) as { root_hash: string };
    expect((poolNodes(repo).get(out.root_hash)! as { origin?: string[] }).origin).toBeUndefined();
  });

  it('--amend 对被替换 head 的父修订 diff；纯说明性 amend 不动内容', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    const v1 = chainOf(repo).commits[0]!.root;

    // v2：叶子改写（自动 origin=[v1 叶]）
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle to the line.';
    });
    const r1 = await runIn(repo, home, ['commit', '-m', 'v2']);
    expect(r1.code, r1.stderr).toBe(0);
    const v2 = (json(r1.stdout) as { root_hash: string }).root_hash;

    // 纯说明性 amend（工作文件就是 head）：不写 origin、不改根
    const r2 = await runIn(repo, home, ['commit', '--amend', '-m', 'better message']);
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.stderr).not.toContain('origin written');
    expect((json(r2.stdout) as { root_hash: string }).root_hash).toBe(v2);

    // amend 成与 v1 相比又不同的内容：diff 基准是 v1（被替换 head 的父）→ 叶子+接线消费方各写
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle to the midpoint line.';
    });
    const r3 = await runIn(repo, home, ['commit', '--amend', '-m', 'amended content']);
    expect(r3.code, r3.stderr).toBe(0);
    expect(r3.stderr).toContain('origin written to 1 node(s)');
    const v2b = (json(r3.stdout) as { root_hash: string }).root_hash;
    expect(v2b).not.toBe(v2);
    expect((poolNodes(repo).get(childHashOf(repo, v2b, 0))! as { origin?: string[] }).origin).toEqual([
      childHashOf(repo, v1, 0),
    ]);
  });

  it('commit 过一次后再 commit（工作文件已带 origin）：应用后与头相同 → action none（幂等）', async () => {
    const home = tempDataDir();
    const { repo } = await seedTea(home);
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle and flick the switch.';
    });
    const r1 = await runIn(repo, home, ['commit', '-m', 'v2']);
    expect(r1.code, r1.stderr).toBe(0);
    const v2 = (json(r1.stdout) as { root_hash: string }).root_hash;

    const r2 = await runIn(repo, home, ['commit', '-m', 'again']);
    expect(r2.code, r2.stderr).toBe(0);
    const out = json(r2.stdout) as { action: string; root_hash: string };
    expect(out.action).toBe('none');
    expect(out.root_hash).toBe(v2);
  });
});

describe('originClosure：来路闭包展开（autoOrigin 与 outdated 共用）', () => {
  const mk = (name: string, origin?: string[]): PNode => ({
    type: 'action',
    name,
    content: `${name} step body`,
    ...(origin !== undefined ? { origin } : {}),
  });

  it('环形来路不死循环：A↔B 互指，结果有界且收齐 A、B 与外部来路', () => {
    const A = `sha256:${'11'.repeat(32)}`;
    const B = `sha256:${'22'.repeat(32)}`;
    const ext = `sha256:${'33'.repeat(32)}`;
    const nodes = new Map<string, PNode>([
      [A, mk('A', [B])],
      [B, mk('B', [A, ext])], // A 的 origin 含 B、B 的 origin 含 A
    ]);
    expect(originClosure([A], (h) => nodes.get(h))).toEqual(canonicalOrigin([A, B, ext]));
  });

  it('上限 32 跳：第 32 跳的哈希照收、更深的不再展开', () => {
    const h = (i: number): string => `sha256:${i.toString(16).padStart(64, '0')}`;
    const nodes = new Map<string, PNode>();
    for (let i = 0; i < 40; i++) nodes.set(h(i), mk(`n${i}`, [h(i + 1)])); // h0 → h1 → … → h39
    expect(originClosure([h(0)], (x) => nodes.get(x))).toEqual(
      canonicalOrigin(Array.from({ length: 33 }, (_, i) => h(i))), // h0..h32
    );
  });
});

/* ── 直推路径（commit <owner>/<name> --file）与 push hint：mock hub ── */

let server: http.Server;
let baseUrl: string;
let lineageCalls: { path: string; body: Record<string, unknown> }[] = [];
let postedDocuments: Record<string, unknown>[] = [];
let rejectNextPost: { status: number; body: Record<string, unknown> } | null = null;

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function hubHome(): Promise<string> {
  const dir = tempDataDir();
  await init(dir);
  useHubUrl(baseUrl);
  fs.writeFileSync(
    path.join(dir, 'practi.auth.json'),
    JSON.stringify({
      schema: 1,
      client_id: 'mock-client',
      resource: `${baseUrl}/cli`,
      scope: 'practice:read practice:write practice:delete',
      client_name: 'practi cli',
      access_token: 'mock-access',
      refresh_token: 'mock-refresh',
      expires_at: Date.now() + 3_600_000,
    }),
  );
  return dir;
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer mock-')) {
        respond(res, 401, { error: 'unauthorized' });
        return;
      }
      const p = (req.url ?? '').split('?')[0]!;
      if (req.method === 'POST' && p === '/api/v1/pop/lineage/check') {
        lineageCalls.push({ path: p, body: JSON.parse(await readBody(req)) as Record<string, unknown> });
        respond(res, 200, { results: [] });
        return;
      }
      if (req.method === 'POST' && p === '/api/v1/instances') {
        respond(res, 201, { owner: ME.username, name: 'my-practice', owner_kind: 'profile' });
        return;
      }
      if (req.method === 'GET' && p === '/api/v1/instances/liz/direct-proj') {
        const head = directHead;
        respond(res, 200, {
          name: 'direct-proj',
          ref: 'liz/direct-proj',
          visibility: 'PRIVATE',
          owner: { account: 'liz' },
          branch: 'main',
          branch_head_hash: head,
          branches: [{ name: 'main', head_hash: head, is_default: true }],
          revisions: head === null ? [] : [{ seq: 1, root_hash: head, parent_hash: null, message: 'v1', created_at: '2026-12-18T00:00:00.000Z', status: 'PRIVATE' }],
          fork: null,
          issues_enabled: true,
        });
        return;
      }
      if (req.method === 'GET' && p.startsWith('/api/v1/instances/liz/direct-proj/revisions/') && directHead !== null) {
        if (directBaseBroken) {
          respond(res, 404, { error: 'not found', code: 'E_NOT_FOUND' });
          return;
        }
        respond(res, 200, { root_hash: directHead, document: directDoc, status: 'PRIVATE' });
        return;
      }
      if (req.method === 'POST' && p === '/api/v1/instances/liz/direct-proj/branches/main/revisions') {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        if (rejectNextPost !== null) {
          const fail = rejectNextPost;
          rejectNextPost = null;
          respond(res, fail.status, fail.body);
          return;
        }
        if (body.document !== undefined) postedDocuments.push(body.document as Record<string, unknown>);
        respond(res, 201, { seq: 2 });
        return;
      }
      if (req.method === 'GET' && p === '/api/v1/instances/tester/tea') {
        // push 用：hub 头=pushHubHead（测试里设），空=全链
        respond(res, 200, {
          name: 'tea',
          ref: `${ME.username}/tea`,
          visibility: 'PRIVATE',
          owner: { account: ME.username },
          branch: 'main',
          branch_head_hash: pushHubHead,
          branches: [{ name: 'main', head_hash: pushHubHead, is_default: true }],
          revisions: pushHubHead === null ? [] : [{ seq: 1, root_hash: pushHubHead, parent_hash: null, message: 'v1', created_at: '2026-12-18T00:00:00.000Z', status: 'PRIVATE' }],
          fork: null,
          issues_enabled: true,
        });
        return;
      }
      if (req.method === 'POST' && p === '/api/v1/instances/tester/tea/branches/main/revisions') {
        const body = (await readBody(req));
        void body;
        if (rejectNextPost !== null) {
          const fail = rejectNextPost;
          rejectNextPost = null;
          respond(res, fail.status, fail.body);
          return;
        }
        respond(res, 201, { seq: 2 });
        return;
      }
      respond(res, 404, { error: 'not found' });
    })().catch(() => respond(res, 500, { error: 'mock failure' }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterAll(() => {
  restoreHubUrl();
  server.close();
});

let directHead: string | null = null;
let directDoc: unknown = null;
let directBaseBroken = false;
let pushHubHead: string | null = null;

describe('commit 自动写 origin：直推路径（mock hub）', () => {
  it('commit <owner>/<name> --file：diff 基准=支头文档，发出的 document 带 origin，stderr 一行', async () => {
    const home = await hubHome();
    const base = {
      name: 'Direct proj',
      description: 'edited straight on the hub',
      children: [{ name: 'Install', content: 'Run the installer and wait for it to finish.'.repeat(2), outputs: [{ name: 'installed' }] }],
    };
    directHead = parseDocument(base).rootHash;
    directDoc = base;
    postedDocuments = [];

    const dir = tempDataDir();
    const next = {
      name: 'Direct proj',
      description: 'edited straight on the hub',
      children: [{ name: 'Install', content: 'Run the installer with the silent flag.'.repeat(2), outputs: [{ name: 'installed' }] }],
    };
    const file = writeDoc(dir, 'next.json', next);

    const r = await pop(home, ['commit', 'liz/direct-proj', '--file', file, '-m', 'silent flag']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('origin written to 1 node(s)');
    expect(postedDocuments).toHaveLength(1);
    const sent = postedDocuments[0]! as { children: Array<{ origin?: string[] }> };
    const oldLeaf = parseDocument(base.children[0]).rootHash;
    expect(sent.children[0]!.origin).toEqual([oldLeaf]);
    directHead = null;
    directDoc = null;
  });

  it('基准文档取不到 → stderr 一行 origin skipped，提交照常、不带 origin', async () => {
    const home = await hubHome();
    const base = {
      name: 'Direct proj',
      description: 'edited straight on the hub',
      children: [{ name: 'Install', content: 'Run the installer and wait for it to finish.'.repeat(2), outputs: [{ name: 'installed' }] }],
    };
    directHead = parseDocument(base).rootHash;
    directDoc = base;
    directBaseBroken = true; // 基准读取 404（旧版 hub / 权限收窄的情形）
    postedDocuments = [];

    const dir = tempDataDir();
    const next = {
      name: 'Direct proj',
      description: 'edited straight on the hub',
      children: [{ name: 'Install', content: 'Run the installer with the silent flag.'.repeat(2), outputs: [{ name: 'installed' }] }],
    };
    const file = writeDoc(dir, 'next.json', next);

    const r = await pop(home, ['commit', 'liz/direct-proj', '--file', file, '-m', 'no lineage this time']);
    expect(r.code, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(0);
    expect(r.stderr).toContain('origin skipped: base document unavailable');
    expect(r.stderr).not.toContain('origin written');
    expect(postedDocuments).toHaveLength(1);
    const sent = postedDocuments[0]! as { children: Array<{ origin?: string[] }> };
    expect(sent.children[0]!.origin).toBeUndefined();
    directBaseBroken = false;
    directHead = null;
    directDoc = null;
  });

  it('push：本地 head 带 origin、hub 回 E_SCHEMA（消息带 origin）→ hint 给两条路（含最低版本）', async () => {
    const home = await hubHome();
    await init(home);
    const parent = tempDataDir();
    const { repo } = await seedTea(home, parent);
    // 首推：链 owner 回填（mock 的创建应答给 owner）
    const p1 = await runIn(repo, home, ['push']);
    expect(p1.code, `stdout=${p1.stdout} stderr=${p1.stderr}`).toBe(0);
    const v1 = chainOf(repo).commits[0]!.root;
    pushHubHead = v1; // hub 已有 v1 → 这次 FF 只推 v2

    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle from the cold tap.';
    });
    const c = await runIn(repo, home, ['commit', '-m', 'v2 with origin']);
    expect(c.code, c.stderr).toBe(0);
    expect(c.stderr).toContain('origin written to 1 node(s)');

    rejectNextPost = { status: 400, body: { code: 'E_SCHEMA', message: 'node: unknown field "origin" (allowed: type, name, …)' } };
    const r = await runIn(repo, home, ['push']);
    expect(r.code).toBe(1);
    const err = json(r.stdout).error as { code: string; hint?: string };
    expect(err.code).toBe('E_SCHEMA');
    expect(err.hint).toContain('--no-origin');
    expect(err.hint).toContain('practi history');
    expect(err.hint).toContain('0.7.0');
    pushHubHead = null;
  });

  it('push：本地文档不带 origin 的 E_SCHEMA 不给 origin 专项 hint', async () => {
    const home = await hubHome();
    const parent = tempDataDir();
    const { repo } = await seedTea(home, parent);
    const p1 = await runIn(repo, home, ['push']);
    expect(p1.code).toBe(0);
    const v1 = chainOf(repo).commits[0]!.root;
    pushHubHead = v1;
    editWorking(repo, (doc) => {
      (doc.children as Record<string, unknown>[])[0]!['content'] = 'Fill the kettle via the jug.';
    });
    const c = await runIn(repo, home, ['commit', '-m', 'v2 no lineage', '--no-origin']);
    expect(c.code).toBe(0);
    rejectNextPost = { status: 400, body: { code: 'E_SCHEMA', message: 'node: unknown field "origin" (allowed: …)' } };
    const r = await runIn(repo, home, ['push']);
    expect(r.code).toBe(1);
    expect((json(r.stdout).error as { hint?: string }).hint).toBeUndefined();
    pushHubHead = null;
  });
});
