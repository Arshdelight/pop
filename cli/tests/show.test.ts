import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkspace } from '@arshdelight/pop-sdk';
import { chainOf, freePort, init, json, runIn, spawnWeb, tempDataDir, untilHealthy, writeDoc } from './helpers.js';

const TREE = {
  name: 'Make tea',
  description: 'From kettle to cup',
  children: [
    { name: 'Boil water', content: 'Heat the drinking water to boiling.' },
    { name: 'Pour', content: 'Pour along the wall to 70% full.' },
  ],
};

/** 带首版修订的实例文件夹（TREE 为主体） */
async function setup(name = 'make-tea'): Promise<{ home: string; repo: string; root: string }> {
  const home = tempDataDir();
  await init(home);
  const parent = tempDataDir();
  const file = writeDoc(parent, 'seed.json', TREE);
  await runIn(parent, home, ['new', name, '--base', file]);
  const repo = path.join(parent, name);
  return { home, repo, root: chainOf(repo).commits[0]!.root };
}

describe('pop show: hash addressing (full hash and unique prefix)', () => {
  it('by full hash: one StandardView JSON value (default = the old --json shape)', async () => {
    const { home, repo, root } = await setup();
    const r = await runIn(repo, home, ['show', root]);
    expect(r.code).toBe(0);
    const view = json(r.stdout);
    expect(view.hash).toBe(root);
    expect(view.type).toBe('practice');
    expect(view.name).toBe('Make tea');
    expect(view.steps.map((s: { name: string }) => s.name)).toEqual(['Boil water', 'Pour']);
    // the view is the full reproduction view: each step carries its content (one read, no per-step re-query)
    expect(view.steps[0].content).toBe('Heat the drinking water to boiling.');

    // --json is kept for compatibility and produces the identical output
    const withFlag = await runIn(repo, home, ['show', root, '--json']);
    expect(withFlag.code).toBe(0);
    expect(withFlag.stdout).toBe(r.stdout);
  });

  it('by unique short prefix: resolves to the same node (there are no local names)', async () => {
    const { home, repo, root } = await setup();
    const prefix = root.slice('sha256:'.length, 'sha256:'.length + 10);

    const byFull = await runIn(repo, home, ['show', root]);
    const byPrefix = await runIn(repo, home, ['show', prefix]);
    expect(byPrefix.code).toBe(0);
    // prefix resolution addresses the identical node → identical output
    expect(byPrefix.stdout).toBe(byFull.stdout);
  });

  it('--doc prints the document form (the authoring JSON round-trip channel)', async () => {
    const { home, repo, root } = await setup();
    const r = await runIn(repo, home, ['show', root, '--doc']);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.name).toBe('Make tea');
    expect(doc.children).toHaveLength(2);
    expect(doc.children[1]).toMatchObject({ name: 'Pour' });
  });

  it('an unknown hash → typed E_NOT_FOUND on the unified error exit', async () => {
    const { home, repo } = await setup();
    const r = await runIn(repo, home, ['show', `sha256:${'0'.repeat(64)}`]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).error.code).toBe('E_NOT_FOUND');
  });

  it('a node whose child file is gone → exit 1, E_MISSING, details list the absent hashes and who references them', async () => {
    const { home, repo, root } = await setup();
    const rootNode = loadWorkspace(path.join(repo, '.practi')).nodes.get(root)! as { name: string; children: { hash: string }[] };
    const child = rootNode.children[0]!.hash;
    fs.rmSync(path.join(repo, '.practi', 'nodes', `${child.slice('sha256:'.length)}.md`));

    const r = await runIn(repo, home, ['show', root]);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_MISSING');
    expect(body.error.message).toMatch(/referenced node\(s\) absent/);
    expect(body.error.details).toEqual([
      { code: 'E_MISSING', message: expect.stringMatching(/absent/), hash: child, parent_hash: root, parent_name: rootNode.name },
    ]);
  });
});

// 哈希纪律（第 4 点）：本地「没找到」先区分「找到但哈希不正确」（加载层 E_NODE_CORRUPT）
// 与「从未存在」。
describe('show: found-but-hash-mismatch is an error, never silent', () => {
  it('a hand-edited node file reports corruption, not plain not-found', async () => {
    const { home, repo, root } = await setup();
    const file = path.join(repo, '.practi', 'nodes', `${root.slice('sha256:'.length)}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('kettle to cup', 'tampered cup'));

    const r = await runIn(repo, home, ['show', root]);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_NODE_CORRUPT');
    expect(body.error.message).toContain('the node file exists locally');
    expect(body.error.message).toContain('hashes to sha256:'); // 名实不符的实算值
    expect(body.error.hint).toContain('a stored node is immutable');
  });

  it('a prefix that matches nothing is a local-only E_NOT_FOUND (no network)', async () => {
    const { home, repo } = await setup();
    const r = await runIn(repo, home, ['show', 'abcdef12']);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_NOT_FOUND');
    expect(body.error.message).toContain('prefixes resolve only locally');
  });

  it('a full hash missing locally is E_NOT_FOUND (offline by construction)', async () => {
    const { home, repo } = await setup();
    const ghost = `sha256:${'c'.repeat(64)}`;
    const r = await runIn(repo, home, ['show', ghost]);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_NOT_FOUND');
    expect(body.error.message).toContain('not in the local workspace');
  });

  it('local happy path unchanged: found node renders as the StandardView', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const file = writeDoc(parent, 'seed.json', { name: 'Plain', content: 'fine' });
    await runIn(parent, home, ['new', 'plain-p', '--base', file]);
    const repo = path.join(parent, 'plain-p');
    const root = chainOf(repo).commits[0]!.root;
    const r = await runIn(repo, home, ['show', root]);
    expect(r.code).toBe(0);
    expect(json(r.stdout).name).toBe('Plain');
  });
});

// spec 2.2.0：notice 与派生的对外清单。照着做的人 / agent 读的是 `show`——提醒、要备什么、
// 得到什么必须都在这份输出里，作者才能不必在正文里复述
describe('show: notice and the derived external-input / final-output lists (spec 2.2.0)', () => {
  const FLOWS = {
    name: 'Make tea',
    description: 'From kettle to cup',
    notice: 'Keep the kettle half-full at most.',
    children: [
      {
        name: 'Boil water',
        description: 'Heat the water to a rolling boil.',
        notice: 'Do not overfill the kettle.',
        content: 'Fill the kettle with drinking water and switch it on.',
        inputs: [{ name: 'kettle' }],
        outputs: [{ name: 'boiling water', spec: '100°C' }],
      },
      {
        name: 'Pour',
        description: 'Fill the cup.',
        content: 'Pour along the wall.',
        inputs: [{ name: 'boiling water', from: '@Boil water' }, { name: 'tea leaves', spec: '2 g' }],
        outputs: [{ name: 'cup of tea', spec: '85°C' }],
      },
    ],
  };

  async function setupFlows(): Promise<{ home: string; repo: string; root: string }> {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const file = writeDoc(parent, 'seed.json', FLOWS);
    await runIn(parent, home, ['new', 'tea-flows', '--base', file]);
    const repo = path.join(parent, 'tea-flows');
    return { home, repo, root: chainOf(repo).commits[0]!.root };
  }

  it('the view carries both notices, and only the flows that cross the practice boundary', async () => {
    const { home, repo, root } = await setupFlows();
    const r = await runIn(repo, home, ['show', root]);
    expect(r.code).toBe(0);
    const view = json(r.stdout) as {
      notice?: string;
      content?: string;
      steps: { name: string; notice?: string; content?: string }[];
      externalInputs: { name: string; spec?: string }[];
      finalOutputs: { name: string; spec?: string }[];
      inputs: { name: string }[];
      outputs: { name: string }[];
    };
    expect(view.notice).toBe('Keep the kettle half-full at most.');
    expect(view.steps.map((s) => `${s.name}:${s.notice ?? ''}`)).toEqual(['Boil water:Do not overfill the kettle.', 'Pour:']);
    expect(view.externalInputs.map((d) => `${d.name}${d.spec ? ` — ${d.spec}` : ''}`)).toEqual(['kettle', 'tea leaves — 2 g']);
    expect(view.externalInputs.map((d) => d.name)).not.toContain('boiling water'); // 上游供给的中间需求不算「要备的」
    expect(view.finalOutputs.map((d) => `${d.name}${d.spec ? ` — ${d.spec}` : ''}`)).toEqual(['cup of tea — 85°C']);
    expect(view.finalOutputs.map((d) => d.name)).not.toContain('boiling water'); // 被下游消费的中间产物不算「得到的」
    // 声明全表照旧，派生清单是另一对
    expect(view.inputs.map((d) => d.name)).toEqual(['kettle', 'boiling water', 'tea leaves']);
    expect(view.outputs.map((d) => d.name)).toEqual(['boiling water', 'cup of tea']);
  });

  it('--json: same single output (the flag is compatibility only)', async () => {
    const { home, repo, root } = await setupFlows();
    const plain = await runIn(repo, home, ['show', root]);
    const flagged = await runIn(repo, home, ['show', root, '--json']);
    expect(flagged.code).toBe(0);
    expect(flagged.stdout).toBe(plain.stdout);
  });

  it('a sub-practice read on its own lists a need supplied from OUTSIDE it (show + practi web agree)', async () => {
    // 用户 2026-11-24 发现的缺陷：基线测试在「按周训练」外面，它供给的「基线结果」曾被当成内部中间产物，
    // 从这一节的「要备的」里漏掉——整篇读时两边都不列才是对的
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const file = writeDoc(parent, 'nested.json', {
      name: 'First 5k',
      children: [
        { name: 'Baseline test', content: 'Walk fast for 30 minutes and note how it feels.', outputs: [{ name: 'baseline result' }] },
        {
          name: 'Train by week',
          children: [
            {
              name: 'Run three times',
              content: 'Run three times this week at an easy pace.',
              inputs: [{ name: 'shoes' }, { name: 'baseline result', from: '@Baseline test' }],
              outputs: [{ name: 'week of running' }],
            },
          ],
        },
      ],
    });
    await runIn(parent, home, ['new', 'nested', '--base', file]);
    const repo = path.join(parent, 'nested');
    const root = chainOf(repo).commits[0]!.root;
    const rootNode = loadWorkspace(path.join(repo, '.practi')).nodes.get(root)! as { children: { hash: string }[] };
    const week = rootNode.children[1]!.hash;

    const externalOf = (stdout: string): string[] => {
      const view = JSON.parse(stdout) as { externalInputs: { name: string }[] };
      return view.externalInputs.map((d) => d.name);
    };
    const sub = await runIn(repo, home, ['show', week]);
    expect(sub.code, sub.stderr).toBe(0);
    expect(externalOf(sub.stdout)).toEqual(['shoes', 'baseline result']);
    const whole = await runIn(repo, home, ['show', root]);
    expect(whole.code, whole.stderr).toBe(0);
    expect(externalOf(whole.stdout)).toEqual(['shoes']);

    const port = await freePort();
    const child = spawnWeb(repo, home, port);
    try {
      const base = await untilHealthy(port, child);
      const view = (await (await fetch(`${base}/pop/${encodeURIComponent(week)}.json`)).json()) as {
        externalInputs: { name: string; refHash: string }[];
      };
      expect(view.externalInputs.map((d) => d.name)).toEqual(['shoes', 'baseline result']);
    } finally {
      child.kill();
    }
  });

  it('--doc: notice round-trips verbatim through the authoring channel', async () => {
    const { home, repo, root } = await setupFlows();
    const r = await runIn(repo, home, ['show', root, '--doc']);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as { notice?: string; children: { notice?: string }[] };
    expect(doc.notice).toBe('Keep the kettle half-full at most.');
    expect(doc.children[0].notice).toBe('Do not overfill the kettle.');
    expect('notice' in doc.children[1]).toBe(false);
  });

  it('practi web serves the same derived lists on /pop/<hash>.json (the wizard renders them on practice pages)', async () => {
    const { home, repo, root } = await setupFlows();
    const port = await freePort();
    const child = spawnWeb(repo, home, port);
    try {
      const base = await untilHealthy(port, child);
      const view = (await (await fetch(`${base}/pop/${encodeURIComponent(root)}.json`)).json()) as {
        notice?: string;
        steps: { refHash: string; name: string }[];
        externalInputs: { name: string }[];
        finalOutputs: { name: string }[];
      };
      expect(view.notice).toBe('Keep the kettle half-full at most.');
      expect(view.externalInputs.map((d) => d.name)).toEqual(['kettle', 'tea leaves']);
      expect(view.finalOutputs.map((d) => d.name)).toEqual(['cup of tea']);

      // 哈希登记簿记的是节点的真实哈希：/doc 导出态把 subtree 内的 from 改写成 "@名字"，对着
      // 导出态重算的哈希不是节点身份——带 from 的步骤（这里是 Pour）曾经因此全部登记不上
      const docView = (await (await fetch(`${base}/doc/${encodeURIComponent(root)}.json`)).json()) as {
        nodeIndex: Record<string, number[]>;
        children: { inputs?: { from?: string }[] }[];
      };
      expect(docView.children[1].inputs?.[0].from).toBe('@Boil water'); // 导出态确实是标签写法
      for (const s of view.steps) expect(docView.nodeIndex[s.refHash], s.name).toBeDefined();
      expect(docView.nodeIndex[view.steps[0].refHash]).toEqual([0]);
      expect(docView.nodeIndex[view.steps[1].refHash]).toEqual([1]);
    } finally {
      child.kill();
    }
  });
});

// POP 3.0.0 §7 选择相对推导：--choose 可重复，两张表沿所选分支聚合；没选完两表缺省、
// choicesNeeded 列出待选、stderr 一行提醒
describe('show --choose: selection-relative derivation (POP 3.0.0)', () => {
  const CHOICE_DOC = {
    name: 'Make a hot drink',
    description: 'tea or espresso, reader decides',
    op: 'choice',
    children: [
      { name: 'Brew tea', content: 'Steep loose leaves for four minutes.', inputs: [{ name: 'tea leaves' }], outputs: [{ name: 'cup of tea' }] },
      { name: 'Pull espresso', content: 'Pull a double shot from the machine.', inputs: [{ name: 'espresso beans' }], outputs: [{ name: 'espresso' }] },
    ],
  };

  async function setupChoice(): Promise<{ home: string; repo: string; root: string; b1: string; b2: string }> {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    const file = writeDoc(parent, 'choice.json', CHOICE_DOC);
    await runIn(parent, home, ['new', 'hot-drink', '--base', file]);
    const repo = path.join(parent, 'hot-drink');
    const root = chainOf(repo).commits[0]!.root;
    const nodes = loadWorkspace(path.join(repo, '.practi')).nodes;
    const rootNode = nodes.get(root)! as { children: { hash: string }[] };
    return { home, repo, root, b1: rootNode.children[0]!.hash, b2: rootNode.children[1]!.hash };
  }

  it('没给 --choose：externalInputs/finalOutputs 缺省、choicesNeeded 列出待选、stderr 一行', async () => {
    const { home, repo, root, b1, b2 } = await setupChoice();
    const r = await runIn(repo, home, ['show', root]);
    expect(r.code, r.stderr).toBe(0);
    const view = json(r.stdout) as {
      externalInputs?: unknown;
      finalOutputs?: unknown;
      choicesNeeded: Array<{ nodeHash: string; name: string; branches: Array<{ branchHash: string; name?: string }> }>;
    };
    expect('externalInputs' in view).toBe(false);
    expect('finalOutputs' in view).toBe(false);
    expect(view.choicesNeeded).toHaveLength(1);
    expect(view.choicesNeeded[0]!.nodeHash).toBe(root);
    expect(view.choicesNeeded[0]!.branches.map((b) => `${b.branchHash}:${b.name}`).sort()).toEqual([`${b1}:Brew tea`, `${b2}:Pull espresso`].sort());
    expect(r.stderr).toContain('1 choice(s) still undecided');
  });

  it('--choose（≥4 位前缀）：只沿所选分支出两张表；换分支重跑', async () => {
    const { home, repo, root, b1, b2 } = await setupChoice();
    const tea = await runIn(repo, home, ['show', root, '--choose', `${root.slice(7, 15)}:${b1.slice(7, 15)}`]);
    expect(tea.code, tea.stderr).toBe(0);
    const teaView = json(tea.stdout) as { externalInputs: { name: string }[]; finalOutputs: { name: string }[]; choicesNeeded?: unknown };
    expect(teaView.choicesNeeded).toBeUndefined();
    expect(teaView.externalInputs.map((d) => d.name)).toEqual(['tea leaves']);
    expect(teaView.finalOutputs.map((d) => d.name)).toEqual(['cup of tea']);
    expect(tea.stderr).not.toContain('still undecided');

    const esp = await runIn(repo, home, ['show', root, '--choose', `${root.slice(7, 15)}:${b2.slice(7, 15)}`]);
    expect(esp.code).toBe(0);
    const espView = json(esp.stdout) as { externalInputs: { name: string }[]; finalOutputs: { name: string }[] };
    expect(espView.externalInputs.map((d) => d.name)).toEqual(['espresso beans']);
    expect(espView.finalOutputs.map((d) => d.name)).toEqual(['espresso']);
  });

  it('没有选择节点的文档带 --choose → E_NO_SUCH_BRANCH；文法不对 → E_USAGE', async () => {
    const { home, repo, root } = await setup();
    const bad = await runIn(repo, home, ['show', root, '--choose', `${root.slice(7, 15)}:${root.slice(7, 15)}`]);
    expect(bad.code).toBe(1);
    expect((json(bad.stdout).error as { code: string }).code).toBe('E_NO_SUCH_BRANCH');

    const syntax = await runIn(repo, home, ['show', root, '--choose', 'missing-colon']);
    expect(syntax.code).toBe(64);
    expect((json(syntax.stdout).error as { code: string }).code).toBe('E_USAGE');
  });
});
