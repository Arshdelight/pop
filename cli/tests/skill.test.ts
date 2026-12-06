import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chainOf, init, json, pop, runIn, tempDataDir, writeDoc } from './helpers.js';

/**
 * practi skill 五个子命令（此前没有任何测试）：
 * - install/update/uninstall：把包内 skills/use-practi 同步到 --dir 指定的技能目录
 *   （不碰真实的 ~/.agents/skills）。stdout 是 { action, skill, dir, status, written,
 *   unchanged, pruned, migrated_from? } / { action: 'uninstall', skill, dir }。
 * - import/export：POP ⇄ 技能目录。export 产出 SKILL.md + pop.doc.json sidecar；
 *   import 精确回放（无 sidecar 的目录按 E_NO_SIDECAR 拒绝——包内 use-practi 本身
 *   就是手写维护、无 sidecar，因此导入素材用 export 的产物）。
 */

const BUNDLED = path.join(__dirname, '..', 'skills', 'use-practi');

interface SkillSync {
  action: 'install' | 'update';
  skill: string;
  dir: string;
  status: 'up-to-date' | 'changed';
  written: string[];
  unchanged: number;
  pruned: string[];
  migrated_from?: string;
}

/** 包内 skill 的相对文件清单（递归） */
function bundledFiles(base = BUNDLED, out: string[] = []): string[] {
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    const full = path.join(base, e.name);
    if (e.isDirectory()) bundledFiles(full, out);
    else out.push(path.relative(BUNDLED, full).split(path.sep).join('/'));
  }
  return out;
}

describe('practi skill install/update/uninstall', () => {
  it('install writes the bundled files; a second install is up-to-date', async () => {
    const skillsDir = tempDataDir();
    const target = path.join(skillsDir, 'use-practi');

    const first = await pop(null, ['skill', 'install', '--dir', skillsDir]);
    expect(first.code, `stderr=${first.stderr}`).toBe(0);
    const body = json(first.stdout) as SkillSync;
    expect(body.action).toBe('install');
    expect(body.skill).toBe('use-practi');
    expect(body.dir).toBe(target);
    expect(body.status).toBe('changed');
    expect(body.unchanged).toBe(0);
    expect(body.pruned).toEqual([]);
    expect([...body.written].sort()).toEqual(bundledFiles().sort());
    // 落盘的文件与包内逐字一致
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(path.join(BUNDLED, 'SKILL.md'), 'utf8'));

    const second = await pop(null, ['skill', 'install', '--dir', skillsDir]);
    expect(second.code).toBe(0);
    expect(json(second.stdout)).toEqual({ action: 'install', skill: 'use-practi', dir: target, status: 'up-to-date', written: [], unchanged: bundledFiles().length, pruned: [] });
  });

  it('update rewrites what changed and reports it; uninstall removes the directory', async () => {
    const skillsDir = tempDataDir();
    const target = path.join(skillsDir, 'use-practi');
    expect((await pop(null, ['skill', 'install', '--dir', skillsDir])).code).toBe(0);

    // 弄丢一个文件再 update：written 里就是它
    const lost = 'examples/daily-folder-backup.json';
    fs.rmSync(path.join(target, ...lost.split('/')));
    const up = await pop(null, ['skill', 'update', '--dir', skillsDir]);
    expect(up.code).toBe(0);
    const upBody = json(up.stdout) as SkillSync;
    expect(upBody.action).toBe('update');
    expect(upBody.status).toBe('changed');
    expect(upBody.written).toEqual([lost]);
    expect(fs.existsSync(path.join(target, ...lost.split('/')))).toBe(true);

    const off = await pop(null, ['skill', 'uninstall', '--dir', skillsDir]);
    expect(off.code).toBe(0);
    expect(json(off.stdout)).toEqual({ action: 'uninstall', skill: 'use-practi', dir: target });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('install migrates the legacy use-pop directory away (migrated_from)', async () => {
    const skillsDir = tempDataDir();
    const legacy = path.join(skillsDir, 'use-pop');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'SKILL.md'), '# use-pop (old install)', 'utf8');

    const r = await pop(null, ['skill', 'install', '--dir', skillsDir]);
    expect(r.code).toBe(0);
    const body = json(r.stdout) as SkillSync;
    expect(body.migrated_from).toBe(legacy);
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('update without an install and uninstall of nothing are E_LOCAL errors (exit 1)', async () => {
    const skillsDir = tempDataDir();
    const up = await pop(null, ['skill', 'update', '--dir', skillsDir]);
    expect(up.code).toBe(1);
    expect(json(up.stdout).error.message).toMatch(/not installed/);

    const off = await pop(null, ['skill', 'uninstall', '--dir', skillsDir]);
    expect(off.code).toBe(1);
    expect(json(off.stdout).error.message).toMatch(/nothing to remove/);
  });
});

describe('practi skill export → import round-trip', () => {
  it('export writes SKILL.md + sidecar; import replays it byte-identically into a fresh pool', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    // 素材：包内 skill 自带的示例文档（首版 = 它）
    const seed = writeDoc(parent, 'seed.json', JSON.parse(fs.readFileSync(path.join(BUNDLED, 'examples', 'daily-folder-backup.json'), 'utf8')));
    await runIn(parent, home, ['new', 'skill-src', '--base', seed]);
    const repo = path.join(parent, 'skill-src');
    const root = chainOf(repo).commits[0]!.root;

    const outDir = path.join(tempDataDir(), 'exported');
    const ex = await runIn(repo, home, ['skill', 'export', root, '--dir', outDir]);
    expect(ex.code, `stderr=${ex.stderr}`).toBe(0);
    expect(json(ex.stdout)).toEqual({ action: 'export', root_hash: root, dir: outDir, files: ['SKILL.md', 'pop.doc.json'] });
    expect(fs.existsSync(path.join(outDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'pop.doc.json'))).toBe(true);

    // 回放进一个全新实例的内容池：sidecar 精确复放 → 同一个根哈希
    const freshHome = tempDataDir();
    await init(freshHome);
    const freshParent = tempDataDir();
    await runIn(freshParent, freshHome, ['new', 'skill-dst']);
    const freshRepo = path.join(freshParent, 'skill-dst');
    const im = await runIn(freshRepo, freshHome, ['skill', 'import', outDir]);
    expect(im.code, `stderr=${im.stderr}`).toBe(0);
    expect(json(im.stdout)).toEqual({
      action: 'import',
      root_hash: root,
      nodes: expect.any(Number),
      source: 'pop.doc.json sidecar replay (byte-identical hash)',
      warnings: [],
    });
    expect((json(im.stdout) as { nodes: number }).nodes).toBeGreaterThan(0);
    // 落盘：池里真的有了这个节点（导入停在池里，不上链）
    expect(fs.existsSync(path.join(freshRepo, '.practi', 'nodes', `${root.slice('sha256:'.length)}.md`))).toBe(true);
    expect(chainOf(freshRepo).commits).toHaveLength(0);
  });

  it('a directory without the sidecar (the bundled use-practi itself) is refused with E_NO_SIDECAR', async () => {
    const home = tempDataDir();
    await init(home);
    const parent = tempDataDir();
    await runIn(parent, home, ['new', 'no-sidecar-p']);
    const repo = path.join(parent, 'no-sidecar-p');

    const r = await runIn(repo, home, ['skill', 'import', BUNDLED]);
    expect(r.code).toBe(1);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_NO_SIDECAR');
    expect(body.error.hint).toMatch(/import is the inverse of export/);
  });
});
