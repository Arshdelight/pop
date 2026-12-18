import { runDraftNew, runDraftEdit } from '../../cmd/drafts.js';
import { runCommit } from '../../cmd/commit.js';
import { runExport } from '../../cmd/export.js';
import { runShow } from '../../cmd/show.js';
import { runBranch } from '../../cmd/branch.js';
import { runSwitch } from '../../cmd/switch.js';
import { runMerge } from '../../cmd/merge.js';
import { runLog } from '../../cmd/log.js';
import { runHistory } from '../../cmd/history.js';
import { runLint } from '../../cmd/lint.js';
import { runSearch } from '../../cmd/search.js';
import { runSimilar } from '../../cmd/similar.js';
import { runNote } from '../../cmd/note.js';
import { runBlobAdd } from '../../cmd/blob.js';
import { runGc } from '../../cmd/gc.js';
import { runWeb } from '../../web.js';
import { str, type CommandSpec } from '../command.js';
import { UsageError } from '../errors.js';

/**
 * 本地实践：围绕实践文件夹本体（工作文件、链、池）的命令。
 * 条目内容照抄原 index.ts 的 USAGE 与各 case 的 help 行；run 里除个数检查（交给分发器）外的
 * 语义闸原样保留（commit 的两道前置闸本步起改抛 UsageError——统一错误出口）。
 * 本地组命令的输出已统一成 JSON（4b-1）；帮助文字里的 --json 提法与文本模式残留已在 4b-5 清理。
 */
export const localCommands: CommandSpec[] = [
  {
    name: 'new',
    usage: ['new <name> [--from <file|->]'],
    summary: 'create a working draft (no network)',
    notes: [
      'the draft lives in the config home as drafts/<name>.json — a plain pop',
      "document plus a sidecar <name>.meta.json recording where it came from;",
      '--from seeds it from an existing JSON document ("-" reads stdin); the',
      'content is not validated — lint and push check it',
    ],
    options: {
      from: { type: 'string' as const },
    },
    optionNotes: {
      from: 'seed the draft from a JSON document file ("-" reads stdin); written as-is, not validated',
    },
    run: (args) =>
      runDraftNew({
        positional: args.positionals,
        from: args.values.from as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'edit',
    usage: ['edit <name> [--open] [--editor <command>]'],
    summary: 'locate a working draft and report its state',
    notes: [
      'prints the draft path, its source and base revision (when pulled), and',
      'whether the file changed since that base and still parses as a pop',
      'document; an unparsable file is reported, not an error — lint says what',
      'is wrong',
      '',
      '--open opens the file in an editor and reports after it closes: --editor',
      '<command> wins over $EDITOR, then $VISUAL; the editor may carry its own',
      'arguments (the draft path is appended, quoted)',
    ],
    options: {
      open: { type: 'boolean' as const },
      editor: { type: 'string' as const },
    },
    optionNotes: {
      open: 'open the draft in an editor, wait for it to close, then report the fresh state',
      editor: 'editor command for --open (default: $EDITOR, then $VISUAL)',
    },
    positionals: { min: 1, max: 1 },
    run: (args) =>
      runDraftEdit({
        positional: args.positionals,
        open: args.values.open === true,
        editor: args.values.editor as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'commit',
    usage: [
      'commit [-m <msg>] [--amend] [--no-origin]',
      'commit <owner>/<name>[@branch] --file <path|-> [-m <msg>] [--base <hash|vN>] [--amend] [--force] [--no-origin]',
    ],
    summary: 'snapshot the working file as a new revision',
    notes: [
      '(nothing to commit when it matches the head; --amend replaces the head',
      'instead; with an <owner>/<name> address it commits straight to the hub —',
      'see below)',
      '',
      'changed nodes automatically carry origin (POP 3.0.0: the hash of the node',
      'they were changed from — matched when that name is unique in the parent',
      'revision; renames, verbatim reuse and wiring-only changes carry none);',
      '--no-origin skips it',
      '',
      'committing straight to the hub: appended on top of the branch head (--base',
      'pins the parent and is checked before anything is sent); --amend replaces',
      'the head revision (older ones stay); --force replaces the chain with this',
      'one document (earlier versions become unreachable)',
    ],
    options: {
      message: { type: 'string' as const, short: 'm' },
      amend: { type: 'boolean' as const },
      file: { type: 'string' as const },
      base: { type: 'string' as const },
      force: { type: 'boolean' as const },
      'no-origin': { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    optionNotes: {
      'no-origin': 'do not write origin even where the diff would (opt-out of POP 3.0.0 lineage)',
    },
    run: (args) => {
      // 语义闸原样搬自原 case（个数以外的检查不归分发器管）——本步起走统一错误出口
      if (args.positionals.length > 0) {
        if (!args.positionals[0]!.includes('/')) {
          throw new UsageError(
            'commit takes no arguments — the working file <name>.json is what gets committed',
            'commit [-m <msg>] [--amend] [--no-origin]   (local)   |   practi commit <owner>/<name>[@branch] --file <path|-> [-m <msg>] [--base <hash|vN>] [--amend] [--force] [--no-origin]',
          );
        }
        if (args.values.file === undefined) {
          throw new UsageError(
            'commit with an address needs the document — pass --file <path|-> (- reads stdin)',
            'commit <owner>/<name>[@branch] --file <path|-> [-m <msg>] [--base <hash|vN>] [--amend] [--force] [--no-origin]   |   practi commit [-m <msg>] [--amend] [--no-origin]   (local)',
          );
        }
      }
      return runCommit({
        positional: args.positionals,
        message: args.values.message as string | undefined,
        amend: args.values.amend === true,
        file: args.values.file as string | undefined,
        base: args.values.base as string | undefined,
        force: args.values.force === true,
        noOrigin: args.values['no-origin'] === true,
        dir: args.values.dir as string | undefined,
        dataDir: str(args.values['data-dir']),
      });
    },
  },
  {
    name: 'export',
    usage: ['export <hash> [-o <file>]'],
    summary: 'write a revision back out as a document',
    notes: ['the current one is the working file already', 'export is the read-back door; the working file is the write door'],
    options: {
      out: { type: 'string' as const, short: 'o' },
      dir: { type: 'string' as const },
    },
    run: (args) =>
      runExport({
        positional: args.positionals,
        out: args.values.out as string | undefined,
        dir: args.values.dir as string | undefined,
      }),
  },
  {
    name: 'branch',
    usage: ['branch [name] [-d <name>] [--from <hash>]'],
    summary: 'list / create / delete branches',
    notes: ['`current` is the branch you are on'],
    options: {
      from: { type: 'string' as const },
      delete: { type: 'string' as const, short: 'd' },
      dir: { type: 'string' as const },
    },
    optionNotes: {
      from: 'create a new branch at <hash>',
      delete: 'delete branch <name>',
    },
    run: (args) =>
      runBranch({
        positional: args.positionals,
        from: args.values.from as string | undefined,
        deleteBranch: args.values.delete as string | undefined,
        dir: args.values.dir as string | undefined,
      }),
  },
  {
    name: 'switch',
    usage: ['switch <branch>'],
    summary: 'switch branches',
    notes: ['the working file follows the head; refuses when it has uncommitted changes'],
    options: { dir: { type: 'string' as const } },
    run: (args) => runSwitch({ positional: args.positionals, dir: args.values.dir as string | undefined }),
  },
  {
    name: 'merge',
    usage: ['merge <branch>'],
    summary: 'fast-forward, else a pointer move',
    notes: ['same-tree commits are identical'],
    options: { dir: { type: 'string' as const } },
    run: (args) => runMerge({ positional: args.positionals, dir: args.values.dir as string | undefined }),
  },
  {
    name: 'log',
    usage: ['log [--branch <b>] [--limit N] [--json]', 'log <owner>/<name>[@branch] [--limit N] [--json]'],
    summary: 'the commit history (tip first)',
    notes: [
      'with an <owner>/<name>[@branch] ref: the hub revision history (tip first,',
      'dated)',
    ],
    options: {
      branch: { type: 'string' as const },
      limit: { type: 'string' as const },
      json: { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    run: (args) => {
      const logLimit = args.values.limit ? Number(args.values.limit) : undefined;
      // --json 开关留在选项袋里（兼容，不报错）；输出统一 JSON 后不再往下传
      return runLog({
        branch: args.values.branch as string | undefined,
        limit: logLimit !== undefined && Number.isInteger(logLimit) && logLimit > 0 ? logLimit : undefined,
        dir: args.values.dir as string | undefined,
        ref: args.positionals[0],
        dataDir: str(args.values['data-dir']),
      });
    },
  },
  {
    name: 'history',
    usage: ['history reword|squash|drop|reset'],
    summary: 'rewrite the local commit chain (git-style)',
    notes: ['push reconciles with the hub — divergence needs --force'],
    subcommands: [
      {
        name: 'reword',
        usage: ['history reword <seq> -m <msg>'],
        summary: "rename a commit's message",
        options: {
          dir: { type: 'string' as const },
          message: { type: 'string' as const, short: 'm' },
        },
        // runHistory 的动作读 positional[0]——分发器吃掉了子命令名，这里补回去
        run: (args) =>
          runHistory({
            positional: ['reword', ...args.positionals],
            dir: args.values.dir as string | undefined,
            message: args.values.message as string | undefined,
          }),
      },
      {
        name: 'squash',
        usage: ['history squash <seq>'],
        summary: 'fold a commit and its successor into one',
        options: { dir: { type: 'string' as const } },
        run: (args) => runHistory({ positional: ['squash', ...args.positionals], dir: args.values.dir as string | undefined }),
      },
      {
        name: 'drop',
        usage: ['history drop <seq>'],
        summary: 'remove a commit from the chain',
        options: { dir: { type: 'string' as const } },
        run: (args) => runHistory({ positional: ['drop', ...args.positionals], dir: args.values.dir as string | undefined }),
      },
      {
        name: 'reset',
        usage: ['history reset <seq>'],
        summary: 'rewind the branch to <seq> (later revisions dropped)',
        options: { dir: { type: 'string' as const } },
        run: (args) => runHistory({ positional: ['reset', ...args.positionals], dir: args.values.dir as string | undefined }),
      },
    ],
  },
  {
    name: 'show',
    usage: [
      'show <hash> [--json] [--doc] [--choose <node-hash>:<branch-hash>…]',
      'show <owner>/<name>[@branch] [--rev <hash|vN>] [--json] [--doc] [--choose <node-hash>:<branch-hash>…]',
    ],
    summary: 'inspect a revision',
    notes: [
      'a <hash> is a local revision node (hash prefix OK);',
      'an <owner>/<name>[@branch] is a hub revision, no local folder needed',
      '(default = the branch head; vN = the Nth revision; --doc prints the',
      'document JSON and hints the --base for the next commit)',
      '',
      '--choose resolves a choice node (POP 3.0.0, repeatable): the derived',
      '*what you need / what you get* lists are computed along the selected',
      'branches; while any choice on the path is undecided the two lists are',
      'absent and choicesNeeded names what is missing (hash prefixes ≥4 hex OK)',
    ],
    options: {
      json: { type: 'boolean' as const },
      doc: { type: 'boolean' as const },
      rev: { type: 'string' as const },
      choose: { type: 'string' as const },
      dir: { type: 'string' as const },
    },
    optionNotes: {
      choose: '<node-hash>:<branch-hash> — take this branch at that choice node (repeat for every undecided choice on the path)',
    },
    positionals: { min: 1 },
    run: (args) =>
      runShow({
        hash: args.positionals[0]!,
        doc: args.values.doc === true,
        rev: args.values.rev as string | undefined,
        choose: args.values.choose as string[] | undefined,
        dir: args.values.dir as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'lint',
    usage: ['lint <draft|file>'],
    summary: 'check a draft or document file before pushing it',
    notes: [
      'a name of an existing draft, or the path of a JSON document;',
      'resolves {hash} child references against the hub (login required',
      'when the document carries them), validates the expanded tree, and',
      'prints the derived needs/gets lists; errors (E_*) exit 1, warnings',
      '(W_*) never block and are echoed to stderr; a draft also reports',
      'its stored-but-unattached blobs (W_BLOB_UNATTACHED)',
    ],
    options: {
      json: { type: 'boolean' as const },
    },
    positionals: { min: 1, max: 1 },
    // --json 开关留着（兼容，不报错）；输出统一 JSON 后不再往下传
    run: (args) => runLint({ positional: args.positionals, dataDir: str(args.values['data-dir']) }),
  },
  {
    name: 'search',
    usage: [
      'search [query...] [--limit N] [--json] [--notes]',
      'search --remote [query...] [--limit N] [--json]',
      'search --remote --node <query...> [--limit N] [--json]',
    ],
    summary: "search this practice's revisions",
    notes: [
      'with --remote: practices on the hub — public ones (hub ranking) plus',
      'yours; no query = browse the newest public',
      'with --remote --node: steps (nodes) on the hub that are publicly readable, each',
      'with its hash, review state, how many independent pushers include it verbatim,',
      'how many declared origins it carries and the practice it comes from;',
      'a query is required',
    ],
    options: {
      limit: { type: 'string' as const },
      json: { type: 'boolean' as const },
      notes: { type: 'boolean' as const },
      remote: { type: 'boolean' as const },
      node: { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    run: (args) => {
      // 节点面只在 --remote 下有意义；本地拦截（退出 64、零请求）
      if (args.values.node === true && args.values.remote !== true) {
        throw new UsageError(
          '--node searches the hub — use it together with --remote',
          'search --remote --node <query...> [--limit N] [--json]',
        );
      }
      const limit = args.values.limit ? Number(args.values.limit) : 20;
      // --json 开关留在选项袋里（兼容，不报错）；输出统一 JSON 后不再往下传
      return runSearch({
        positional: args.positionals,
        limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20,
        notes: args.values.notes === true,
        dir: args.values.dir as string | undefined,
        remote: args.values.remote === true,
        node: args.values.node === true,
        dataDir: str(args.values['data-dir']),
      });
    },
  },
  {
    name: 'similar',
    usage: ['similar <hash> [--limit N] [--json]'],
    summary: 'content neighbours within this practice',
    options: {
      limit: { type: 'string' as const },
      json: { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    positionals: { min: 1 },
    run: (args) => {
      const simLimit = args.values.limit ? Number(args.values.limit) : 10;
      return runSimilar({
        ref: args.positionals[0]!,
        limit: Number.isInteger(simLimit) && simLimit > 0 ? Math.min(simLimit, 50) : 10,
        dir: args.values.dir as string | undefined,
      });
    },
  },
  {
    name: 'note',
    usage: ['note add|list|edit|delete'],
    summary: 'local learning notes pinned to node hashes',
    notes: ['.practi/notes.json, never uploaded'],
    subcommands: [
      {
        name: 'add',
        usage: ['note add <node> -m "<text>" [--json]'],
        summary: 'pin a learning/reproduction note to a node hash',
        notes: ['prefix OK; local only, never uploaded'],
        options: {
          message: { type: 'string' as const, short: 'm' },
          json: { type: 'boolean' as const },
          dir: { type: 'string' as const },
        },
        // runNote 的动作读 positional[0]——分发器吃掉了子命令名，这里补回去
        run: (args) =>
          runNote({
            positional: ['add', ...args.positionals],
            message: args.values.message as string | undefined,
            dir: args.values.dir as string | undefined,
          }),
      },
      {
        name: 'list',
        usage: ['note list [hash] [--json]'],
        summary: 'list notes (grouped by owning document)',
        notes: ["no arg = all notes; hash = only notes within that node's subtree"],
        options: {
          json: { type: 'boolean' as const },
          dir: { type: 'string' as const },
        },
        run: (args) =>
          runNote({
            positional: ['list', ...args.positionals],
            dir: args.values.dir as string | undefined,
          }),
      },
      {
        name: 'edit',
        usage: ['note edit <note-id> -m "<new text>" [--json]'],
        summary: "change a note's text",
        options: {
          message: { type: 'string' as const, short: 'm' },
          json: { type: 'boolean' as const },
          dir: { type: 'string' as const },
        },
        run: (args) =>
          runNote({
            positional: ['edit', ...args.positionals],
            message: args.values.message as string | undefined,
            dir: args.values.dir as string | undefined,
          }),
      },
      {
        name: 'delete',
        usage: ['note delete <note-id>'],
        summary: 'delete a note',
        options: {
          json: { type: 'boolean' as const },
          dir: { type: 'string' as const },
        },
        run: (args) =>
          runNote({
            positional: ['delete', ...args.positionals],
            dir: args.values.dir as string | undefined,
          }),
      },
    ],
  },
  {
    name: 'blob',
    usage: ['blob add'],
    summary: 'store an attachment for a working draft',
    subcommands: [
      {
        name: 'add',
        usage: ['blob add [<draft>] <file-or-url> [--name <n>] [--at <node-name>]'],
        summary: 'store an attachment locally; with a draft, record it as pending (with --at, attach it to a node)',
        notes: [
          'bytes are stored under the config home (blobs/, content-addressed) and',
          'are uploaded by `practi push` — nothing goes to the hub here (fetching a',
          'URL is the one exception); the hub only accepts png/jpeg/webp/gif up to',
          '10MB per blob — other files are stored anyway and refused at push',
          '',
          'with a <draft> the entry is recorded in the draft\'s pending_blobs;',
          '--at <node-name> also appends it to that node\'s "attachments" (the name',
          'must match exactly one inline node of the draft)',
        ],
        options: {
          name: { type: 'string' as const },
          at: { type: 'string' as const },
        },
        optionNotes: {
          name: 'attachment name (default: the file\'s basename)',
          at: 'attach to the (unique) inline node with this name inside the draft',
        },
        positionals: { min: 1, max: 2 },
        run: (args) =>
          runBlobAdd({
            positional: args.positionals,
            name: args.values.name as string | undefined,
            at: args.values.at as string | undefined,
            dataDir: str(args.values['data-dir']),
          }),
      },
    ],
  },
  {
    name: 'gc',
    usage: ['gc [--apply]'],
    summary: 'free orphan blobs',
    notes: ['dry-run by default'],
    options: {
      apply: { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    run: (args) => runGc({ dir: str(args.values.dir), apply: args.values.apply === true }),
  },
  {
    name: 'web',
    usage: ['web [--port 4317] [--no-open]'],
    summary: 'browse practices in a local web UI',
    notes: ['a practice folder serves it; anywhere else serves the practices home'],
    options: {
      port: { type: 'string' as const },
      open: { type: 'boolean' as const, default: true },
      'no-open': { type: 'boolean' as const },
      dir: { type: 'string' as const },
    },
    run: (args) => {
      const port = args.values.port ? Number(args.values.port) : 4317;
      return runWeb({
        dir: str(args.values.dir),
        port: Number.isInteger(port) && port > 0 ? port : 4317,
        open: args.values['no-open'] !== true,
      });
    },
  },
];
