import fs from 'node:fs';
import { parseDocument } from '@arshdelight/pop-sdk';
import { defaultDataDir } from '../state.js';
import {
  collectChildRefs,
  draftExists,
  draftFile,
  fileFingerprint,
  listDrafts,
  loadDraftMeta,
  saveDraftDocument,
  saveDraftMeta,
  validateDraftName,
} from '../drafts.js';
import { CliError, EXIT, UsageError } from '../cli/errors.js';
import { hint, printJson } from '../cli/output.js';

/**
 * practi wip（过渡态，POP 3.1.0 §9.1，2026-12-25 定案）：on / off / 无参（只报状态）。
 * 动作落在**当前工作稿**的根节点上——on 把 `wip` 设为 true，off 删掉它；已有值不变时
 * 照常成功并说明（不重写文件）。on/off 前用 SDK 解析一次工作稿，确认根是 practice
 * （根是 action 的工作稿拒绝：过渡态描述整篇实践，单个步骤没有「没做完」可言）；
 * 带 {hash} 子引用的稿离线解析不了，也在这里拦下（lint 解析后再来）。
 * 写文件后同步 meta 的 file_hash（与 new/pull/push 同一个口径：practi 自己的写入不算「改过」）。
 * stdout 恰好一个 JSON 值（draft/path/action/wip），后果说明走 stderr。
 */

const WIP_USAGE = 'wip [on|off] [<draft>]';

/** on/off 之后的后果说明（写清后果与下一步，不解释实现） */
const WIP_ON_NOTE = '发布后不进检索，有链接才能看到；做完了跑 practi wip off 再推送';
const WIP_OFF_NOTE = '推送后这是一个新版本，会进检索';

export interface WipOpts {
  /** [on|off] [<draft>]：都不给＝只报状态；只给一个非 on/off 词＝那份工作稿的状态 */
  positional: string[];
  dataDir?: string;
}

/** 定位工作稿：点名了就按名找（不合法的名字＝不可能有这份稿，按查无说话，与 edit 同口径）；
 *  没点名就要求恰好一份工作稿（多份说不清是哪份，让调用方点名） */
function resolveDraft(dataDir: string, explicit: string | undefined): string {
  if (explicit !== undefined) {
    const checked = validateDraftName(explicit);
    if (!checked.ok || !draftExists(dataDir, checked.name)) {
      throw new CliError('E_DRAFT_NOT_FOUND', `no draft named "${explicit}"`, EXIT.FAILED, undefined, undefined, 'list drafts with practi ls');
    }
    return checked.name;
  }
  const drafts = listDrafts(dataDir);
  if (drafts.length === 0) {
    throw new CliError('E_DRAFT_NOT_FOUND', 'no drafts yet', EXIT.FAILED, undefined, undefined, '`practi new <name>` starts one');
  }
  if (drafts.length > 1) {
    throw new UsageError(`${drafts.length} drafts — name the one you mean: practi wip [on|off] <draft>`, WIP_USAGE);
  }
  return drafts[0]!;
}

/** 读工作稿文档；读不出一个 JSON 对象按本地错误走（状态显示也认不出 wip） */
function readDraftDoc(dataDir: string, name: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(draftFile(dataDir, name), 'utf8'));
  } catch {
    throw new CliError('E_LOCAL', `draft "${name}" is not a readable JSON document — practi edit ${name} reports its state`, EXIT.FAILED);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new CliError('E_LOCAL', `draft "${name}" is not a POP document (the file does not hold a JSON object)`, EXIT.FAILED);
  }
  return doc as Record<string, unknown>;
}

export async function runWip(opts: WipOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const [head, tail] = opts.positional;
  const action = head === 'on' || head === 'off' ? head : undefined;
  if (head !== undefined && action === undefined && tail !== undefined) {
    throw new UsageError(`wip takes [on|off] and at most one draft name — got "${head} ${tail}"`, WIP_USAGE);
  }
  const name = resolveDraft(dataDir, action !== undefined ? tail : head);
  const path = draftFile(dataDir, name);
  const doc = readDraftDoc(dataDir, name);
  const isWip = doc.wip === true;

  // 无参（或只点名工作稿）：只报状态，不动文件、不解析
  if (action === undefined) {
    printJson({ draft: name, path, wip: isWip });
    return 0;
  }

  // on/off：先用 SDK 解析一次，确认根是 practice（action 根、带 {hash} 引用、不合法的稿都在这里拦）
  if (collectChildRefs(doc).length > 0) {
    throw new CliError(
      'E_LOCAL',
      `draft "${name}" carries {hash} child references — practi lint ${name} resolves them against the hub, then run practi wip ${action} again`,
      EXIT.FAILED,
    );
  }
  try {
    const parsed = parseDocument(doc);
    if (parsed.root.type !== 'practice') {
      throw new CliError(
        'E_LOCAL',
        `the root of "${name}" is an action — work in progress describes a whole practice, and a single step has no unfinished state`,
        EXIT.FAILED,
        undefined,
        undefined,
        `write the practice with at least one step, then run practi wip ${action} ${name}`,
      );
    }
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError('E_LOCAL', `draft "${name}" is not a valid POP document yet — check it with practi lint ${name}`, EXIT.FAILED);
  }

  if (action === 'on' ? isWip : !isWip) {
    // 已是想要的值：照常成功，不重写文件
    hint(action === 'on' ? WIP_ON_NOTE : WIP_OFF_NOTE);
    printJson({ draft: name, path, action, wip: isWip });
    return 0;
  }
  if (action === 'on') doc.wip = true;
  else delete doc.wip;
  saveDraftDocument(dataDir, name, doc);
  const meta = loadDraftMeta(dataDir, name);
  if (meta !== null) {
    meta.file_hash = fileFingerprint(path); // practi 自己的写入不算「改过」——重记同步点
    saveDraftMeta(dataDir, meta);
  }
  hint(action === 'on' ? WIP_ON_NOTE : WIP_OFF_NOTE);
  printJson({ draft: name, path, action, wip: action === 'on' });
  return 0;
}
