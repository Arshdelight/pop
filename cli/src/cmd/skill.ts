import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportSkill, importSkill, resolveNodeRef } from '@arshdelight/pop-sdk';
import { openPool, resolveRepo } from '../practice.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';

/**
 * practi skill 子命令：
 * - install|update|uninstall：管理随 CLI 打包的 use-practi agent skill。
 *   源：包内 skills/use-practi（package.json files 已含）。仓库根 skills/use-practi
 *   是标准（npx skills 从仓库安装），CI 锁两份逐字节一致。
 *   该 skill 是手写维护的（SKILL.md 即源，无 pop.doc.json sidecar，不从 POP 导出）。
 *   目标：默认 ~/.agents/skills（跨 agent 约定目录，与 npx skills 的落点相同），
 *   --dir <skills-dir> 覆盖；安装形态 <skills-dir>/use-practi/SKILL.md。
 *   install 幂等同步（含清理源里已不存在的陈旧文件），并顺带移除改名前安装的
 *   旧 use-pop 目录（CLI 自管产物）；update 要求已安装；uninstall 删整个目录。
 *   stdout 只有一个 JSON 值（同步了哪些文件、跳过几个、清了哪些）；逐文件行不再打。
 * - import|export：skill ⇄ POP 转换（spec §1/§8），跑在 cwd 所在实例的内容池里。
 *   export 把池里的 POP 投影成可安装的技能目录（SKILL.md + 附件 +
 *   pop.doc.json sidecar）；import 是它的逆运算——sidecar 精确回放（附件文件
 *   重新入库并验哈希），无 sidecar 的外来技能目录被拒绝（E_NO_SIDECAR）：
 *   外来 skill 靠重新撰写进入 POP，不做机械压平。
 */

const SKILL_NAME = 'use-practi';
const LEGACY_SKILL_NAME = 'use-pop';

export interface SkillOpts {
  action: 'install' | 'update' | 'uninstall' | 'import' | 'export';
  /** install/update/uninstall：技能安装目录（--dir 覆盖，默认 ~/.agents/skills）；export：输出目录 */
  dir?: string;
  /** import：技能源目录；export：节点引用（hash 或唯一前缀） */
  positional?: string;
}

function sourceDir(): string {
  // dist/cmd/skill.js → 包根 → skills/use-practi（源码运行与 npm 安装布局同构）
  return fileURLToPath(new URL('../../skills/use-practi', import.meta.url));
}

function listFiles(dir: string, base: string = dir, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function sameBytes(a: string, b: string): boolean {
  const fa = fs.readFileSync(a);
  const fb = fs.readFileSync(b);
  return fa.length === fb.length && fa.equals(fb);
}

/** 把包内 skill 目录同步到 target：写入缺失/有差异的文件，清理源里已不存在的陈旧文件 */
function syncTo(src: string, target: string): { written: string[]; unchanged: number; pruned: string[] } {
  const files = listFiles(src);
  const want = new Set(files);
  const written: string[] = [];
  for (const rel of files) {
    const from = path.join(src, rel);
    const to = path.join(target, rel);
    if (fs.existsSync(to) && sameBytes(from, to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    written.push(rel);
  }
  const pruned: string[] = [];
  if (fs.existsSync(target)) {
    for (const rel of listFiles(target)) {
      if (!want.has(rel)) {
        fs.rmSync(path.join(target, rel));
        pruned.push(rel);
      }
    }
  }
  return { written, unchanged: files.length - written.length, pruned };
}

export function runSkill(opts: SkillOpts): number {
  if (opts.action === 'import') return runSkillImport(opts);
  if (opts.action === 'export') return runSkillExport(opts);

  const skillsDir = opts.dir ? path.resolve(opts.dir) : path.join(os.homedir(), '.agents', 'skills');
  const target = path.join(skillsDir, SKILL_NAME);

  if (opts.action === 'uninstall') {
    if (!fs.existsSync(target)) {
      throw new CliError('E_LOCAL', `nothing to remove — ${target} does not exist`, EXIT.FAILED);
    }
    if (!fs.existsSync(path.join(target, 'SKILL.md'))) {
      throw new CliError('E_LOCAL', `${target} exists but has no SKILL.md — does not look like the ${SKILL_NAME} skill; remove it manually`, EXIT.FAILED);
    }
    fs.rmSync(target, { recursive: true });
    printJson({ action: 'uninstall', skill: SKILL_NAME, dir: target });
    return 0;
  }

  const src = sourceDir();
  if (!fs.existsSync(src)) {
    throw new CliError('E_LOCAL', `bundled skill not found at ${src} — the cli package is broken; reinstall it (npm install -g @arshdelight/practi)`, EXIT.FAILED);
  }
  if (opts.action === 'update' && !fs.existsSync(target)) {
    throw new CliError('E_LOCAL', `${SKILL_NAME} is not installed in ${skillsDir} — run \`practi skill install\` first`, EXIT.FAILED);
  }

  const existed = fs.existsSync(target);
  const { written, unchanged, pruned } = syncTo(src, target);
  // 改名迁移：旧 CLI 装的 use-pop 是本 CLI 自管产物，装新版时顺带移除，避免两份并存
  const legacyTarget = path.join(skillsDir, LEGACY_SKILL_NAME);
  const migrated = fs.existsSync(path.join(legacyTarget, 'SKILL.md'));
  if (migrated) fs.rmSync(legacyTarget, { recursive: true });

  printJson({
    action: opts.action,
    skill: SKILL_NAME,
    dir: target,
    status: written.length + pruned.length > 0 ? 'changed' : 'up-to-date',
    written,
    unchanged,
    pruned,
    ...(migrated ? { migrated_from: legacyTarget } : {}),
  });
  return 0;
}

/** 技能目录名兜底：非 ASCII 名（如中文）slug 后为空 → 用 hash 前缀 */
function slugOrHash(name: string, hash: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return slug !== '' ? slug : hash.slice('sha256:'.length, 'sha256:'.length + 12);
}

/** practi skill import <dir>：回放 `practi skill export` 导出的目录（sidecar 精确复放，附件重新入库入池） */
function runSkillImport(opts: SkillOpts): number {
  if (!opts.positional) {
    throw new UsageError('skill import needs a skill directory', 'skill import <skill-dir>');
  }
  const repo = resolveRepo({ verb: 'skill import' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'skill import works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const skillDir = path.resolve(opts.positional);
  const ws = openPool(repo);
  // SDK 的 PracticeError（E_NO_SIDECAR / E_BLOB_MISSING …）直接冒到统一错误出口
  const warns: string[] = [];
  const res = importSkill(ws, skillDir, { warn: (m) => warns.push(m) });

  hint('  next:     staged in the pool, not on the chain — `practi commit -m "..."` records it');
  printJson({
    action: 'import',
    root_hash: res.root,
    nodes: res.count,
    source: res.sidecarUsed
      ? 'pop.doc.json sidecar replay (byte-identical hash)'
      : 'edited SKILL.md body (sidecar out of sync — new hash)',
    warnings: warns,
  });
  return 0;
}

/** practi skill export <ref> [--dir <out>]：POP → 技能目录（SKILL.md 投影 + 附件 + sidecar） */
function runSkillExport(opts: SkillOpts): number {
  if (!opts.positional) {
    throw new UsageError('skill export needs a node reference', 'skill export <ref> [--dir <out-dir>]');
  }
  const repo = resolveRepo({ verb: 'skill export' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'skill export works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const ws = openPool(repo);
  const rootHash = resolveNodeRef(ws, opts.positional);
  const name = ws.nodes.get(rootHash)?.name ?? rootHash;
  const outDir = opts.dir ? path.resolve(opts.dir) : path.resolve(process.cwd(), slugOrHash(name, rootHash));

  // SDK 的 PracticeError（E_EXISTS / E_BLOB_MISSING …）直接冒到统一错误出口
  const res = exportSkill(ws, opts.positional, outDir);

  printJson({
    action: 'export',
    root_hash: res.rootHash,
    dir: outDir,
    files: ['SKILL.md', ...res.files, 'pop.doc.json'],
  });
  return 0;
}
