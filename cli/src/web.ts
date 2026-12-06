import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { aggregateView, exportSubtree, readBlob, resolveNodeRef, type PNode } from '@arshdelight/pop-sdk';
import { chainPathFor, findRepoFromCwd, isRepoDir, loadChain, openPool, practiDirFor, resolveRepo, workingFileFor, type Repo } from './practice.js';
import { defaultDataDir } from './state.js';
import { loadNotes, insertNote, updateNote, removeNote } from './notes.js';

export interface WebOpts {
  dir?: string;
  port: number;
  open: boolean;
}

/** 内置默认前端（随包分发的普通文件）：dist/../web-default 与 src/../web-default 都指向 cli/web-default */
const DEFAULT_WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web-default');

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 服务对象：单仓（cwd 或 --dir 命中实例文件夹）或 practices 家目录总览（回落） */
type Ctx = { kind: 'repo'; repo: Repo } | { kind: 'home'; homeDir: string };

/** practices 家目录：配置家下的 practices/（migrate 时代即此布局，实例文件夹聚居地） */
function practicesHome(): string {
  return path.join(defaultDataDir(), 'practices');
}

export function runWeb(opts: WebOpts): number {
  if (opts.dir) {
    // 显式 --dir 定位失败是硬错误（用户点名了一个文件夹）——resolveRepo 直接抛 E_LOCAL（统一错误出口）
    const repo = resolveRepo({ dir: opts.dir, verb: 'web' });
    if (repo === null) return 1; // 类型收窄用：resolveRepo 现在失败即抛，运行时不会是 null
    return serve({ kind: 'repo', repo }, opts);
  }
  const fromCwd = findRepoFromCwd(process.cwd());
  if (fromCwd) return serve({ kind: 'repo', repo: fromCwd }, opts);
  // cwd 不在任何实例文件夹里 → practices 总览（家目录缺/空也照开，页面给空态）
  return serve({ kind: 'home', homeDir: practicesHome() }, opts);
}

function serve(ctx: Ctx, opts: WebOpts): number {
  const url = `http://127.0.0.1:${opts.port}/`;
  const server = http.createServer((req, res) => {
    void handle(req, res, ctx);
  });
  server.listen(opts.port, '127.0.0.1', () => {
    if (ctx.kind === 'repo') {
      console.log(`practi web — ${ctx.repo.chain.name}@${ctx.repo.chain.current}  →  ${url}`);
    } else {
      console.log(`practi web — practices home ${ctx.homeDir}  →  ${url}`);
    }
    console.log('Ctrl+C to stop');
    if (opts.open) openBrowser(url);
  });
  return 0;
}

/** 打开系统默认浏览器的进程调用（命令 + 参数 + 是否 verbatim），按平台给；单独导出以便测试 */
export function browserOpenCommand(
  platform: string,
  url: string
): { cmd: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    // cmd 把 & 当命令分隔符，URL 必须整体加引号（否则带 query 的 OAuth 授权 URL 被截断在首个 &——
    // 2026-10-20 实例文件夹模型重构时丢了引号，登录页报「授权请求不完整」）；
    // start 的首个引号参数是窗口标题占位；/d /s + verbatim 让 cmd 按原样解析这条命令行
    return { cmd: 'cmd', args: ['/d', '/s', '/c', `start "" "${url}"`], verbatim: true };
  }
  return { cmd: platform === 'darwin' ? 'open' : 'xdg-open', args: [url], verbatim: false };
}

/** 打开系统默认浏览器（oauth 登录流程共用）；失败静默——URL 已打印在终端 */
export function openBrowser(url: string): void {
  const { cmd, args, verbatim } = browserOpenCommand(process.platform, url);
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: verbatim });
    child.on('error', () => console.log(`open this in your browser: ${url}`));
    child.unref();
  } catch {
    console.log(`open this in your browser: ${url}`);
  }
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  try {
    if (ctx.kind === 'repo') {
      await handleRepo(req, res, ctx.repo, pathname);
      return;
    }
    // ── home 模式：/ 总览页、/api/practices 清单、/p/<name>/… 实例前缀路由 ──
    if (pathname === '/' || pathname === '/index.html') {
      servePage(res, 'home.html');
      return;
    }
    if (pathname === '/api/practices') {
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify(listPractices(ctx.homeDir), null, 2));
      return;
    }
    const m = pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
    if (m) {
      const name = m[1];
      const prefix = `/p/${name}`;
      if (name === '.' || name === '..' || name.includes('\\')) {
        send(res, 404, 'text/plain; charset=utf-8', 'not found');
        return;
      }
      const dir = path.join(ctx.homeDir, name);
      const chain = isRepoDir(dir) ? loadChain(chainPathFor(dir)) : null;
      if (!chain) {
        send(res, 404, 'text/plain; charset=utf-8', 'practice not found');
        return;
      }
      const repo: Repo = { dir, chain, chainPath: chainPathFor(dir), filePath: workingFileFor(dir, chain.name), poolDir: practiDirFor(dir) };
      const rest = m[2] ?? '/';
      if (rest === '/' || rest === '/index.html' || /^\/(api|pop|doc|blobs)\//.test(rest)) {
        await handleRepo(req, res, repo, rest, prefix);
        return;
      }
      send(res, 404, 'text/plain; charset=utf-8', 'not found');
      return;
    }
    if (serveStatic(res, pathname.slice(1))) return;
    send(res, 404, 'text/plain; charset=utf-8', 'not found');
  } catch (e) {
    send(res, 500, 'text/plain; charset=utf-8', e instanceof Error ? e.message : String(e));
  }
}

/** 实例的创建时间（版本条「创建于」展示用）。链文件不记时间戳：取实例文件夹的创建时间；
 *  文件系统不给创建时间（birthtime 为纪元零）时退回链文件的创建时间、再不行退回其修改时间；
 *  都无从考据 → null（前端不出这一段） */
function repoCreatedAt(repo: Repo): string | null {
  try {
    const dirBirth = fs.statSync(repo.dir).birthtimeMs;
    if (dirBirth > 0) return new Date(dirBirth).toISOString();
  } catch { /* 目录读不到就看链文件 */ }
  try {
    const chain = fs.statSync(repo.chainPath);
    return new Date(chain.birthtimeMs > 0 ? chain.birthtimeMs : chain.mtimeMs).toISOString();
  } catch {
    return null;
  }
}

/** 单实例路由（pathname 已剥前缀）：单仓模式 prefix 为空串，home 模式传 /p/<name> 供页面注入 */
async function handleRepo(req: http.IncomingMessage, res: http.ServerResponse, repo: Repo, pathname: string, prefix = ''): Promise<void> {
  try {
    if (pathname === '/api/repo') {
      const branch = new URL(req.url ?? '/', 'http://x').searchParams.get('branch') ?? repo.chain.current;
      const head = repo.chain.branches[branch] ?? null;
      const byRoot = new Map(repo.chain.commits.map((c) => [c.root, c]));
      const commits = [];
      const seen = new Set<string>();
      let cur = head;
      while (cur !== null && !seen.has(cur)) {
        const c = byRoot.get(cur);
        if (!c) break;
        seen.add(cur);
        commits.push({ seq: c.seq, root: c.root, message: c.message, pushedAt: c.pushedAt ?? null });
        cur = c.parent;
      }
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        name: repo.chain.name,
        owner: repo.chain.owner,
        current: repo.chain.current,
        createdAt: repoCreatedAt(repo),
        branches: Object.entries(repo.chain.branches).map(([name, r]) => ({
          name,
          head: r,
          isDefault: name === 'main',
          current: name === repo.chain.current,
        })),
        branch,
        head,
        commits,
      }, null, 2));
      return;
    }
    if (pathname === '/api/notes') {
      if (req.method === 'POST') {
        await handleNoteWrite(req, res, repo.poolDir);
      } else {
        notesRoute(req, res, repo.poolDir);
      }
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      servePage(res, 'chain.html', prefix);
      return;
    }
    const pop = pathname.match(/^\/pop\/(.+)$/);
    if (pop) {
      const hash = pop[1].replace(/\.json$/, '');
      const ws = openPool(repo);
      const resolved = resolveNodeRef(ws, hash);
      if (pathname.endsWith('.json')) {
        const view = aggregateView(resolved, ws.nodes, { full: true });
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify(view, null, 2));
        return;
      }
      servePage(res, 'detail.html', prefix);
      return;
    }
    const doc = pathname.match(/^\/doc\/(.+)$/);
    if (doc) {
      const hash = doc[1].replace(/\.json$/, '');
      const ws = openPool(repo);
      const resolved = resolveNodeRef(ws, hash);
      const node = ws.nodes.get(resolved);
      if (!node) {
        send(res, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'node not found' }));
        return;
      }
      const document = exportSubtree(node, ws.nodes) as Record<string, unknown>;
      // 加法演进：树字段在顶层（老前端照常读），nodeIndex 是新增兄弟键（前端把
      // inputs.from 反解成 #编号引用用——哈希不在树里，引用靠旁路登记）
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ...document, nodeIndex: buildNodeIndex(resolved, ws.nodes) }, null, 2));
      return;
    }
    const blob = pathname.match(/^\/blobs\/(sha256:[0-9a-f]{64})$/);
    if (blob) {
      const ws = openPool(repo);
      const bytes = readBlob(ws.root, blob[1]);
      if (bytes === null) {
        send(res, 404, 'text/plain; charset=utf-8', 'E_BLOB_MISSING: blob not present in this practice');
        return;
      }
      sendBytes(res, mimeFor(bytes), bytes);
      return;
    }
    if (serveStatic(res, pathname.slice(1))) return;
    send(res, 404, 'text/plain; charset=utf-8', 'not found');
  } catch (e) {
    send(res, 500, 'text/plain; charset=utf-8', e instanceof Error ? e.message : String(e));
  }
}

// ── 学习笔记（/api/notes，sidecar .practi/notes.json；GET 按哈希分组、?ref= 过滤；POST add/update/delete）──

function notesRoute(req: http.IncomingMessage, res: http.ServerResponse, poolDir: string): void {
  const ref = new URL(req.url ?? '/', 'http://x').searchParams.get('ref') ?? undefined;
  const byHash: Record<string, unknown[]> = {};
  for (const n of loadNotes(poolDir).notes) {
    if (ref !== undefined && n.hash !== ref) continue;
    (byHash[n.hash] ??= []).push(n);
  }
  send(res, 200, 'application/json; charset=utf-8', JSON.stringify(byHash, null, 2));
}

async function handleNoteWrite(req: http.IncomingMessage, res: http.ServerResponse, poolDir: string): Promise<void> {
  const fail = (status: number, message: string) => send(res, status, 'application/json; charset=utf-8', JSON.stringify({ error: message }));
  try {
    if (req.method !== 'POST') throw new Error('POST only');
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (typeof origin !== 'string' || typeof host !== 'string' || new URL(origin).host !== host) {
      throw new Error('same-origin POST required');
    }
    const body = JSON.parse(await readBody(req, 1024 * 1024)) as { op?: unknown; id?: unknown; hash?: unknown; text?: unknown };
    // 口径与 CLI 对齐：文本非空（trim 后），update/delete 的未知 id/歧义前缀如实 400
    const fail = (m: string) => { throw new Error(m); };
    if (body.op === 'add' && typeof body.hash === 'string' && typeof body.text === 'string' && body.text.trim() !== '') {
      insertNote(poolDir, body.hash, body.text);
    } else if (body.op === 'update' && typeof body.id === 'string' && typeof body.text === 'string' && body.text.trim() !== '') {
      const m = updateNote(poolDir, body.id, body.text);
      if (!m.ok) fail(m.reason === 'ambiguous' ? `ambiguous note id: ${body.id}` : 'no such note');
    } else if (body.op === 'delete' && typeof body.id === 'string') {
      const m = removeNote(poolDir, body.id);
      if (!m.ok) fail(m.reason === 'ambiguous' ? `ambiguous note id: ${body.id}` : 'no such note');
    } else {
      throw new Error('op must be add{hash,text} / update{id,text} / delete{id} (text must be non-empty)');
    }
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
  } catch (e) {
    fail(400, e instanceof Error ? e.message : String(e));
  }
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 节点指纹登记簿（节点的真实哈希→树内 children 下标路径），/doc 数据窗附带：前端把 inputs.from
 *  反解成 #编号引用、给派生清单标出声明步骤用。根（空路径）不成节、无编号，不登记。
 *  必须走存储态的树（children 是 {hash} 钉）——不能对着导出态文档重算哈希：导出会把 subtree 内的
 *  from 改写成 "@名字" 标签（作者改完子节点后重新导入不断链），拿标签形态算出的哈希不是节点
 *  身份，带 from 的节点会全部登记不上，来源步骤的跳转链接就全失效。缺字节的子树跳过。 */
function buildNodeIndex(root: string, nodes: Map<string, PNode>): Record<string, number[]> {
  const index: Record<string, number[]> = {};
  const visit = (hash: string, p: number[]): void => {
    const node = nodes.get(hash);
    if (node === undefined || node.type !== 'practice') return;
    node.children.forEach((c, i) => {
      index[c.hash] = [...p, i];
      visit(c.hash, [...p, i]);
    });
  };
  visit(root, []);
  return index;
}

function serveStatic(res: http.ServerResponse, rel: string): boolean {
  const file = path.join(DEFAULT_WEB_DIR, rel);
  if (!file.startsWith(DEFAULT_WEB_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const type = STATIC_TYPES[path.extname(file)] ?? 'application/octet-stream';
  sendBytes(res, type, fs.readFileSync(file));
  return true;
}

/** 页面文件（html）：prefix 非空时注入 window.POP_WEB_PREFIX，前端据此拼 API/链接 */
function servePage(res: http.ServerResponse, file: string, prefix = ''): void {
  const fp = path.join(DEFAULT_WEB_DIR, file);
  if (!fp.startsWith(DEFAULT_WEB_DIR) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    send(res, 404, 'text/plain; charset=utf-8', 'not found');
    return;
  }
  let html = fs.readFileSync(fp, 'utf8');
  if (prefix) html = html.replace(/<\/head>/i, `<script>window.POP_WEB_PREFIX=${JSON.stringify(prefix)};</script></head>`);
  send(res, 200, 'text/html; charset=utf-8', html);
}

export interface PracticeEntry {
  /** 文件夹名（=路由身份；链内 name 与它不一致时以文件夹为准） */
  name: string;
  /** 工作文件根节点的 name——卡面标题（hub 实践卡同口径：标题=POP 标题）。只供展示不参与
   *  身份；工作文件缺失/坏 JSON/字段缺失=null，卡面回退文件夹名 */
  title: string | null;
  /** 工作文件根节点的 description——卡面摘录（hub 同口径：只取根 description，不回退 content
   *  与提交说明——正文≠描述）；null=不出摘录行 */
  description: string | null;
  /** hub 身份（首次 push 成功后回填；未推=null）——卡面 owner/<文件夹名> 页脚 */
  owner: string | null;
  current: string;
  commits: number;
  head: { seq: number; root: string; message: string } | null;
  /** 链文件 mtime——提交/切支都会碰它，作「最近活动」口径 */
  updated: string | null;
}

/** 工作文件根节点的人读字段（卡面标题/摘录的来源）。读取宽容——只供展示不参与身份：
 *  文件缺失/坏 JSON/字段类型不对一律按「读不到」回 null（卡面退回文件夹名与空摘录），
 *  不让一个编辑到一半的实例拖垮整张清单 */
function workingDocMeta(dir: string, name: string): { title: string | null; description: string | null } {
  const none = { title: null, description: null };
  let root: unknown;
  try {
    root = JSON.parse(fs.readFileSync(workingFileFor(dir, name), 'utf8'));
  } catch {
    return none;
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) return none;
  const rec = root as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  return { title: text(rec.name), description: text(rec.description) };
}

/** 家目录扫描（每请求现扫：另一终端 new/clone 后刷新即见）。子目录含 .practi/chain.json 即收录 */
function listPractices(homeDir: string): PracticeEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(homeDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const out: PracticeEntry[] = [];
  for (const name of names) {
    const dir = path.join(homeDir, name);
    const chainPath = chainPathFor(dir);
    const chain = loadChain(chainPath);
    if (!chain) continue;
    let updated: string | null = null;
    try {
      updated = fs.statSync(chainPath).mtime.toISOString();
    } catch { /* 无从考据就不显示 */ }
    const tip = chain.commits[chain.commits.length - 1] ?? null;
    const meta = workingDocMeta(dir, chain.name);
    out.push({
      name,
      title: meta.title,
      description: meta.description,
      owner: chain.owner,
      current: chain.current,
      commits: chain.commits.length,
      head: tip ? { seq: tip.seq, root: tip.root, message: tip.message } : null,
      updated,
    });
  }
  out.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.name.localeCompare(b.name));
  return out;
}

function mimeFor(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '<?xml') return 'image/svg+xml';
  return 'application/octet-stream';
}

function send(res: http.ServerResponse, code: number, type: string, body: string): void {
  res.writeHead(code, { 'content-type': type });
  res.end(body);
}

function sendBytes(res: http.ServerResponse, type: string, body: Buffer): void {
  res.writeHead(200, { 'content-type': type });
  res.end(body);
}
