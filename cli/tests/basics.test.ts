import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { init, json, pop, runIn, tempDataDir } from './helpers.js';

describe('practi basics: version, help, unknown commands', () => {
  it('--version, `version` and -v print the same JSON version object', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    let first: { version: string; pop_spec: string } | undefined;
    for (const args of [['--version'], ['version'], ['-v']]) {
      const r = await pop(tempDataDir(), args);
      expect(r.code).toBe(0);
      const parsed = json(r.stdout) as { version: string; pop_spec: string };
      expect(parsed.version).toBe(pkg.version); // cli/package.json 是版本单一来源
      expect(parsed.pop_spec).toMatch(/^\d+\.\d+/);
      if (first === undefined) first = parsed;
      expect(parsed, args.join(' ')).toEqual(first); // 三种写法输出同一个 JSON 对象
    }
  });

  it('help flags exit 0 printing the usage', async () => {
    // (bare `practi` is not exercised here: the helper always appends --data-dir,
    // which would become argv[0]; `help` hits the same branch in index.ts)
    for (const args of [['help'], ['--help'], ['-h']]) {
      const r = await pop(tempDataDir(), args);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('usage');
      expect(r.stdout).toContain('--dir'); // 实例命令的文件夹定位选项
      expect(r.stdout).toContain('practi new <name>');
    }
  });

  it('unknown command → exit 64, a JSON error object on stdout, pointer on stderr', async () => {
    const r = await pop(tempDataDir(), ['frobnicate']);
    expect(r.code).toBe(64);
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_USAGE');
    expect(parsed.error.message).toContain('unknown command: frobnicate');
    expect(r.stderr).toContain('practi --help');
  });

  it('retired commands exit 64 with an E_RETIRED error saying where the work went', async () => {
    // ls 已复活（2026-11-18 新语义：家目录跨实践概览，见 ls.test.ts），不在退役名单
    for (const cmd of ['edit', 'publish', 'migrate', 'instance']) {
      const r = await pop(tempDataDir(), [cmd]);
      expect(r.code, cmd).toBe(64);
      const parsed = json(r.stdout);
      expect(parsed.error.code, cmd).toBe('E_RETIRED');
      expect(parsed.error.message, cmd).toContain(`\`practi ${cmd}\` was retired`);
      expect(parsed.error.message, cmd).toContain('—'); // 指路话跟着消息走
    }
  });

  it('practice commands outside a practice folder say so (the config home needs no init)', async () => {
    const home = tempDataDir();
    await init(home);
    const r = await runIn(tempDataDir(), home, ['log']);
    expect(r.code).toBe(1);
    // 统一错误出口（4b-5：定位失败也走 throw）——原 stderr 那两句进 stdout 的错误对象
    const parsed = json(r.stdout);
    expect(parsed.error.code).toBe('E_LOCAL');
    expect(parsed.error.message).toContain('works inside a practice folder');
    expect(parsed.error.message).toContain('practi new <name>');
  });

  it('unified error exit: `practi log` outside a practice folder → exit 1, one JSON error object on stdout', async () => {
    const home = tempDataDir();
    await init(home);
    const r = await runIn(tempDataDir(), home, ['log']);
    expect(r.code).toBe(1);
    expect(r.stdout.trim()).not.toBe('');
    const parsed = json(r.stdout);
    // resolveRepo 定位失败走统一出口（不是 SDK 的码——SDK 没参与，照实断言 E_LOCAL）
    expect(parsed.error.code).toBe('E_LOCAL');
    expect(parsed.error.message).toMatch(/works inside a practice folder/);
  });

  it('missing required argument: `blob add` without a target → usage error 64, E_USAGE on stdout', async () => {
    const dir = tempDataDir();
    await init(dir);
    const r = await pop(dir, ['blob', 'add']);
    expect(r.code).toBe(64);
    const body = json(r.stdout);
    expect(body.error.code).toBe('E_USAGE');
    expect(body.error.usage).toContain('blob add <file-or-url>');
  });

  it('spec prints the bundled pop-spec offline (no data dir needed)', async () => {
    const r = await pop(tempDataDir(), ['spec']);
    expect(r.code).toBe(0);
    // the whole spec document, not a summary
    expect(r.stdout.length).toBeGreaterThan(1000);
    expect(r.stdout).toMatch(/pop/i);
  });
});
