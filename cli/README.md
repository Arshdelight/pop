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

## Output: one JSON value on stdout

Every command prints **exactly one JSON value** on stdout (two-space indent, trailing newline; an array counts as one value) — no banners, no tables. Hints for humans (quality hints, `next:` guidance, "opened … in the browser") go to **stderr**. Committing a revision answers, for example:

```json
{
  "practice": "tea",
  "branch": "main",
  "action": "commit",
  "seq": 2,
  "root_hash": "sha256:9e1c1c038ccfd6b1e2a3f19c64e81a8f5c99f46ba9f80e67b6a4c0d3f7f26c25",
  "message": "what changed"
}
```

Hashes are always full (`sha256:` + 64 hex). Consequences worth knowing about arrive in a `warnings` array on the same object; optional keys are simply absent when they have nothing to say. The `--json` flag that used to select JSON output is accepted everywhere but changes nothing — the output was already JSON, the flag is kept for compatibility.

On failure stdout still carries exactly one JSON value — the error object:

```json
{
  "error": {
    "code": "E_SCOPE",
    "status": 403,
    "message": "hub returned HTTP 403 (E_SCOPE) — …",
    "hint": "this credential has no practice:delete — sign in again with:\n  practi login --scopes \"practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write org:manage\""
  }
}
```

`hint` is the next command to run; `usage` repeats the correct command line on usage errors; `details` lists per-item causes (e.g. `show` with missing references). Exit codes:

| Code | When |
|---|---|
| 0 | success — including `--help`, `version`, `lint` with hints (lint is a to-do list, not a gate) and `gc` without `--apply` |
| 1 | the hub refuses (anything but 401/403) or fails, its reply is unreadable, the network is down, a local check refuses, the object does not exist, anything unexpected |
| 2 | not signed in, or the credential is dead (rejected by the hub, refresh refused, identity issued by another hub) |
| 3 | not allowed (hub 403, or a local pre-check finds the credential lacks a dangerous scope) |
| 64 | usage error (unknown command, bad argument, missing required one); **a missing `--yes` counts too** |

Common `error.code` values: `E_USAGE` (64), `E_NOT_LOGGED_IN` (2), `E_SCOPE` (3), hub codes pass through unchanged (`E_HEAD_MOVED`, `E_DUPLICATE`, … — exit 1, or 2/3 for 401/403), `E_HUB_ERROR` / `E_HUB_UNREACHABLE` / `E_HUB_UNSUPPORTED` (1), SDK codes (`E_SCHEMA`, `E_PARSE`, `E_BLOB_MISSING`, … — 1), `E_CLONE_INCOMPLETE`, `E_LOCAL`, `E_UPDATE_FAILED`, `E_INTERNAL` (1). The shape of every command's output is contracted in [`docs/output-contract.md`](docs/output-contract.md).

Four exceptions keep non-JSON stdout: `--help` / `help`, `spec`, `web`'s startup lines, and `export` without `-o` (it prints the document itself, which is one JSON value). `practi api` is the flip side: a 2xx response body is passed through **byte-for-byte**, whatever it is.

## Identities, login and scopes

Credentials are stored **per account** in the config home (default `~/.practi`): `accounts/<name>.json` holds each account's OAuth credentials or access key, `accounts/current.json` marks the current identity, and `practi.client.json` keeps the registered OAuth client (reused across logins). Practices themselves are plain folders wherever you keep your documents. One command uses one identity, by priority: `PRACTI_TOKEN` (env) > `--as <account>` > the current identity > the only stored identity. Old single-file credentials keep working and are migrated into this layout on the next login; access keys (from retired sub-accounts) are no longer accepted — stored AK identities error with a re-login hint. When several identities exist and none is current, the error lists the stored accounts and `hint` says `practi --as <account> <command>`.

```bash
practi login        # OAuth sign-in (PKCE, browser consent); stores credentials under the
                    # account name and makes it the current identity
practi logout       # revoke and drop one stored identity (the current one unless --as)
practi me           # version, config home, hub and the signed-in identity (JSON)
```

`practi login` answers with the stored identity:

```json
{
  "username": "liz",
  "hub": "https://practihub.com",
  "scopes": ["practice:read", "practice:write", "notification:read", "ticket:read", "ticket:write", "profile:write", "org:manage"],
  "identity_file": "/home/liz/.practi/accounts/liz.json"
}
```

`practi login` asks for the **non-dangerous scopes by default**; the dangerous one is never granted implicitly — request it explicitly with `--scopes` (wording as on the hub's consent page):

| Scope | Grants |
|---|---|
| `practice:read` | read your practices |
| `practice:write` | write your practices (create, revisions, branches, publish) |
| `practice:delete` | **dangerous** — delete your practices (irreversible); only with an explicit `--scopes` |
| `notification:read` | read your notifications |
| `ticket:read` | read your tickets |
| `ticket:write` | submit feedback and reports, reply to tickets |
| `profile:write` | edit your profile and avatar |
| `org:manage` | manage the organizations you administer (invites, roles, rename, profile, publish permissions); transfers and dissolutions stay web-only |

A token that lacks a scope gets hub `403 E_SCOPE` (exit 3), and `error.hint` carries the complete re-login command — your current scopes kept, the missing one added.

## Local testing

Hub commands connect to practihub.com. To run them against a local dev hub instead, set `PRACTI_HUB_URL` (local testing only; it must be an https origin — plain http is accepted only for `localhost` / `127.0.0.1`). Connections to loopback addresses always go direct, never through a system proxy (a local proxy forwarding plain HTTP tends to drop DELETE bodies).

## Commands

```bash
birth · edit · sync (run inside a practice folder unless noted)
  practi new <name> [--base <file.json>] [-m <msg>]  birth a practice folder in cwd;
                                   --base seeds the first revision from a pop document
  practi commit [-m <msg>] [--amend] [--no-origin]
                                   snapshot the working file as a new revision
                                   (nothing to commit when it matches the head — the
                                   result then says "action": "none"; --amend replaces
                                   the head instead; with an <owner>/<name> address it
                                   goes straight to the hub; changed nodes carry origin
                                   — POP 3.0.0 lineage, matched when the name is unique
                                   in the parent revision; wiring-only changes stay
                                   anonymous — unless --no-origin)
  practi export <hash> [-o <file>]       write any revision back out as a document
  practi push [--force]            sync to the hub (first push creates the instance there;
                                   --org <org> lands that first push under an organization)
  practi pull                      fetch missing revisions, fast-forward, update the
                                   working file (refuses when it has uncommitted changes)
  practi clone <owner>/<name>[@branch] [--dir <path>]
                                   clone a hub practice into a local folder (full chain);
                                   just <name> = one of your own

history
  practi log [--branch <b>] [--limit N] [--json]   commits, tip first
  practi branch [name] [-d <name>] [--from <hash>]   list / create / delete (`current` names
                                   the branch you are on)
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
                                   [--mirror on|off] [--issues on|off] [--alias <name|"">]
                                   update instance metadata (--description "" clears);
                                   a fork can mirror its upstream, any instance's
                                   discussions can be switched off or on; --alias moves
                                   it under an alias ("" = back to the main name)
  practi commit <owner>/<name>[@branch] --file <path|-> [-m <msg>]
                                   [--base <hash|vN>] [--amend] [--force] [--no-origin]
                                   commit a document file straight to the hub, no local
                                   folder: appended on top of the branch head (--base
                                   pins the parent, checked before anything is sent);
                                   --amend replaces the head revision (older ones stay);
                                   --force replaces the chain with this one document
                                   (earlier versions become unreachable); changed nodes
                                   carry origin (POP 3.0.0 lineage, diffed against the
                                   parent revision) unless --no-origin
  practi new <name> --file <path|-> [-m <msg>] [--org <org>]
                                   create the instance on the hub (private) and land the
                                   first revision — no local folder is born (name taken?
                                   add to it with commit --file instead); --org creates
                                   it under an organization (members only)
  practi blob add <owner>/<name> <file-or-url> [--name <name>]
                                   upload attachment bytes straight to the hub and print
                                   the ready-to-paste entry (no local pool touched)
  practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--org <org>] [--clone [--dir <path>]]
                                   fork a public practice into your account (a copy of
                                   its public versions you can edit); --private keeps the
                                   copy private, --mirror makes it follow the upstream's
                                   public versions instead, --clone also brings it down
                                   as a local folder, --org puts the copy under an
                                   organization (members only)
  practi source <hash> [--json]    which practice first registered this content on
                                   the hub (provenance; a full hash — bare 64-hex
                                   is fine, prefixes are not)
  practi outdated [<owner>/<name>[@branch] | <hash>] [--choose <node-hash>:<branch-hash>…]
                                   find the leaves whose original authors published
                                   newer versions (lineage check, batches of 50): each
                                   update row says which leaf moved, in which direction
                                   (children = a verbatim reuse has a newer version,
                                   siblings = a rewritten leaf's origin got a newer
                                   child), the latest hash and whether the derived
                                   needs/gets lists are word-for-word equal
                                   (interface_compatible — a hint, not a gate; absent,
                                   with choices_needed, while a choice in the new
                                   version is undecided). Apply: fetch the new bytes,
                                   replace the leaf verbatim, commit (origin is written
                                   automatically), push

inside a practice folder
  practi show <hash> [--json] [--doc] [--choose <node-hash>:<branch-hash>…]
                                   inspect one revision node (hash prefix OK);
                                   --choose resolves a choice node (POP 3.0.0,
                                   repeatable): the derived needs/gets lists are then
                                   computed along the selected branches, and while any
                                   choice is undecided they are absent with
                                   choicesNeeded naming what is missing
  practi search [query...] [--limit N] [--json] [--notes]
                                   search this practice's revisions (BM25, title-first,
                                   multi-word AND across fields, field: scoping, hash
                                   prefixes, labeled partial-match tier; --notes includes
                                   local notes)
  practi similar <hash> [--limit N] [--json]
                                   content neighbours within this practice (literal bigram
                                   similarity — a paraphrase will not surface)
  practi lint                   quality hints on the current branch head (read-only, always
                                   exits 0 — a to-do list, not a gate)
  practi note add <node> -m "<text>" [--json]
                                pin a learning/reproduction note to a node hash
  practi note list [hash] [--json]
                                list notes — a flat JSON list (.practi/notes.json,
                                never uploaded; the notes sidebar in `practi web`
                                writes the same file)
  practi note edit <note-id> -m "<new text>" [--json]
                                change a note's text
  practi note delete <note-id>  delete a note
  practi blob add <file-or-url> [--name <name>]   store attachment bytes (.practi/blobs/)
  practi gc [--apply]           free orphan blobs (dry-run by default)
  practi web [--port 4317] [--no-open]
                                browse practices locally: inside a practice folder it serves
                                the commit chain, branches, and the per-revision reader
                                (wizard / standard view / tree); anywhere else it serves
                                the practices home (default ~/.practi/practices) as a
                                directory page — click through to the reader

anywhere
  practi login [--scopes <a b …>] [--no-open]
                                OAuth sign-in (PKCE, browser consent); credentials are
                                stored per account and the login becomes the current
                                identity; the six non-dangerous scopes are asked for by
                                default, only `practice:delete` must be requested
                                explicitly; --no-open prints the
                                authorization URL to stderr (one JSON line) instead of
                                opening a browser
  practi logout                 revoke and drop one stored identity (the current one
                                unless --as)
  practi me                     show version, config home, hub and the signed-in identity
  practi api [GET|POST|PUT|PATCH|DELETE|HEAD] <path> [-f key=value] [-H name:value] [--input <file|->]
                                call any hub endpoint without a dedicated command; the
                                response body is printed as received; <path> starts with
                                "/" — the credential only ever goes to the hub, full URLs
                                are rejected
  practi account rename <new-name> [--code <code>]
                                rename your own account;
                                without --code it only sends an SMS code to the main
                                account's phone; credentials keep working after the
                                rename and old addresses (old account / practice names)
                                keep resolving until someone registers the old name
                                (then 404 — clone affected workspaces again); a clone
                                of an old address records the new name from the start
                                (with a one-line note), and folders created before the
                                rename heal on their next push or pull — they then
                                record the new name, and outputs and requests use it;
                                until then display commands still show the old name
  practi account set [--bio <text>] [--display-name <name>]
                                edit the signed-in account's profile — bio (up to 100
                                characters) and display name (up to 30: Chinese
                                characters, letters, digits, "_"); give at least one,
                                an empty string clears the field (needs the
                                profile:write scope; an access key carries all scopes)
  practi account avatar <file>  upload a profile picture (png, jpeg, webp or gif,
                                up to 5 MB) for the signed-in account — the hub
                                crops it to a square and reviews it (needs
                                profile:write)
  practi account list           the identities stored on this machine (accounts/),
                                with the current one marked — pure local, works
                                without a login
  practi account use <name>     make a stored identity the current one (later
                                commands run as it unless --as); the name is
                                case-insensitive
  practi alias list
  practi alias create <name>
  practi alias rename <old> <new>
  practi alias set <name> [--permissions <comma-list|none>] [--bio <text>]
  practi alias avatar <name> <file>|--remove
  practi alias delete <name> [--code <code>] [--delete-content]
  practi alias use <name>
                                manage the signing names (aliases) your account
                                publishes under; set changes what the alias may
                                publish (public, anonymous — or none) and sets its
                                profile bio (up to 100 characters, "" clears),
                                avatar uploads or removes the alias's own picture
                                (unset, it falls back to the main account's), delete
                                verifies by the SMS code sent to your phone (without
                                --code it only sends one) and reverts the alias's
                                content to the main account name (--delete-content
                                removes it instead), use records the default
                                signature this machine signs with (purely local)
  practi sub-account <list|create|rotate-ak|revoke|set-cap|delete>
                                RETIRED — sub-accounts no longer exist; signing names
                                are `practi alias …`, credentials come from
                                `practi login` (any invocation exits 64 with E_RETIRED)
  practi ls [--remote [<owner>]] [--shared] [--json]
                                cross-practice overview from the practices home
                                (branch / head / revisions / unpushed per practice);
                                --remote lists your practices on the hub instead, marking
                                forks and mirrors; --remote <owner> lists another
                                account's public practices — or, when the name is no
                                account and you are signed in, an organization's
                                practices; --shared lists the instances you
                                collaborate on
  practi search --remote [query...] [--limit N] [--json]
                                practices on the hub — public ones (hub ranking) plus
                                yours by name/description; no query = browse the newest
                                public. The public part works without a login
  practi search --remote --node <query...> [--limit N] [--json]
                                search the hub's publicly readable steps (nodes): each row
                                carries the node hash, its review state, how many
                                independent pushers include it verbatim (author_ref_count,
                                POP 3.0.0), how many declared origins it carries
                                (origin_count), and the practice it comes from
  practi collection ls [<owner>] [--json]
                                your collections on the hub, or another
                                account's public ones
  practi collection new <name> [--description <text>] [--public] [--org <org>]
                                create a collection (private unless --public; names
                                may be Chinese); --org creates it under an
                                organization (members only)
  practi collection show <[owner/]name> [--json]
                                a collection and its items, in order
  practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous] [--alias <name|"">]
                                rename, re-describe, switch visibility, move under an
                                alias ("" = back to the main account name)
  practi collection delete <[owner/]name> --yes
                                delete the collection — its practices stay (--dry-run
                                prints what would be deleted without touching the hub)
  practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror]
                                collect a practice; --fork / --mirror collect a fork
                                (a mirror) of it into your account
  practi collection remove <[owner/]collection> <[owner/]practice|#N>
  practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>
                                remove an item / move it to position N (#N = the item's
                                number in `collection show`)
  practi notifications [-n <limit>] [--since YYYY-MM-DD|ISO] [--until YYYY-MM-DD|ISO] [--json]
                                mailbox from the hub (recent N, or a since/until range;
                                YYYY-MM-DD or ISO datetime)
  practi visibility <owner>/<name> public|private|anonymous
                                make the instance public, revert to private, or
                                hide your account behind the instance's anonymous
                                address (needs an approved head version); versions
                                not yet approved stay hidden from others until
                                they pass review
  practi appeal submit <owner>/<name> --root <hash> --reason <text> | list <owner>/<name>
                                file a review appeal for a rejected version / list your appeals
  practi org ls | show <org> | create <name> [--bio <text>] | instances <org>
  practi org members <org> | invite <org> <account> [--role member|admin]
  practi org withdraw <org> <id> --yes | role <org> <account> <member|admin>
  practi org remove <org> <account> --yes | leave <org> --yes
  practi org invitations [<org>] | accept <id> | reject <id>
  practi org rename <org> <new-name> | set <org> [--bio <text>] [--permissions public,anonymous|none]
                                manage your organizations: memberships, the roster,
                                invites (the invitee accepts with `practi org
                                accept`), roles; rename sends the new name (the old
                                /o/<org> address 307-redirects), set edits the bio
                                ("" clears) and the publish permissions (what the
                                organization may publish: public, anonymous — or
                                none; owner only); org transfer /
                                dissolve are WEB-ONLY — the command answers
                                E_WEB_ONLY with the page's address
                                (<hub>/o/<org>?tab=settings), an API token cannot
                                do them
  practi collaborator list <owner>/<name>
  practi collaborator invite <owner>/<name> <account> [--role viewer|editor]
  practi collaborator role <owner>/<name> <account> <viewer|editor>
  practi collaborator remove <owner>/<name> <account> --yes
  practi collaborator invitations | accept <id> | reject <id>
                                manage an instance's collaborators (viewers read and
                                discuss, editors also push and manage branches);
                                invites are accepted by the invitee
  practi transfer [<owner>/<name>] --to <org> --yes
                                move one of your personal practices under an
                                organization: the address becomes <org>/<name> and
                                the old one stops resolving (needs the
                                practice:delete scope; a matching local copy follows)
  practi delete <owner>/<name> --yes [--local <dir>]
                                permanently delete the hub instance and its revisions;
                                --local also removes that practice folder (--dry-run
                                prints what would be deleted without touching the hub)
  practi fix <file.json> [--dry-run]  migrate a POP 1.x document file to 2.0
  practi skill install [--dir <skills-dir>]
  practi skill update [--dir <skills-dir>]
  practi skill uninstall [--dir <skills-dir>]
  practi skill import <skill-dir>
  practi skill export <ref> [--dir <out-dir>]
                                manage the use-practi agent skill (install/update/
                                uninstall default dir: ~/.agents/skills; import replays
                                a `skill export` directory; export projects a revision
                                as an installable skill directory)
  practi spec                   print the bundled pop-spec.md (no network)
  practi update                 self-update via npm
                                (every command quietly checks the registry once per
                                10 min — cached, failures included; add
                                --checkversion to any command to force a re-check)
  practi version | --version    show CLI + pop-spec versions
  practi help [command]         show the command table, or one command's details
                                (every command also accepts --as <account> to act as
                                another stored identity, and --checkversion)
```

Retired with the pops registry (2026-10-20): `edit` `list` `remove` `claim` `unclaim` `publish` `fetch` `repair` `migrate` (`ls` returned 2026-11-18 with folder-model semantics: cross-practice overview) — each prints where it went. `init` / `config` retired 2026-11-27 into `practi me`. `remote` retired 2026-12-06 as a stub that only answers where practi points: practi connects to practihub.com only, `PRACTI_HUB_URL` is for local testing.

### Editing

Editing is replacing: content addressing means a commit produces a **new root hash**. You never call an editor through practi — the working file *is* the document, and `practi commit -m "..."` records it. Changed nodes automatically carry `origin` (POP 3.0.0): the commit diffs the working tree against the parent revision and writes the old node's hash plus the lineage that old node itself declared (accumulated transitively against the local pool, up to 32 hops) into every changed node whose name is **unique** in that revision and whose change is more than a re-pinned `from` — a `from` re-attached to the new producer is the tool's doing, not a rewrite (a practice node only when its own fields changed; renames, verbatim copies and wiring-only rewrites stay anonymous); accumulating rather than writing just the direct parent keeps the trail to the original upstream intact when several local edits go out as one push, since the intermediate revisions never reach the hub — `--no-origin` skips it, and a line on stderr says how many nodes got one (`origin skipped: base document unavailable` on a straight-to-hub commit whose parent document cannot be fetched or parsed); the working file is rewritten to match the head. `--amend` replaces the head instead of appending (message-only amend rewords). `practi history` rewrites the local chain freely (reword / squash / drop / reset); pushed chains diverge and need `practi push --force`, which rebuilds the hub side and drops unreachable revisions.

### Notes

`practi note` keeps local learning notes in the practice's `.practi/notes.json`, each pinned to a node hash — the pin is about *that version* and can never drift. Two write doors, one file: the CLI and the notes sidebar in `practi web`.

### Hub (practihub, optional)

A practice folder maps one-to-one onto a hub **instance** — a single-owner, GitHub-like home for one POP's revision chain with branches. `practi push` births the hub copy on first push; `practi clone <owner>/<name>` brings a full chain down as a folder. To find what to clone: `practi ls --remote` lists your practices on the hub, `practi search --remote [query]` browses or searches the public ones (plus your own), and `practi clone <name>` takes one of your own without the owner. To reuse a step rather than a whole practice, `practi search --remote --node <query>` searches publicly readable steps (nodes) across practices — each row names the node's hash, review state, how many **independent pushers** include it verbatim (`author_ref_count`, POP 3.0.0), how many declared origins it carries (`origin_count`) and the practice it comes from (practihub v0.2.61 or later). To find what moved upstream, `practi outdated` checks a practice's leaves against the hub's lineage index. Content addressing is untouched: the hub re-derives hashes server-side with the same SDK, and visibility follows the instance (PUBLIC chains readable by anyone, PRIVATE only by the owner). Whatever touches your account — and every clone — needs `practi login` (browsing and searching public practices is the one thing that works anonymously). Reading a revision, its history, or editing instance metadata (`show` / `log` / `set` with an `<owner>/<name>` address) works straight against the hub, no local folder involved. A **fork** is your copy of someone's public practice: `practi fork <owner>/<name>` puts it under your account (public like its upstream unless `--private`; `--clone` also brings it down as a folder). A fork with no versions of its own can **mirror** its upstream instead (`fork --mirror`, or `practi set <owner>/<name> --mirror on|off`): it then shows the upstream's public versions as they change and stores nothing of its own — the first version you commit into it turns mirroring off, and the command says so. Forks and mirrors start with discussions off; `practi set <owner>/<name> --issues on|off` switches them on any practice. A **collection** is an ordered list of practices you curate: `practi collection new <name>`, then `practi collection add <collection> <owner>/<name>` collects a practice as it is, or with `--fork` / `--mirror` collects a fork (a mirror) of it into your account so the content stays even if the original disappears. `practi collection show <collection>` lists the items with their numbers; `remove` and `move` take a practice's address or its `#N`. Reading a collection's items needs practihub v0.2.33 or later. To look around someone's corner of the hub, `practi ls --remote <owner>` and `practi collection ls <owner>` list an account's public practices and collections — no login needed (the latter needs practihub v0.2.34 or later). An **organization** (`/o/<name>`) can own practices and collections too: members (owner/admin/member) create into it with `--org <org>` on `push` (first push only), `new --file`, `fork` and `collection new` — the reply's `owner` is the organization's current name and `owner_kind` says `org`, and `clone`/`pull`/`push`/`set` work on an organization's instances by the same `<owner>/<name>` coordinates as accounts. Content under an organization carries no alias signature: `--org` conflicts with a non-main signature (`--alias`/`PRACTI_ALIAS` — usage error, nothing is sent). `practi ls --remote <org>` lists an organization's practices (login required — when the name is no account, the listing falls back to organizations), and `practi ls --shared` lists the instances you collaborate on (login required). The organization itself is managed with `practi org …`: `ls` (your memberships and roles), `show`, `create`, `instances`, `members`, `invite`/`withdraw` (invites are accepted by the invitee — `practi org invitations`, then `practi org accept <id>`), `role`, `remove`, `leave`. Renaming and settings work from the command line too: `practi org rename <org> <new-name>` renames the organization (the old `/o/<org>` address 307-redirects to the new name) and `practi org set <org> [--bio <text>] [--permissions public,anonymous|none]` edits the profile and the publish permissions (bio up to 200 characters, `""` clears; `--permissions` takes a comma list of what the organization may publish — `public` for real-name publishing, `anonymous` — or `none` to keep its content private; the whole set is replaced and only the organization's owner can change it) — a bearer token with the `org:manage` scope (granted by default) does them via the hub's API. What stays on the hub's web pages is exactly the ownership transfer and dissolution: `practi org transfer|dissolve` answer `E_WEB_ONLY` with the page's address (`<hub>/o/<org>?tab=settings`) because an API token cannot do them. An instance can also have **collaborators** — viewers read and discuss, editors also push and manage branches: `practi collaborator list|invite|role|remove <owner>/<name> …`, invites accepted by the invitee (`practi collaborator invitations` → `practi collaborator accept <id>`). A personal practice can move under an organization: `practi transfer [<owner>/<name>] --to <org> --yes` — the address becomes `<org>/<name>`, the old one stops resolving, and a matching local copy follows (needs the `practice:delete` scope).

### Aliases (signing names for agents)

An alias is one of your account's **signing names**: content can be published under an alias, so an agent's practices carry the alias — not your main name. An alias is not an account: it cannot log in and has no password, phone, quota or settings page. It can carry its **own bio and avatar** (`practi alias set --bio`, `practi alias avatar`); unset or removed, both fall back to the main account's profile. An account has up to 10 aliases by default, named like account names (1-20 characters of any language's letters and digits — Chinese included — plus combining marks, hyphens and underscores inside; protected names cannot be taken; since CLI 0.45.0 the rule comes from `@arshdelight/pop-sdk/names`, the same definition the hub enforces):

```bash
practi alias list            # your aliases, with publish permissions, bio/avatar and content counts
practi alias create my-agent
practi alias rename my-agent bot-2
practi alias set my-agent --permissions public,anonymous
                             # change what the alias may publish (comma list of public,
                             # anonymous — or none for private content only; whole set
                             # replaced); publishing that lacks the permission is refused
                             # by the hub with 403 E_PUBLISH_NOT_ALLOWED; --bio <text>
                             # sets the alias's own bio (≤100 characters, "" clears)
practi alias avatar my-agent avatar.png
                             # upload the alias's own picture (png, jpeg, webp or gif,
                             # up to 5 MB — the hub crops it to a square and reviews it);
                             # --remove drops it (falls back to the main account's avatar)
practi alias delete my-agent # two steps: the first run sends an SMS code to your phone,
                             # then rerun with --code <code> to delete; content reverts to
                             # the main account name (--delete-content removes it along
                             # with the alias); a name clash in the main namespace refuses
                             # the delete (409 E_ALIAS_COLLISION) — rename one side first
practi alias use my-agent    # record this machine's default signature ("" or the main
                             # account name clears it)
```

Which name content is signed under follows a three-level choice: the `--alias` flag > the `PRACTI_ALIAS` environment variable > the `practi alias use` record (empty = the main account name). The creation commands take `--alias`: `new --file`, `push` (first push), `fork`, `collection new`; `collection add --fork|--mirror` takes it too, but only to repeat the collection's own signature. Already-published content is re-signed after the fact — the same mechanism as going anonymous (`practi set <owner>/<name> --alias my-agent`, `--alias ""` back to the main name, `practi collection set <name> --alias …`); old addresses stop resolving once the signature moved, and agents that each need their own signature set `PRACTI_ALIAS` per agent.

`--alias <name>` creates the alias on the spot when the name is free — no separate `practi alias create` needed; a line on stderr says the alias was created. This holds only for a name written on the command: a stale `PRACTI_ALIAS` value or `practi alias use` record is never recreated (`E_ALIAS_NOT_FOUND`, and the message says which one supplied the name). When the alias cannot be created, the error code names the reason (`E_ALIAS_NAME_TAKEN`, `E_ALIAS_FORBIDDEN`, `E_ALIAS_PROTECTED`, `E_ALIAS_LIMIT`, `aliasAttemptLimit`, `rateLimited`, `E_SCOPE`, `E_HUB_UNSUPPORTED`), the message spells it out, and nothing is published — see `docs/output-contract.md`. `collection add --fork|--mirror` lands the fork under the collection's signature; `--alias` is accepted only when it matches that signature (`E_ALIAS_MISMATCH` otherwise).

Credentials and security, stated as they are: signing in is browser authorization only — access keys are retired (`sub-account` commands exit 64; `prak_…` tokens and stored AK identities exit 2 with a re-login hint). Every agent signed in this way carries the **account's full authority**: one compromised machine holds the whole account, and credential custody moves up to the human — a real difference from the sub-account era, not one to smooth over. Any credential can sign as any of the account's aliases — signing does not split authority. Forks see the main name and its aliases as the same person: a practice under your own namespace cannot be forked (`E_FORK_SELF` unchanged).

### Any endpoint: practi api

`practi api` is the door to hub endpoints that have no dedicated command — the CLI does not grow a wrapper for every route:

```bash
practi api GET /api/v1/instances/liz/tea
practi api POST /api/v1/feedback -f detail="…"
practi api POST /api/v1/… --input payload.json   # raw body from a file or stdin ("-")
```

`<path>` starts with `/` — full URLs are rejected, the credential only ever goes to the hub. `-f key=value` builds the query string (GET/HEAD) or a JSON body (other methods); values that look like numbers, booleans or JSON are parsed — quote a value to force a string (`-f phone="13800000000"`). `-H name:value` adds request headers; `authorization` and `host` cannot be overridden. The 2xx response body is printed exactly as received; non-2xx goes through the regular error object.

## License

MIT © 2026 arsh tech
