# practi

The `practi` command (formerly `pop` / `@arshdelight/pop-cli`): **practice folders with full local history** for POP (Protocol of Practice) documents, built on [@arshdelight/pop-sdk](https://www.npmjs.com/package/@arshdelight/pop-sdk). A practice is a self-contained folder you own — the pop is a plain JSON file you edit with any editor, and the history lives beside it like `.git`. Nothing leaves the machine except the syncs you ask for (`practi push` / `pull` / `clone` against [practihub](https://practihub.com)).

## A practice folder

```
green-tea/
  green-tea.json      the pop — a plain document, edit it with anything
  .practi/            the history (like .git):
    chain.json          commits {seq, root, parent, message} + branch pointers
    nodes/              every revision, content-addressed (hash = identity)
    blobs/              attachment bytes
```

The working file and the head usually match; when they don't, you have **uncommitted changes** — `practi commit` snapshots them as a new revision, `practi export <head>` discards them. History rewriting is local and git-style; `push` reconciles with the hub (divergence errors; `--force` overwrites and the hub drops unreachable objects).

## Install

```bash
npm install -g @arshdelight/practi
```

## Commands

```
birth · edit · sync (run inside a practice folder unless noted)
  practi new <name> [--base <file.json>] [-m <msg>]  birth a practice folder in cwd;
                                   --base seeds the first revision from a pop document
  practi commit [-m <msg>] [--amend]   snapshot the working file as a new revision
                                   (nothing to commit when it matches the head;
                                   --amend replaces the head instead; with an
                                   <owner>/<name> address it goes straight to the hub)
  practi export <hash> [-o <file>]       write any revision back out as a document
  practi push [--force]            sync to the hub (first push creates the instance there)
  practi pull                      fetch missing revisions, fast-forward, update the
                                   working file (refuses when it has uncommitted changes)
  practi clone <owner>/<name>[@branch] [--dir <path>]
                                   clone a hub practice into a local folder (full chain);
                                   just <name> = one of your own

history
  practi log [--branch <b>] [--limit N] [--json]   commits, tip first
  practi branch [name] [-d <name>] [--from <hash>]   list (* = current) / create / delete
  practi switch <branch>           switch branches; the working file follows the head
                                   (refuses when dirty — commit first)
  practi merge <branch>            fast-forward, else a pointer move (same-tree commits
                                   are identical — POP §9.1: one row per root)
  practi history reword <seq> -m <msg> | squash <seq> | drop <seq> | reset <seq>
                                   rewrite the local chain; the working file is left as
                                   is (git reset semantics) — keep it with a commit or
                                   discard it with export

straight from the hub (an address — <owner>/<name>[@branch] — needs no local folder)
  practi show <owner>/<name>[@branch] [--rev <hash|vN>] [--json] [--doc]
                                   inspect a hub revision: default the branch head,
                                   vN = the Nth revision; --doc prints the document
                                   JSON and hints the --base for the next commit
  practi log <owner>/<name>[@branch] [--limit N] [--json]
                                   the hub revision history, tip first (dated)
  practi set <owner>/<name> [--name <n>] [--description <text>] [--refines <hash>]
                                   [--mirror on|off] [--issues on|off]
                                   update instance metadata (--description "" clears);
                                   a fork can mirror its upstream, any instance's
                                   discussions can be switched off or on
  practi commit <owner>/<name>[@branch] --file <path|-> [-m <msg>]
                                   [--base <hash|vN>] [--amend] [--force]
                                   commit a document file straight to the hub, no local
                                   folder: appended on top of the branch head (--base
                                   pins the parent, checked before anything is sent);
                                   --amend replaces the head revision (older ones stay);
                                   --force replaces the chain with this one document
                                   (earlier versions become unreachable)
  practi new <name> --file <path|-> [-m <msg>]
                                   create the instance on the hub (private) and land the
                                   first revision — no local folder is born (name taken?
                                   add to it with commit --file instead)
  practi blob add <owner>/<name> <file-or-url> [--name <name>]
                                   upload attachment bytes straight to the hub and print
                                   the ready-to-paste entry (no local pool touched)
  practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone [--dir <path>]]
                                   fork a public practice into your account (a copy of
                                   its public versions you can edit); --private keeps the
                                   copy private, --mirror makes it follow the upstream's
                                   public versions instead, --clone also brings it down
                                   as a local folder

inside a practice folder
  practi show <hash> [--json] [--doc]   inspect one revision node (hash prefix OK)
  practi search [query...] [--json]     search this practice's revisions (BM25, title-first,
                                   multi-word AND across fields, field: scoping, hash
                                   prefixes, labeled partial-match tier; --notes includes
                                   local notes)
  practi similar <hash>         content neighbours within this practice (literal bigram
                                   similarity — a paraphrase will not surface)
  practi lint                   quality hints on the current branch head (read-only, always
                                   exits 0 — a to-do list, not a gate)
  practi note add|list|edit|delete   learning notes pinned to node hashes (.practi/notes.json,
                                   never uploaded; the notes sidebar in `practi web` writes
                                   the same file)
  practi blob add <file-or-url> [--name <name>]   store attachment bytes (.practi/blobs/)
  practi gc [--apply]           free orphan blobs (dry-run by default)
  practi web [--port 4317]      browse practices locally: inside a practice folder it serves
                                   the commit chain, branches, and the per-revision reader
                                   (wizard / standard view / tree); anywhere else it serves
                                   the practices home (default ~/.practi/practices) as a
                                   directory page — click through to the reader

anywhere
  practi remote set <url> | remove    point at another hub (default: https://practihub.com;
                                   remove falls back to it)
  practi login [--no-open] [--reauth]   OAuth sign-in (PKCE, browser consent); logout revokes
  practi me                     show the signed-in account, config home and remote
  practi ls [--remote [<owner>]] [--json]
                                cross-practice overview from the practices home
                                (branch / head / revisions / unpushed per practice);
                                --remote lists your practices on the hub instead, marking
                                forks and mirrors; --remote <owner> lists another
                                account's public practices
  practi search --remote [query...] [--limit N] [--json]
                                practices on the hub — public ones (hub ranking) plus
                                yours by name/description; no query = browse the newest
                                public. The public part works without a login
  practi collection ls [<owner>] [--json]
                                your collections on the hub, or another
                                account's public ones
  practi collection new <name> [--description <text>] [--public]
                                create a collection (private unless --public; names
                                may be Chinese)
  practi collection show <[owner/]name> [--json]
                                a collection and its items, in order
  practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private]
                                rename, re-describe, switch visibility
  practi collection delete <[owner/]name> --yes
                                delete the collection — its practices stay
  practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror]
                                collect a practice; --fork / --mirror collect a fork
                                (a mirror) of it into your account
  practi collection remove <[owner/]collection> <[owner/]practice|#N>
  practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>
                                remove an item / move it to position N (#N = the item's
                                number in `collection show`)
  practi stack ls [--open|--closed] [--json]
                                your learning stacks — private notebooks of what you are
                                learning and practising (needs practihub v0.2.40 or later)
  practi stack new <name>       start a stack (creating a closed name reopens it)
  practi stack record <stack> [<file>|--file <path>|-] [--image <path>]...
                                append an entry — body from a file or stdin; --image
                                uploads images as the entry's attachments (an entry
                                may be images only; images need practihub v0.2.42+)
  practi stack show <stack> [--json]
                                the whole stack, entries in order (#N numbers)
  practi stack edit <stack> #N [<file>|--file <path>|-] [--image <path>]... [--clear-images]
                                rewrite one entry (#N = its number in `stack show`);
                                --image adds images, --clear-images drops them
  practi stack rm-entry <stack> #N
                                delete one entry
  practi stack close <stack> | practi stack reopen <stack>
                                close a stack you are done with / reopen it later
  practi stack rm <stack> --yes
                                delete the stack and its entries (attachments freed)
  practi notifications [-n N] [--since D] [--until D] [--json]
                                mailbox from the hub (recent N, or a since/until range;
                                YYYY-MM-DD or ISO datetime)
  practi visibility <owner>/<name> public|private
                                make the instance public, or revert to private;
                                versions not yet approved stay hidden from
                                others until they pass review
  practi appeal submit <owner>/<name> --root <hash> --reason <text> | list <owner>/<name>
                                file a review appeal for a rejected version / list your appeals
  practi delete <owner>/<name> --yes [--local <dir>]
                                permanently delete the hub instance and its revisions;
                                --local also removes that practice folder
  practi fix <file.json> [--dry-run]  migrate a POP 1.x document file to 2.0
  practi skill install | update | uninstall | import <dir> | export <ref>
  practi spec                   print the bundled pop-spec.md (no network)
  practi update                 self-update via npm
                                (every command quietly checks the registry once per
                                10 min — cached, failures included; add
                                --checkversion to any command to force a re-check)
  practi version | --version    show CLI + pop-spec versions
```

Retired with the pops registry (2026-10-20): `edit` `list` `remove` `claim` `unclaim` `publish` `fetch` `repair` `migrate` (`ls` returned 2026-11-18 with folder-model semantics: cross-practice overview) — each prints where it went. `init` / `config` retired 2026-11-27 into `practi me`: hub commands default to practihub.com and the config home builds itself on login. The config home (`~/.practi`) only holds `practi.json` (remote), `practi.auth.json` (credentials) and `practi.client.json` (the registered OAuth client, reused across logins); practices are plain folders wherever you keep your documents.

### Editing

Editing is replacing: content addressing means a commit produces a **new root hash**. You never call an editor through practi — the working file *is* the document, and `practi commit -m "..."` records it. `--amend` replaces the head instead of appending (message-only amend rewords). `practi history` rewrites the local chain freely (reword / squash / drop / reset); pushed chains diverge and need `practi push --force`, which rebuilds the hub side and drops unreachable revisions.

### Notes

`practi note` keeps local learning notes in the practice's `.practi/notes.json`, each pinned to a node hash — the pin is about *that version* and can never drift. Two write doors, one file: the CLI and the notes sidebar in `practi web`.

### Hub (practihub, optional)

A practice folder maps one-to-one onto a hub **instance** — a single-owner, GitHub-like home for one POP's revision chain with branches. `practi push` births the hub copy on first push; `practi clone <owner>/<name>` brings a full chain down as a folder. To find what to clone: `practi ls --remote` lists your practices on the hub, `practi search --remote [query]` browses or searches the public ones (plus your own), and `practi clone <name>` takes one of your own without the owner. Content addressing is untouched: the hub re-derives hashes server-side with the same SDK, and visibility follows the instance (PUBLIC chains readable by anyone, PRIVATE only by the owner). Hub commands default to practihub.com — `practi remote set` is only for pointing at another hub; whatever touches your account — and every clone — also needs `practi login` (browsing and searching public practices is the one thing that works anonymously). Reading a revision, its history, or editing instance metadata (`show` / `log` / `set` with an `<owner>/<name>` address) works straight against the hub, no local folder involved. A **fork** is your copy of someone's public practice: `practi fork <owner>/<name>` puts it under your account (public like its upstream unless `--private`; `--clone` also brings it down as a folder). A fork with no versions of its own can **mirror** its upstream instead (`fork --mirror`, or `practi set <owner>/<name> --mirror on|off`): it then shows the upstream's public versions as they change and stores nothing of its own — the first version you commit into it turns mirroring off, and the command says so. Forks and mirrors start with discussions off; `practi set <owner>/<name> --issues on|off` switches them on any practice. A **collection** is an ordered list of practices you curate: `practi collection new <name>`, then `practi collection add <collection> <owner>/<name>` collects a practice as it is, or with `--fork` / `--mirror` collects a fork (a mirror) of it into your account so the content stays even if the original disappears. `practi collection show <collection>` lists the items with their numbers; `remove` and `move` take a practice's address or its `#N`. Reading a collection's items needs practihub v0.2.33 or later. To look around someone's corner of the hub, `practi ls --remote <owner>` and `practi collection ls <owner>` list an account's public practices and collections — no login needed (the latter needs practihub v0.2.34 or later).

### Learning stacks

A **learning stack** is a completely private notebook on the hub for recording how you learn and practise a topic, jotted down as it happens (needs practihub v0.2.40 or later). Nothing in a stack is reviewed, searchable, or visible to anyone else — it is the seedbed that practices grow out of: `practi stack new <name>` starts one, `practi stack record <stack> [<file>|--file <path>|-] [--image <path>]...` appends an entry (body from a file or stdin; each `--image` uploads the picture — png/jpeg/webp/gif, ≤10MB — as one of the entry's attachments, stored apart from the body; needs practihub v0.2.42 or later; an entry may be images only), `practi stack show <stack>` reads the full picture back, and `edit` / `rm-entry` / `close` / `reopen` / `rm` keep it tidy (entries are numbered `#N`; numbers are never reused). When a recorded route has proved itself, turn its entries into a practice — write the POP following the skill's "From a session to a practice", then `practi new` / `commit` / `push` or improve an existing instance — and `practi stack close <stack>` when the topic is done. Limits: an entry holds at most 32KB of UTF-8; attachments draw from a 1GB per-user storage quota (`E_STORAGE_QUOTA` reports what is used); 100 stack creations and 300 records a day.

## License

MIT © 2026 arsh tech
