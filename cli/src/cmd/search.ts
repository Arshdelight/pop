import { openPool, chainHead, resolveRepo, type Repo } from '../practice.js';
import { printJson, hint } from '../cli/output.js';
import { CliError, EXIT } from '../cli/errors.js';
import { notesByNode } from '../notes.js';
import {
  nodeIndexFields,
  parseQuery,
  searchDocs,
  type DocEntry,
  type FieldName,
} from '../retrieval.js';
import { runSearchRemote } from './discover.js';

export interface SearchOpts {
  dir?: string;
  positional: string[]; // 查询词；多词 = AND（见 help），带引号可传整串
  limit: number;
  /** 把本地笔记（.practi/notes.json）一并纳入索引文本；默认关，避免改变既有命中集合 */
  notes: boolean;
  /** 查 hub 上的实践（公开 + 我的）而不是这个实践的节点池；anywhere 命令 */
  remote?: boolean;
  /** --remote --node：改搜 hub 上公开可读的步骤（节点）行（见 runSearchNodes） */
  node?: boolean;
  dataDir?: string;
}

interface LocalHit {
  hash: string;
  type: string;
  op?: string;
  name: string;
  /** 检索期派生的相关度（不写回节点） */
  score?: number;
  /** 命中字段 */
  matchedIn?: FieldName[];
}

/**
 * practi search <query...>：实例内容池检索。
 * - **遍历池内全部已存节点**（含历史修订的节点——各版本都内容寻址落盘，一样可搜）；
 * - 索引文本 = name / description / content / declared inputs+outputs / loop 散文 / op，
 *   纯 hex 查询词（≥4 位）额外按哈希前缀匹配（索引为检索期派生，不进节点哈希）；
 * - 多词 = AND，支持 field: 限定；结果按 title-first 打分排序并标注命中字段；
 * - 空查询 = 列出当前支头文档。
 * - stdout 只有一个 JSON 值（原 --json 的形状）；措辞指引与尾注这类给人看的话走 stderr。
 * - （--semantic 本地向量召回已随 2026-11-17 早期精简移除；hub 侧语义检索同轮拆除）
 */
export async function runSearch(opts: SearchOpts): Promise<number> {
  if (opts.remote === true) return runSearchRemote(opts);
  const repo = resolveRepo({ dir: opts.dir, verb: 'search' });
  if (repo === null) {
    throw new CliError('E_LOCAL', 'search works inside a practice folder — cd into one (or `practi new <name> --base <file>` / `practi clone <owner>/<name>`)', EXIT.FAILED);
  }
  const query = parseQuery(opts.positional);

  const { hits, nodesCount, mode } = collectLocal(repo, opts.positional, opts.notes);
  const shown = hits.slice(0, opts.limit);
  if (hits.length === 0) {
    if (query.raw !== '') {
      // 实测结论（772 节点真实语料）：换个说法的查询在词法层是**结构性**搜不到的
      // ——不是调参能救的（7 条真·改写查询 0 命中），所以这里给的是下一步动作，
      // 而不是一句死路。这也是为什么 CLI 不假装懂语义：假装的结果是自信的错误。
      hint(`no local matches for "${query.raw}"`);
      hint('  this search is literal (character bigram) — a paraphrase sharing no wording cannot match.');
      hint('  next:');
      hint(`    practi search ${opts.positional.join(' ')} --notes   # your notes use your own words`);
      hint('    practi similar <hash>              # start from a node you do have, find what is like it');
    } else {
      hint(`(empty) ${repo.chain.name}@${repo.chain.current}`);
    }
  } else if (mode === 'browse') {
    hint(`current head of ${repo.chain.name}@${repo.chain.current}, ${nodesCount} node(s) in the pool — inspect with \`practi show <hash>\``);
  } else {
    const relaxed = mode === 'or' ? '  (relaxed: partial match — not every term was required)' : '';
    const more = hits.length > shown.length ? ` of ${hits.length}` : '';
    hint(`${shown.length}${more} matched (instance pool)${relaxed} — inspect with \`practi show <hash>\``);
  }
  printJson({ query: query.raw, mode, results: shown, total: hits.length });
  return 0;
}

/**
 * 本地命中计算：遍历池内全量节点打分（哈希升序 → 结果与索引都确定）。
 */
function collectLocal(
  repo: Repo,
  positional: string[],
  withNotes: boolean,
): { hits: LocalHit[]; nodesCount: number; mode: 'browse' | 'and' | 'or' } {
  const ws = openPool(repo);

  const decorate = (hash: string, extra: { score?: number; matchedIn?: FieldName[] } = {}): LocalHit => {
    const n = ws.nodes.get(hash)!;
    return {
      hash,
      type: n.type,
      ...(n.type === 'practice' ? { op: n.op } : {}),
      name: n.name,
      ...extra,
    };
  };

  // 空查询 = 浏览当前支头文档（池里是全部历史内容，头上的这份才是「当前」的）
  if (positional.every(w => w.trim() === '')) {
    const head = chainHead(repo.chain);
    return {
      hits: head !== null && ws.nodes.has(head) ? [decorate(head)] : [],
      nodesCount: ws.nodes.size,
      mode: 'browse',
    };
  }

  // 笔记是 sidecar，默认不进索引（不改变既有命中集合）；--notes 打开后按节点并入。
  // 笔记里往往写着最口语、最可能被想起来的词——正是零碎实践最该被搜到的地方。
  const notes = withNotes ? notesByNode(repo.poolDir) : new Map<string, string>();
  const docs: DocEntry[] = [...ws.nodes.keys()].sort()
    .map(h => nodeIndexFields(h, ws.nodes.get(h)!, withNotes ? notes.get(h) : undefined));
  // direct 概念随 pops 登记簿退役：排序纯靠 BM25 + 分层加分，并列时哈希升序
  const { hits: scored, mode } = searchDocs(docs, parseQuery(positional), {
    directSet: new Set<string>(),
    depthOf: new Map<string, number>(),
  });
  return { hits: scored.map(s => decorate(s.hash, { score: s.score, matchedIn: s.matchedIn })), nodesCount: ws.nodes.size, mode };
}
