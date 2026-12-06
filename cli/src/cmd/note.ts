import { resolveNodeRef } from '@arshdelight/pop-sdk';
import { openPool, resolveRepo, type Repo } from '../practice.js';
import { subtreeHashes, loadNotes, insertNote, updateNote, removeNote, type NoteMutation } from '../notes.js';
import { printJson } from '../cli/output.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';

/**
 * practi note — 本地学习笔记（sidecar .practi/notes.json，不进协议）。
 * 钉在任一节点的哈希上，侧重学习/复现经验；子命令式、-m 带内容。
 * stdout 只有一个 JSON 值：add/edit 出 NoteEntry、list 出 NoteEntry 数组（平铺不分组）、
 * delete 出被删掉的那条。
 */

export interface NoteOpts {
  dir?: string;
  positional: string[]; // [子命令, hash 或 note id]
  message?: string;
}

const USAGE = 'note add|list|edit|delete';

export function runNote(opts: NoteOpts): number {
  const repo = resolveRepo({ dir: opts.dir, verb: 'note' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'note works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const sub = opts.positional[0];
  switch (sub) {
    case 'add':
      return noteAdd(opts, repo);
    case 'list':
      return noteList(opts, repo);
    case 'edit':
      return noteEdit(opts, repo.poolDir);
    case 'delete':
      return noteDelete(opts, repo.poolDir);
    default:
      throw new UsageError(`unknown note action: ${String(sub)}`, USAGE);
  }
}

function noteAdd(opts: NoteOpts, repo: Repo): number {
  const target = opts.positional[1];
  if (!target || !opts.message || !opts.message.trim()) {
    throw new UsageError('note add needs a node hash and -m "<text>"', 'note add <node> -m "<text>"');
  }
  // 存在性校验兼前缀解析：笔记必须钉在池里已有的节点上（挡手滑哈希）
  const ws = openPool(repo);
  const hash = resolveNodeRef(ws, target);
  const note = insertNote(repo.poolDir, hash, opts.message);
  printJson(note);
  return 0;
}

function noteList(opts: NoteOpts, repo: Repo): number {
  const target = opts.positional[1];
  const file = loadNotes(repo.poolDir);
  let notes = file.notes;

  if (target) {
    const ws = openPool(repo);
    const hash = resolveNodeRef(ws, target);
    const set = subtreeHashes(ws, hash);
    notes = notes.filter(n => set.has(n.hash));
  }
  // 机器窗：按存入顺序（时间正序）平铺，不分组
  printJson(notes);
  return 0;
}

function noteEdit(opts: NoteOpts, poolDir: string): number {
  const id = opts.positional[1];
  if (!id || !opts.message || !opts.message.trim()) {
    throw new UsageError('note edit needs a note id and -m "<new text>"', 'note edit <note-id> -m "<new text>"');
  }
  const m = updateNote(poolDir, id, opts.message);
  if (!m.ok) return reportMutation(id, m);
  printJson(m.note);
  return 0;
}

function noteDelete(opts: NoteOpts, poolDir: string): number {
  const id = opts.positional[1];
  if (!id) {
    throw new UsageError('note delete needs a note id', 'note delete <note-id>');
  }
  const m = removeNote(poolDir, id);
  if (!m.ok) return reportMutation(id, m);
  printJson(m.note);
  return 0;
}

/** 没找到 / id 前缀歧义：本地状态不满足 → E_LOCAL（区别于用法错的 64） */
function reportMutation(id: string, m: Extract<NoteMutation, { ok: false }>): number {
  if (m.reason === 'not_found') {
    throw new CliError('E_LOCAL', `note "${id}" not found`, EXIT.FAILED);
  }
  throw new CliError('E_LOCAL', `note id prefix "${id}" matches ${m.matches} notes`, EXIT.FAILED);
}
