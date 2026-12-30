import { runDraftNew, runDraftEdit, runDraftPull, runDraftLs } from '../../cmd/drafts.js';
import { runWip } from '../../cmd/wip.js';
import { runPush } from '../../cmd/push.js';
import { runShow } from '../../cmd/show.js';
import { runLog } from '../../cmd/log.js';
import { runLint } from '../../cmd/lint.js';
import { runSearch } from '../../cmd/search.js';
import { runBlobAdd } from '../../cmd/blob.js';
import { str, type CommandSpec } from '../command.js';

/**
 * 核心动词（practi 1.0，规格第 9 节的总表顺序）：实践住在 hub 的 <owner>/<name>，本地只有
 * 工作稿——new（起稿）→ pull（取一版下来）→ edit（任何编辑器改）→ lint（上传前自检）→
 * blob add（暂存附件）→ push（推回 hub）→ ls（断点续作面 / 查 hub 上的实践），以及只读
 * hub 的 show / log / search。顺序即 `practi --help` 的列出顺序（core 组在最前）。
 */
export const coreCommands: CommandSpec[] = [
  {
    name: 'new',
    usage: ['new <name> [--from <file|->] [--wip]'],
    summary: 'create a working draft (no network)',
    notes: [
      'the draft lives in the config home as drafts/<name>.json — a plain pop',
      "document plus a sidecar <name>.meta.json recording where it came from;",
      '--from seeds it from an existing JSON document ("-" reads stdin); the',
      'content is not validated — check the file first with practi lint <file>',
      '(read-only), or the draft with lint and push; in-document from wires are',
      'rewritten to "@<step name>"',
      '--wip starts it as work in progress: `wip: true` on the root practice',
      '(the skeleton is then a practice with a starter step) — a version pushed',
      'in this state stays out of search; finish it with practi wip off',
    ],
    options: {
      from: { type: 'string' as const },
      wip: { type: 'boolean' as const },
    },
    optionNotes: {
      from: 'seed the draft from a JSON document file ("-" reads stdin); not validated, in-document from wires become "@<step name>" — practi lint <file> checks it first, read-only',
      wip: 'mark the draft unfinished — `wip: true` on the root practice (the document must be a practice with at least one step)',
    },
    run: (args) =>
      runDraftNew({
        positional: args.positionals,
        from: args.values.from as string | undefined,
        wip: args.values.wip === true,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'pull',
    usage: [
      'pull <owner>/<name>[@branch] [draft] [--rev <hash|vN>]',
      'pull anonymous/<name>/<seq> [draft] [--rev <hash|vN>]',
      'pull <hash> [draft]',
      'pull <name> [draft]   (one of your own)',
    ],
    summary: 'pull one revision of a pop document from the hub into a working draft',
    notes: [
      'fetches a single document (not a chain of revisions) and stores it as a',
      'draft in the config home, recording the source and the revision it was',
      'taken from (the base); push sends your edits back as a new revision on',
      'that base; a practice with no versions yet answers with a skeleton',
      'draft bound to it',
      '',
      'a full <hash> pulls any document by its content address (draft named',
      'after the first 8 hex characters); a bare <name> means one of your own',
      'practices; --rev picks v<N> on the branch or a specific hash (default:',
      'the branch head)',
      '',
      'the draft is written in authoring form: an input produced inside the',
      'document is wired "from": "@<step name>", so editing that step keeps the',
      'wire (a hash stays only where steps share a name)',
      '',
      'when a draft of that name already exists: unchanged content answers',
      '"unchanged", a moved-ahead head on the same source updates it, and a',
      'draft with changes of its own is refused — pull under a new name',
    ],
    options: {
      rev: { type: 'string' as const },
    },
    optionNotes: {
      rev: 'which revision to take: v<N> (by seq on the branch) or a full hash; default is the branch head',
    },
    positionals: { min: 1, max: 2 },
    run: (args) =>
      runDraftPull({
        positional: args.positionals,
        rev: args.values.rev as string | undefined,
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
    name: 'wip',
    usage: ['wip [on|off] [<draft>]'],
    summary: 'mark a working draft unfinished (wip), clear it, or report the current state',
    notes: [
      '`wip: true` on the draft\'s root practice is the author\'s own statement',
      'that the practice is not finished (POP 3.1.0): on sets it, off removes it,',
      'with neither, the current state is reported (the draft name and wip)',
      '',
      'a version pushed in this state is a real version — anyone with the link or',
      'the instance page reads it, but it stays out of search and discovery;',
      'finishing the practice is practi wip off and pushing again (the flag',
      'participates in the hash, so that is a new version); the root must be a',
      'practice with at least one step — a single action cannot be unfinished',
    ],
    positionals: { max: 2 },
    run: (args) =>
      runWip({
        positional: args.positionals,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'lint',
    usage: ['lint <draft|file> [--choose <node-hash>:<branch-hash>…]'],
    summary: 'check a draft or document file before pushing it',
    notes: [
      'a name of an existing draft, or the path of a JSON document;',
      'resolves {hash} child references against the hub (login required',
      'when the document carries them), validates the expanded tree, and',
      'prints the derived needs/gets lists; errors (E_*) exit 1, warnings',
      '(W_*) never block and are echoed to stderr; a draft also reports',
      'its stored-but-unattached blobs (W_BLOB_UNATTACHED)',
      '',
      'with a choice on the path the two lists stay empty until every choice',
      'is decided: choices_needed names what is missing, and --choose resolves',
      'a choice (POP 3.0.0, repeatable) so the lists are computed along the',
      'selected branches',
    ],
    options: {
      json: { type: 'boolean' as const },
      choose: { type: 'string' as const, multiple: true as const },
    },
    optionNotes: {
      choose: '<node-hash>:<branch-hash> — take this branch at that choice node (repeat for every undecided choice on the path)',
    },
    positionals: { min: 1, max: 1 },
    // --json 开关留着（兼容，不报错）；输出统一 JSON 后不再往下传
    run: (args) =>
      runLint({
        positional: args.positionals,
        choose: args.values.choose as string[] | undefined,
        dataDir: str(args.values['data-dir']),
      }),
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
          'URL is the one exception); the hub accepts png/jpeg/webp/gif up to 10MB',
          'per blob and UTF-8 text files up to 50000 characters — other files are',
          'stored anyway and refused at push',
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
    name: 'push',
    usage: ['push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--public] [--no-origin] [-m <msg>]'],
    summary: 'push a working draft to the hub (pending attachments first)',
    notes: [
      'runs the same preflight as lint, uploads the draft\'s pending attachments',
      '(blobs stored with `practi blob add`), then writes the document; without',
      '--to the draft goes back to where it was pulled from, or is created under',
      'your current signature (instance name = draft name, private — add --public',
      'to publish it right away, or later with `practi visibility <owner>/<name>',
      'public`); a draft pulled by hash needs --to',
      '',
      'pushing onto an existing practice declares what the draft is based on',
      '(--base, or the base recorded by pull): a base behind the branch head is',
      'refused locally with three ways out — pull into a fresh draft, push as a',
      'new practice, or start a new branch; changed nodes automatically carry',
      'origin (POP 3.0.0) unless --no-origin; --amend replaces the head revision,',
      '--force replaces this branch\'s history — a version another branch still',
      'reaches stays either way',
    ],
    options: {
      to: { type: 'string' as const },
      base: { type: 'string' as const },
      amend: { type: 'boolean' as const },
      force: { type: 'boolean' as const },
      public: { type: 'boolean' as const },
      'no-origin': { type: 'boolean' as const },
      message: { type: 'string' as const, short: 'm' },
    },
    optionNotes: {
      to: 'landing address <owner>/<name>[@branch] (anonymous/<name>/<seq> appends to an existing anonymous instance); a bare <name> means your own account — another owner must be one of your aliases or an organization you belong to; a new practice\'s first version goes to its default branch',
      base: 'the revision the draft is based on: v<N> (by seq on the branch) or a full hash (prefix OK)',
      amend: 'replace the head revision instead of appending (its message is reused unless -m); earlier versions and other branches stay',
      force: 'replace this branch\'s history with this one document; versions another branch still reaches stay',
      public: 'after the push lands, make the practice public if it is still private (already-public and anonymous practices are left alone); the hub reviews the head version before others can read its content',
      'no-origin': 'do not write origin even where the diff would (opt-out of POP 3.0.0 lineage)',
    },
    positionals: { min: 1, max: 1 },
    run: (args) =>
      runPush({
        positional: args.positionals,
        to: args.values.to as string | undefined,
        base: args.values.base as string | undefined,
        amend: args.values.amend === true,
        force: args.values.force === true,
        public: args.values.public === true,
        noOrigin: args.values['no-origin'] === true,
        message: args.values.message as string | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'ls',
    usage: ['ls [<owner>] [--shared]'],
    summary: 'your working drafts, or the practices of an account on the hub',
    notes: [
      'without arguments: your working drafts — name, path, where it came from,',
      'the base revision, whether the file changed since that base and whether',
      'it was pushed (the resume surface for an agent)',
      '',
      'ls me lists your instances on the hub (private ones included);',
      'ls <owner> lists that account\'s public practices (an organization\'s when',
      'the name is no account and you are logged in); --shared lists the',
      'instances you collaborate on',
    ],
    options: {
      json: { type: 'boolean' as const },
      shared: { type: 'boolean' as const },
    },
    positionals: { max: 1 },
    // --json 开关留着（兼容，不报错）；输出统一 JSON 后不再往下传
    run: (args) =>
      runDraftLs({
        dataDir: str(args.values['data-dir']),
        shared: args.values.shared === true,
        positional: args.positionals,
      }),
  },
  {
    name: 'show',
    usage: [
      'show <owner>/<name>[@branch] [--rev <hash|vN>] [--doc] [--choose <node-hash>:<branch-hash>…]',
      'show anonymous/<name>/<seq> …',
      'show <hash> [--doc] [--choose …]',
      'show <name>   (one of your own)',
    ],
    summary: 'inspect a revision on the hub (the standard view, or the document with --doc)',
    notes: [
      'the ref is a hub address, an anonymous three-part address, a full',
      'document hash (sha256: prefix optional), or a bare <name> of your own;',
      '(default = the branch head; vN = the Nth revision; --doc prints the',
      'document JSON and hints the --base for the next push)',
      '',
      '--choose resolves a choice node (POP 3.0.0, repeatable): the derived',
      '*what you need / what you get* lists are computed along the selected',
      'branches; while any choice on the path is undecided the two lists are',
      'absent and choicesNeeded names what is missing (hash prefixes ≥4 hex OK)',
      '',
      'the top-level `outcomes` gives two counts side by side (useful,',
      'not_useful) and `mine` — your own outcome or null; --doc does not',
      'carry it',
    ],
    options: {
      json: { type: 'boolean' as const },
      doc: { type: 'boolean' as const },
      rev: { type: 'string' as const },
      choose: { type: 'string' as const, multiple: true as const },
    },
    optionNotes: {
      choose: '<node-hash>:<branch-hash> — take this branch at that choice node (repeat for every undecided choice on the path)',
    },
    positionals: { min: 1 },
    // --json 开关留在选项袋里（兼容，不报错）；输出统一 JSON 后不再往下传
    run: (args) =>
      runShow({
        hash: args.positionals[0]!,
        doc: args.values.doc === true,
        rev: args.values.rev as string | undefined,
        choose: args.values.choose as string[] | undefined,
        dataDir: str(args.values['data-dir']),
      }),
  },
  {
    name: 'log',
    usage: [
      'log <owner>/<name>[@branch] [--limit N]',
      'log anonymous/<name>/<seq> [--limit N]',
      'log <name> [--limit N]   (one of your own)',
    ],
    summary: 'the revision history of a practice on the hub (tip first)',
    notes: ['rows carry seq, hashes, message, created_at and review status'],
    options: {
      limit: { type: 'string' as const },
      json: { type: 'boolean' as const },
    },
    run: (args) => {
      const logLimit = args.values.limit ? Number(args.values.limit) : undefined;
      // --json 开关留在选项袋里（兼容，不报错）；输出统一 JSON 后不再往下传
      return runLog({
        limit: logLimit !== undefined && Number.isInteger(logLimit) && logLimit > 0 ? logLimit : undefined,
        ref: args.positionals[0],
        dataDir: str(args.values['data-dir']),
      });
    },
  },
  {
    name: 'search',
    usage: ['search [query...] [--limit N]', 'search --node <query...> [--limit N]'],
    summary: 'search the hub — practices (public plus yours), or steps with --node',
    notes: [
      'no query = browse the newest public practices;',
      '--node searches the hub for steps (nodes) that are publicly readable, each',
      'with its hash, review state, how many independent pushers include it verbatim,',
      'how many declared origins it carries and the practice it comes from;',
      'each --node row also carries the outcome counts under `outcomes`',
      'a multi-word query is ANDed word by word; when nothing matches all',
      "of them, term_hits gives each word's own hit count",
      'a query is required',
    ],
    options: {
      limit: { type: 'string' as const },
      json: { type: 'boolean' as const },
      node: { type: 'boolean' as const },
    },
    run: (args) => {
      const limit = args.values.limit ? Number(args.values.limit) : 20;
      // --json 开关留在选项袋里（兼容，不报错）；输出统一 JSON 后不再往下传
      return runSearch({
        positional: args.positionals,
        limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20,
        node: args.values.node === true,
        dataDir: str(args.values['data-dir']),
      });
    },
  },
];
