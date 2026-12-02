import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  authedFetch,
  fetchStack,
  fetchStacks,
  hubErrorMessage,
  HubApiError,
  stackHubUnsupported,
  StackUnsupportedError,
  uploadBlob,
  type StackEntry,
  type StackSummary,
} from '../client.js';
import { loadCredentials } from '../credentials.js';
import { defaultDataDir, remoteUrl } from '../state.js';

/**
 * practi stack：学习栈（hub v0.2.40 起）的 CLI 面。学习栈是完全私有的笔记本——记录
 * 学与练的过程，随手 record（正文来自文件或 stdin，--image 先传字节，图片走条目的
 * images 字段（hub v0.2.42 起图片与正文分开存）），走通之后用栈里的条目写成 POP 实践，然后 close。
 * 读走 GET（edit/rm-entry/rm 的条目定位都要先读全视图，#N = 条目的 seq，删除不回收），
 * 写走统一出口（写接口都要 practice:write，非 2xx 按 E_ 码换成能照着做的提示）。
 * 栈名可中文——路径段一律 encodeURIComponent。
 */

export type StackAction = 'ls' | 'new' | 'record' | 'show' | 'edit' | 'rm-entry' | 'close' | 'reopen' | 'rm';

export interface StackOpts {
  dataDir?: string;
  action: StackAction;
  positional: string[];
  json?: boolean;
  /** ls：--open / --closed 只出一段 */
  open?: boolean;
  closed?: boolean;
  /** record / edit：--file <path|-> */
  file?: string;
  /** record / edit：--image <path>（可重复） */
  images?: string[];
  /** edit：--clear-images */
  clearImages?: boolean;
  /** rm：--yes */
  yes?: boolean;
}

export const STACK_USAGE = `usage: practi stack ls [--open|--closed] [--json]        (your learning stacks on the hub)
       practi stack new <name>
       practi stack record <stack> [<file>|--file <path>|-] [--image <path>]...
       practi stack show <stack> [--json]
       practi stack edit <stack> #N [<file>|--file <path>|-] [--image <path>]... [--clear-images]
       practi stack rm-entry <stack> #N
       practi stack close <stack>
       practi stack reopen <stack>
       practi stack rm <stack> --yes
       (#N = the entry's number in \`practi stack show\`; the entry body comes from a file, or stdin when no file is given.
        --image uploads images as the entry's attachments, --clear-images drops them; an entry may be images only.
        Images need practihub v0.2.42 or later)`;

const UNSUPPORTED =
  "error: this hub doesn't support learning stacks (needs practihub v0.2.40 or later)";

/** `#N` → N（1 起）；其余 null（edit/rm-entry 的参数把关） */
function seqOf(arg: string | undefined): number | null {
  if (arg === undefined) return null;
  const m = /^#(\d+)$/.exec(arg);
  return m !== null && Number(m[1]) >= 1 ? Number(m[1]) : null;
}

/** ISO → YYYY-MM-DD（ls 的 last 段）；缺/坏 → null（省略整段） */
function dayOf(iso: string | null): string | null {
  return iso !== null && !Number.isNaN(Date.parse(iso)) ? iso.slice(0, 10) : null;
}

/** ISO → YYYY-MM-DD HH:mm（show 的时间戳，照 ISO 原样取段，同 collection 的 day 口径） */
function stampOf(iso: string | null): string {
  return iso !== null && !Number.isNaN(Date.parse(iso)) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : '-';
}

function mb(bytes: unknown): string {
  return typeof bytes === 'number' ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '?';
}

interface LoadedStack {
  /** 命令行原样的名字（提示引用用） */
  arg: string;
  stack: StackSummary;
  entries: StackEntry[];
}

/** 读一个栈的全视图（show/edit/rm-entry/rm 都要先读）。三类错误换成能照着做的提示；
 *  网络类错误原样上抛，交给 runStack 的统一出口 */
async function loadStack(dataDir: string, remote: string, name: string): Promise<LoadedStack | null> {
  try {
    const view = await fetchStack(dataDir, remote, name);
    return { arg: name, stack: view.stack, entries: view.entries };
  } catch (e) {
    if (e instanceof StackUnsupportedError) {
      console.error(UNSUPPORTED);
      return null;
    }
    if (e instanceof HubApiError && e.code === 'E_STACK_NOT_FOUND') {
      console.error(`error: stack not found — "${name}" does not exist; \`practi stack ls\` lists yours`);
      return null;
    }
    throw e;
  }
}

/** #N → 条目（entries 已按 seq 正序）；找不到 null */
function entryBySeq(entries: StackEntry[], seq: number): StackEntry | null {
  return entries.find((e) => e.seq === seq) ?? null;
}

/** 写请求的上下文：各错误码的提示里要引用的名字（都来自命令行原样） */
interface WriteContext {
  /** 栈名 */
  name?: string;
  /** 条目序号（E_ENTRY_NOT_FOUND 的提示要用） */
  seq?: number;
}

/** hub 的 E_ 码 → 提示（不带 error: 前缀）；没有对应码回落 hub 原话（403 无码 = scope 缺失） */
function writeErrorDetail(status: number, body: Record<string, unknown>, ctx: WriteContext): string {
  const code = typeof body.code === 'string' ? body.code : '';
  const name = ctx.name ?? '';
  switch (code) {
    case 'E_STACK_NAME':
      return `"${name}" is not a valid stack name — 1-50 characters, no control characters or slashes`;
    case 'E_STACK_DUPLICATE':
      return `you already have an open stack named "${name}" — record into it with \`practi stack record ${name}\``;
    case 'E_STACK_NOT_FOUND':
      return `stack not found — "${name}" does not exist; \`practi stack ls\` lists yours`;
    case 'E_STACK_CLOSED':
      return `stack is closed — \`practi stack reopen ${name}\` first`;
    case 'E_ENTRY_NOT_FOUND':
      return `no entry #${ctx.seq ?? '?'} in ${name} — see \`practi stack show ${name}\``;
    case 'E_ENTRY_BODY':
      return 'the entry needs text or images; the body is at most 32KB (UTF-8) and an entry has at most 9 images — shorten it or split it into another entry';
    case 'E_BLOB_MISSING':
      return 'the body references attachment bytes that are not on the hub — upload them with `practi blob add` first, then retry';
    case 'E_STORAGE_QUOTA':
      return `storage quota reached — ${mb(body.used)} of ${mb(body.limit)} used — delete entries or stacks (their attachments free up with them) and retry`;
    case 'E_ENTRY_QUOTA':
      return 'daily entry limit reached (300 records a day) — retry tomorrow';
    case 'E_STACK_CREATE_QUOTA':
      return 'daily stack creation limit reached (100 a day) — retry tomorrow';
    default:
      if (status === 403 && code === '') {
        return 'this login lacks the `practice:write` scope learning stacks need — run `practi login --reauth` and tick the write scope';
      }
      return hubErrorMessage(status, body);
  }
}

/** 写请求的统一出口：发 authedFetch，成功回应答体；非 2xx 按码换成提示、返回失败。
 *  学习栈的写接口都要 practice:write（与 push 同一个）——本地预检把没勾的拦在请求前；
 *  旧版 hub（404/405 无码）统一给版本提示。stdout 只在成功时写——失败提示统一打 stderr */
async function writeStack(
  dataDir: string,
  remote: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  reqPath: string,
  body: Record<string, unknown> | undefined,
  ctx: WriteContext
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  const creds = loadCredentials(dataDir);
  if (!creds) {
    console.error('error: not logged in — run `practi login` first');
    return { ok: false };
  }
  if (!(creds.scope ?? '').split(/\s+/).includes('practice:write')) {
    console.error('error: this login has no `practice:write` scope — run `practi login --reauth` and tick the write scope');
    return { ok: false };
  }
  const res = await authedFetch(dataDir, remote, reqPath, {
    method,
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (stackHubUnsupported(res.status, resBody)) {
      console.error(UNSUPPORTED);
      return { ok: false };
    }
    console.error(`error: ${writeErrorDetail(res.status, resBody, ctx)}`);
    return { ok: false };
  }
  return { ok: true, body: resBody };
}

/** 正文读入（record/edit 共用）：文件路径 / `-`（stdin）；file 为 undefined 时由调用方决定
 *  是否读 stdin。读不了打错返回 null */
function readBodyText(file: string | undefined): string | null {
  if (file === undefined) return '';
  try {
    return file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`error: cannot read ${file === '-' ? 'stdin' : file} (${(e as Error).message})`);
    return null;
  }
}

/** #N 的三种落空共用一条提示（参数不是 #N / 条目不存在），照规格原话 */
function noEntryMessage(name: string, seq: number): string {
  return `error: no entry #${seq} in ${name} — see \`practi stack show ${name}\``;
}

/** ls --json 的栈行：恰为规格的五键 */
function stackJsonRow(s: StackSummary): Record<string, unknown> {
  return { id: s.id, name: s.name, status: s.status, entryCount: s.entryCount, lastEntryAt: s.lastEntryAt };
}

function stackLine(s: StackSummary): string {
  const last = dayOf(s.lastEntryAt);
  return `${s.name}  ${s.entryCount} entries${last !== null ? `  last ${last}` : ''}`;
}

/** 条目的图片：字节算 sha256 → uploadBlob 上 hub → 返回 hash（走条目的 images 字段）。
 *  任一张失败即停（返回 null；错误已打好） */
async function uploadImages(dataDir: string, remote: string, images: string[]): Promise<string[] | null> {
  const hashes: string[] = [];
  for (const imgPath of images) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(imgPath);
    } catch (e) {
      console.error(`error: cannot read image ${imgPath} (${(e as Error).message})`);
      return null;
    }
    const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const failed = await uploadBlob(dataDir, remote, hash, bytes);
    if (failed !== null) {
      console.error(`error: ${failed}`);
      return null;
    }
    hashes.push(hash);
  }
  return hashes;
}

/** show 列图片用：sha256 全形截短（口径同 uploadBlob 失败消息里的截断） */
const shortHash = (hash: string) => `${hash.slice(0, 'sha256:'.length + 12)}…`;

export async function runStack(opts: StackOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = remoteUrl(dataDir);
  const positional = opts.positional;
  try {
    switch (opts.action) {
      case 'ls': {
        if (positional.length > 0) {
          console.error(STACK_USAGE);
          return 1;
        }
        let sections: { open: StackSummary[]; closed: StackSummary[] };
        try {
          sections = await fetchStacks(dataDir, remote);
        } catch (e) {
          if (e instanceof StackUnsupportedError) {
            console.error(UNSUPPORTED);
            return 1;
          }
          throw e;
        }
        const wantOpen = opts.open === true || opts.closed !== true;
        const wantClosed = opts.closed === true || opts.open !== true;
        if (opts.json === true) {
          console.log(
            JSON.stringify(
              {
                ...(wantOpen ? { open: sections.open.map(stackJsonRow) } : {}),
                ...(wantClosed ? { closed: sections.closed.map(stackJsonRow) } : {}),
              },
              null,
              2
            )
          );
          return 0;
        }
        const lines: string[] = [];
        if (wantOpen && sections.open.length > 0) {
          lines.push('open:');
          for (const s of sections.open) lines.push(stackLine(s));
        }
        if (wantClosed && sections.closed.length > 0) {
          lines.push('closed:');
          for (const s of sections.closed) lines.push(stackLine(s));
        }
        if (lines.length === 0) {
          const total = sections.open.length + sections.closed.length;
          console.log(
            total === 0
              ? 'no learning stacks yet — create one with `practi stack new <name>`'
              : opts.open === true
                ? 'no open stacks'
                : 'no closed stacks'
          );
          return 0;
        }
        console.log(lines.join('\n'));
        return 0;
      }
      case 'new': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        if (name.includes('/')) {
          console.error('error: a stack name cannot contain slashes');
          return 1;
        }
        const res = await writeStack(dataDir, remote, 'POST', '/api/v1/stacks', { name }, { name });
        if (!res.ok) return 1;
        // closed 同名按 reopen 处理（hub 201 且 reopened: true）
        console.log(res.body.reopened === true ? `reopened stack ${name}` : `created stack ${name}`);
        return 0;
      }
      case 'record': {
        if (positional.length < 1 || positional.length > 2 || positional[0] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        const fileArg = opts.file ?? positional[1];
        // 正文来源：位置参数文件 / --file / stdin（`-`，或没给文件且不是 TTY）
        let text = '';
        if (fileArg !== undefined) {
          const read = readBodyText(fileArg);
          if (read === null) return 1;
          text = read;
        } else if (!process.stdin.isTTY) {
          text = fs.readFileSync(0, 'utf8');
        }
        // 图片先上传（hub 只收 png/jpeg/webp/gif、单张 ≤10MB）；图片走条目的 images 字段，与正文分开
        const images = await uploadImages(dataDir, remote, opts.images ?? []);
        if (images === null) return 1;
        // 只有图没有字也成立（hub 同口径）；两者都没有才是空记录
        if (text.trim() === '' && images.length === 0) {
          console.error('error: empty entry body — give a file, pipe text on stdin, or attach an image with --image');
          return 1;
        }
        const res = await writeStack(
          dataDir,
          remote,
          'POST',
          `/api/v1/stacks/${encodeURIComponent(name)}/entries`,
          // 没有图片时不带 images 键（与旧版 hub、旧断言都兼容）
          { body: text, ...(images.length > 0 ? { images } : {}) },
          { name }
        );
        if (!res.ok) return 1;
        console.log(`recorded #${typeof res.body.seq === 'number' ? res.body.seq : '?'} in ${name}`);
        return 0;
      }
      case 'show': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const loaded = await loadStack(dataDir, remote, positional[0]);
        if (loaded === null) return 1;
        const { stack, entries } = loaded;
        if (opts.json === true) {
          console.log(JSON.stringify({ stack, entries }, null, 2));
          return 0;
        }
        const name = stack.name;
        const out: string[] = [`# ${name}  (${stack.status}, ${stack.entryCount} entries)`, ''];
        if (entries.length === 0) {
          out.push(`(no entries yet — \`practi stack record ${name}\` adds the first one)`);
        } else {
          entries.forEach((e, i) => {
            if (i > 0) out.push('');
            out.push(`## #${e.seq} — ${stampOf(e.createdAt)}`);
            if (e.body !== '') out.push(e.body);
            if (e.images.length > 0) out.push(`images (${e.images.length}): ${e.images.map(shortHash).join(' ')}`);
          });
        }
        console.log(out.join('\n'));
        return 0;
      }
      case 'edit': {
        if (positional.length < 2 || positional.length > 3 || positional[0] === undefined || positional[1] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        const seq = seqOf(positional[1]);
        if (seq === null) {
          console.error(`error: edit takes an entry number like #3 — see \`practi stack show ${name}\``);
          return 1;
        }
        const fileArg = opts.file ?? positional[2];
        // 正文来自文件，或没给文件时读 stdin；交互终端里没给文件就直接报错，不挂在等输入上
        if (fileArg === undefined && process.stdin.isTTY) {
          console.error('error: edit needs the new body — give a file or pipe it on stdin');
          return 1;
        }
        const text = readBodyText(fileArg ?? '-');
        if (text === null) return 1;
        const loaded = await loadStack(dataDir, remote, name);
        if (loaded === null) return 1;
        const entry = entryBySeq(loaded.entries, seq);
        if (entry === null) {
          console.error(noEntryMessage(loaded.stack.name, seq));
          return 1;
        }
        // 图片：没给图片参数＝不动（只发正文）；--image 追加（先传字节，已有的不重传去重）；--clear-images 先清空
        const addImages = opts.images ?? [];
        const clearImages = opts.clearImages === true;
        let images = clearImages ? [] : [...entry.images];
        if (addImages.length > 0) {
          const uploaded = await uploadImages(dataDir, remote, addImages);
          if (uploaded === null) return 1;
          images = [...new Set([...images, ...uploaded])];
        }
        // 改完的条目要还有文字或图片（hub 同口径）
        if (text.trim() === '' && images.length === 0) {
          console.error('error: empty entry body — give a file or pipe the new body on stdin');
          return 1;
        }
        const res = await writeStack(
          dataDir,
          remote,
          'PATCH',
          `/api/v1/stacks/${encodeURIComponent(name)}/entries/${encodeURIComponent(entry.id)}`,
          // 没碰图片就不带 images 键＝hub 不动图片
          { body: text, ...(addImages.length > 0 || clearImages ? { images } : {}) },
          { name, seq }
        );
        if (!res.ok) return 1;
        console.log(`updated #${seq} in ${loaded.stack.name}`);
        return 0;
      }
      case 'rm-entry': {
        if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        const seq = seqOf(positional[1]);
        if (seq === null) {
          console.error(`error: rm-entry takes an entry number like #3 — see \`practi stack show ${name}\``);
          return 1;
        }
        const loaded = await loadStack(dataDir, remote, name);
        if (loaded === null) return 1;
        const entry = entryBySeq(loaded.entries, seq);
        if (entry === null) {
          console.error(noEntryMessage(loaded.stack.name, seq));
          return 1;
        }
        const res = await writeStack(
          dataDir,
          remote,
          'DELETE',
          `/api/v1/stacks/${encodeURIComponent(name)}/entries/${encodeURIComponent(entry.id)}`,
          undefined,
          { name, seq }
        );
        if (!res.ok) return 1;
        console.log(`deleted #${seq} from ${loaded.stack.name}`);
        return 0;
      }
      case 'close':
      case 'reopen': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        const closing = opts.action === 'close';
        const res = await writeStack(
          dataDir,
          remote,
          'PATCH',
          `/api/v1/stacks/${encodeURIComponent(name)}`,
          { status: closing ? 'closed' : 'open' },
          { name }
        );
        if (!res.ok) return 1;
        console.log(closing ? `closed ${name}` : `reopened ${name}`);
        return 0;
      }
      case 'rm': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(STACK_USAGE);
          return 1;
        }
        const name = positional[0];
        if (opts.yes !== true) {
          console.error('refusing to delete without --yes');
          return 1;
        }
        // 先读全视图：条目数要打进成功行，存在性也在这里先换个好提示
        const loaded = await loadStack(dataDir, remote, name);
        if (loaded === null) return 1;
        const res = await writeStack(
          dataDir,
          remote,
          'DELETE',
          `/api/v1/stacks/${encodeURIComponent(name)}`,
          undefined,
          { name }
        );
        if (!res.ok) return 1;
        console.log(`deleted stack ${name} (with ${loaded.stack.entryCount} entries)`);
        return 0;
      }
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 1;
  }
}
