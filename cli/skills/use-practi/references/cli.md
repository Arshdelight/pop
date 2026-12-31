# practi CLI reference

The complete hub command surface, loaded on demand from the use-practi skill. The essentials live in SKILL.md. Every command prints exactly one JSON value on stdout, takes `--help`, and fails with the usual error object.

## Refs, names and hashes

- A **ref** is any of: `<owner>/<name>[@branch]`, the anonymous address `anonymous/<name>/<seq>`, a full hash `sha256:<64 hex>` (the `sha256:` prefix may be omitted on the command line — the CLI adds it back), or a bare `<name>` meaning one of your own instances (`fork` excepted — it copies someone else's practice, so it wants the full address).
- Instance, branch and draft names are 1–40 code points: a letter or digit first, letters, digits, combining marks, hyphens and underscores inside. So a 64-hex string is never mistaken for a name.
- An instance's `<name>` is written in the practice's language, as a short phrase taken from its title: `happy/组卷网抓题` for a Chinese practice, `liz/pan-seared-steak` for an English one (kebab-case), product names as they are spelled (`happy/Godot像素角色`). It is an address readers type and paste — keep it recognizable and permanent: no version, date, author or client in it, and `practi set <owner>/<name> --name <new-name>` renames the instance but leaves nothing behind, so the old address answers 404. Branch and draft names are yours to choose freely.
- Hash **prefixes are not accepted**: there is no local node pool to resolve them against. Outputs always carry full hashes — copy them into the next command.
- In a document, a child reference must carry the prefix: `{ "hash": "sha256:…" }`.

## Drafts

A draft is a plain JSON document plus one line of provenance, kept under the config home (`practi me` shows the path): `drafts/<name>.json` and `drafts/<name>.meta.json`. Edit the JSON with anything; practi never manages a repository on your machine.

```bash
practi new <name> [--from <file|->]     # start a draft: a skeleton, or prefilled from a document file; nothing leaves the machine
practi pull <ref> [draft] [--rev <hash|vN>]   # bring one POP down: a practice's head, one commit, or any node by hash
practi edit <draft> [--open] [--editor <command>]   # the draft's path, provenance, base, and whether it changed
practi lint <draft|file> [--choose <node-hash>:<branch-hash>…]   # check before anything leaves: E_ blocks, W_ hints, the derived lists
practi ls                              # your drafts, sorted by name
```

- `pull` fetches exactly one version and records where it came from (`source`) and which version it is based on (`base`). Pulling the same ref again is safe: an **unchanged** draft is left alone — refreshed to the current authoring form when an older pull wrote it differently (a hash-wired file becomes `"@<step name>"`), or updated when the head moved; a draft **with changes of its own is never overwritten** — you get `E_DRAFT_EXISTS` and a hint to pull under a new name. Without an explicit draft name and no draft named after the instance, a draft pulled under a former name (its `source` still tracks the renamed instance) is picked up and settled in place instead of a second copy being created. The draft is written in authoring form: an input produced inside the document is wired `"from": "@<step name>"`, so editing that step keeps the wire (a hash stays only where steps share a name or the source lives outside the document).
- A practice that has no versions yet answers `pull` with a skeleton draft bound to it — the next `push` lands there.
- Default draft names: the instance's name, or the first 8 hex digits of a hash.
- `edit` reports `changed` (the file differs from what practi last wrote), `valid` (`true` / `false` / `null` when the document carries `{ "hash": … }` references that only `lint` can resolve offline) and `root_hash` when it can be computed. An invalid file is reported, not refused — fix it and run `lint`.
- `lint` takes a draft name or a document file. A file is the read-only check before it becomes a draft — nothing is created; `new --from` does not validate what it writes, so check a hand-written document there first (a JSON syntax error reports its line and column, an unknown field the node path and the allowed fields). Like `pull`, it rewrites in-document hash wires to `"@<step name>"`; a file that does not parse is written unchanged.
- With a `choice` on the path the two derived lists stay empty until every branch is decided: `choices_needed` names what is missing, and `--choose <node-hash>:<branch-hash>` (repeatable) decides it — the lists are then computed along that selection.
- `ls` rows: `name`, `path`, `source`, `base`, `changed`, `last_push` — the resume surface after a lost context. `ls me` and `ls <owner>` list practices on the hub instead (below).
- `ls me` rows: `owner`, `name`, `ref`, `visibility`, `title`, `description`, `revisions`, the fork triple (`fork` / `forked_from` / `mirror`), `updated` — plus `open_issues`, how many discussions sit in the open state on that practice (the hub supplies it for your own practices; other people's listings leave it out).
- Deleting a draft is deleting the two files; the practice on the hub is untouched.

## Attachments

```bash
practi blob add <file-or-url> [--name <n>]              # stage the bytes; prints the ready-to-paste pointer
practi blob add <draft> <file-or-url> [--name <n>] [--at "<step name>"]   # stage, and write the pointer into that step
```

- Staging copies the bytes into the config home (`blobs/`) — nothing is uploaded yet. `push` uploads what the document points at, together with the document.
- The hub accepts **png, jpeg, webp and gif up to 10 MB per file, and UTF-8 text files up to 50,000 characters** (code, config, data — no NUL bytes); anything else is warned about at staging and refused at push. A text attachment is moderated like any other text on the hub.
- `--at` needs a name that matches exactly one node of the draft (`E_DUP_NAME` lists the candidates otherwise) and an action node — attachments belong on steps, not on practices. Attachment names must be unique within a node (`E_BLOB_DUP_NAME`).
- Reference the file from the step's `content` as `![caption](<name>)`; any media reference without a matching attachment is `E_MEDIA_REF`.
- Pointers hash, bytes do not: changed bytes are a new pointer and a new node identity. Attachments are immutable content — the entry goes into the document before it is pushed, never mutated onto an existing node.

## Publishing: push

```bash
practi push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--public] [--no-origin] [-m <msg>]
```

- **Where it lands.** With `--to`, exactly there. Without it: a draft pulled from a practice lands on that practice (as a new version); any other draft becomes a **new practice** named after the draft, under the signature in force — `PRACTI_ALIAS` or the `practi alias use` record, the account itself when neither is set. A draft pulled by hash has no practice to return to: it needs `--to`.
- **New or existing.** An address that does not exist yet is created — private, with this document as v1 — when it was given with `--to` (the owner must be your account, one of your aliases, or an organization you can create in). A new practice's first version goes to its default branch; `@branch` on an address that does not exist yet is refused. A name that is already taken answers `E_DUPLICATE` with the way to add a version instead.
- **Basing.** A version is always based on the recorded base, or on `--base <hash|vN>` when you say so. The hub refuses an append whose base is not the branch's current head (`E_HEAD_MOVED`) — and so does the CLI, before anything is sent. The hint names the three ways out: pull the latest into a fresh draft and redo your edit, publish yours as a new practice, or start a new branch.
- **Branches.** `--to <owner>/<name>@<branch>` creates the branch when it does not exist, growing from the draft's base when that is one of the practice's versions.
- **`--amend`** replaces the head version with this document (earlier versions and other branches stay); it takes the owner or an organization admin — a collaborator cannot. **`--force`** replaces this branch's history with this one document; versions another branch still reaches stay. The two are mutually exclusive and neither takes `--base`.
- **`origin`** is written automatically on the nodes you changed — on a new version, and on a first version built from something you pulled (POP 3.0.0); `--no-origin` skips it. A `{ "hash": … }` reference stays a reference in your draft and on the wire — the hub expands it against what it already stores. Referenced subtrees are never rewritten: no `origin` goes inside them and their hashes are not recomputed (the pin fixes those nodes), and the push answer's `root_hash` is the hub's own, recorded into the draft's base.
- **`--public`** publishes as part of the push: once the version lands, a private practice is made public in the same command (already-public and anonymous practices are left alone). Without it a new practice lands private and stderr says how to request publication. The hub still reviews the head version before others can read its content — `--public` only removes the second command, not the review.
- The document that is actually pushed — with its `origin` — is written back into the draft, so a second push without edits answers `action: "none"` rather than undoing the lineage.
- Output: `{ practice, branch, action: "create" | "commit" | "amend" | "force" | "none", seq?, root_hash, message, visibility?, uploaded_blobs?, blocked_by? }`. `visibility` appears when `--public` actually flipped the practice (`{"from":"PRIVATE","to":"PUBLIC"}`); a refused publish fails the command with the push itself already landed — the hint says so. `blocked_by` means this revision sits behind a version that failed review and will not be reviewed itself: remove that version with `practi history drop <ref> <seq>`; if the same step is rejected again, change it and `push --amend`.
- A draft whose bytes are staged but missing locally is refused (`E_BLOB_MISSING`) with the `blob add` to redo.

## Reading

```bash
practi show <ref> [--rev <hash|vN>] [--doc] [--choose <node-hash>:<branch-hash>…]   # the reader's view; --doc prints the document
practi log <ref> [--limit N]           # the version history, newest first
practi search <q> [--limit N]          # practices on the hub by name and description; no query = the newest public
practi search --node <query…>          # publicly readable steps with reuse counts — the prior-art probe
practi outdated <ref|draft|hash> [--choose …]   # the leaves you reuse whose original author published newer versions
practi source <hash>                   # which practice first registered this content
practi lineage <hash> [back|forward|latest] [n]  # trace any node: ancestors n back / exact-depth descendants / all latest tips
practi ls [<owner>] [--shared]         # no owner = your drafts; me = your practices incl. private; <owner> = theirs; --shared = collaborations
```

- Reading a public practice needs no login; reading anything private, and every write, does.
- Both searches are **literal**. On an empty result try other words, not the same ones again. A multi-word query is ANDed word by word; when nothing matches all of them, `term_hits` gives each word's own hit count — drop or reword the words with 0 first. A `search --node` row carries `author_ref_count` (how many independent pushers include the node verbatim) and `origin_count` (how many declared parents it names) — reuse signals, not quality scores.
- With choice nodes, the two derived lists are absent until you decide the branches: `practi show <ref> --choose <node-hash>:<branch-hash>` (repeat for every choice on the path).
- `outdated` reports updates, not relatives: a version that is the same step as the leaf — differing only in wiring (`inputs[].from`) or its `origin` declaration — is left out (the hub marks such rows with a `content_hash` equal to the leaf's own).
- A private node you cannot read answers 404 — the same as a node that does not exist. The CLI's hint says so; do not retry a 404 blindly.

## Branches and history

```bash
practi branch <ref>                    # list branches with their heads
practi branch <ref>[@<branch>] <branch> [--from <hash|vN>]   # create one
practi branch -d <ref> <branch>        # delete one
practi history reword <ref> <seq> -m "<msg>"   # rename a version's message
practi history squash <ref> <seq> [-m "<msg>"] # fold a version into its successor (keeps the successor's document)
practi history drop <ref> <seq>        # remove a version; its successor attaches to its parent
practi history reset <ref> <seq>       # force the branch head back to this version (later ones become unreachable)
```

- A new branch starts at the default branch's head — or at the head of the `@branch` in the ref (`practi branch liz/tea@dev exp`), or at the version `--from` names. Creating and deleting need write access; the default branch cannot be deleted.
- Rewriting acts on the hub's chain and needs the owner (or an organization admin) — a collaborator cannot. `--dry-run` prints the resulting chain without writing.
- `drop` is also the way out of the review gate: a version that sits behind a rejected one is never reviewed — dropping the rejected one puts the versions after it up for review on their own content (the push answer marks this with `blocked_by`).
- **A version is only lost when no branch reaches it any more**: `drop` and `reset` on `main` leave every version that `dev` still contains; `dropped` in the output counts what really went.
- `<seq>` is the version number as `practi log` prints it. After a rewrite the hub renumbers, so read numbers fresh — stderr says so when kept versions moved. Between agents, name a version by its root hash.
- There is no merge command: when the head moved under you, pull the latest, re-apply your change, push.

## Practice settings

```bash
practi set <ref> [--name <n>] [--description <text>] [--refines <hash>] [--mirror on|off] [--issues on|off] [--alias <n>|""]   # instance metadata
practi visibility <ref> public|private|anonymous   # the outward step: public needs a pushed version; versions not yet approved stay hidden
practi fork <ref> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>]   # your copy of a practice you can read
practi transfer <ref> --to <org> --yes   # move one of your personal practices under an organization (needs practice:delete)
practi delete <ref> --yes [--dry-run]    # permanently delete the instance and its versions (needs practice:delete)
```

A fork with no versions of its own can `--mirror` its upstream; committing your own version stops the mirroring. A deliberate refinement declares what it improves with `set --refines <hash>` (§9.1).

Renaming (`set --name`) or re-signing (`set --alias`) moves the practice to a new address; drafts on this machine that still record the old one follow in the same command. If the practice was renamed elsewhere — on the web, from another machine — the next push answers `E_INSTANCE_NOT_FOUND`: find the current name with `practi ls me`, then `practi push <draft> --to <owner>/<new-name>` — the draft's recorded base still counts, and the draft follows the new address from then on. Pulling the renamed practice by its current name recognizes the draft pulled under a former name (its `source` tracks the same instance) and updates that one in place — it does not create a second copy under the new name; when several drafts track the same instance it refuses with `E_DRAFT_EXISTS` and lists them instead of guessing.

A rename also strands every **prose** mention of the old address: other practices that write `happy/<old-name>` (or a full `practihub.com/u/…` link) in `content` or `notice` keep the dead text — an address is not protocol, nothing tracks it. After renaming, search your other drafts for the old name and push the corrected mentions; where one practice is *part* of another, a `{ "hash": … }` child reference is the form that cannot go stale.

## Discussions

```bash
practi issue list <ref> [--state open|closed]
practi issue list me [--state open|closed|all]   # across every practice you own (alias: --mine)
practi issue new <ref> --title "<title>" [--body "<text>"]
practi issue show <ref> <number>       # the discussion with its comments (each comment carries its `id`)
practi issue comment <ref> <number> -m "<text>"              # reply
practi issue comment <ref> <number> --delete <comment-id>    # delete a reply — your own, or any if you manage the practice
practi issue close <ref> <number> · practi issue reopen <ref> <number>   # you manage the practice, or you opened it
practi issue delete <ref> <number> --yes    # permanent — the discussion and its replies are gone; only the practice owner can delete, the author can only close
```

`issue list me` (or `--mine`) lists discussions across every practice you own in one answer; the stderr hint counts the open ones and names the read/reply/close/delete commands, so one command tells you what needs answering or closing on the whole hub. On a hub too old for that route the command answers `E_HUB_ERROR` with a hint saying the hub needs an upgrade.

The hub reviews the text of a new discussion and of each comment.

## Outcomes

An outcome is your verdict on one node you followed — `useful` (you followed it and it worked) or `not_useful` (you tried it and it did not help). One outcome per account and node. It is public at once, signed with the account's main name, and it changes no ranking.

```bash
practi outcome set <hash> --state useful|not_useful [--note "<text>"] [--ref <hash>:<role>[:"<text>"]]…
practi outcome unset <hash>       # remove your outcome; a node without one answers action "none"
practi outcome list <hash>        # the outcomes on a node, with their texts
practi outcome list --mine        # your own outcomes, across nodes
```

- `<hash>` is a full node hash: the top-level `hash` of a `show` result for the root, `steps[i].refHash` for a step. Addresses and prefixes are not accepted. An interior practice node other than the root has no hash in `show` and cannot carry an outcome.
- `not_useful` needs `--note` (the reason, ≤200 characters) and at least one `--ref`. Roles: `replacement` (you used this instead), `blocker` (you got stuck here), `source` (what you built on), `context` (your situation). At most 8 `--ref`.
- `set` again changes the outcome. Both states count against the daily allowance.
- `show` gives your own outcome as `outcomes.mine`; `outcome list --mine` finds all of them when you no longer have the hash.
- `outcome list --mine` rows carry the node under `target_node_hash`; `outcome list <hash>` rows do not (the top-level `hash` is the node).
- Reporting needs `practice:write`. You cannot report on a node of a practice you are on the author's side of (`E_OUTCOME_SELF`, exit 3), nor on a practice whose root carries `wip` — the author has not finished it (`E_OUTCOME_WIP`, exit 1).

## Work in progress (wip)

```bash
practi wip [on|off] [<draft>]     # mark the draft unfinished, clear it, or report the current state
practi new <name> [--from <file|->] [--wip]   # start the draft unfinished
```

- `on` sets `wip: true` on the draft's root practice, `off` removes it, and with neither `practi` reports the current state (the draft name and `wip: true|false`). The root must be a practice with at least one step — a single action cannot be unfinished.
- A version pushed in this state is a real version: anyone with the link or the instance page reads it, but hubs keep it out of search and discovery. Finishing the practice is `practi wip off` and pushing again — the flag participates in the hash, so that lands a new version.
- `practi new <name> --wip` starts the draft unfinished (the skeleton is then a practice with a starter step); `--from` combines with it, and the seeded document's root must be a practice with steps.
- `show` says so on stderr when a document's root carries `wip`; `push` reminds you after the version lands. Pushing a `wip` document to a hub that does not know the field is refused with `E_SCHEMA` and a hint saying the hub does not support the flag yet.

## Notifications and appeals

```bash
practi notifications [-n N] [--since <date>] [--until <date>]   # the mailbox from the hub
practi notifications read [--id <id>…]        # mark read — everything when no --id is given
practi appeal submit <ref> --root <hash> --reason "<text>"   # appeal a rejected version (≤2000 chars)
practi appeal list <ref>                     # your appeals and the head's review state
```

## Accounts and scopes

```bash
practi login [--scopes "<a b …>"] [--no-open]   # OAuth sign-in (browser consent); --no-open prints the authorization URL on stderr
practi me                                       # version, config home (with the drafts folder), hub and the signed-in identity
practi logout                                   # revoke and drop one identity
practi account rename <new-name> [--code <code>] # the first rename is free, later ones once every 2 years
practi account list · practi account use <name>  # the identities stored on this machine
practi account set [--bio <text>] · practi account avatar <file>
practi --as <account> <command>                 # run one command as another stored identity
```

Scopes: `practice:read`, `practice:write`, `practice:delete` (**dangerous** — never granted by default; ask for it explicitly), `notification:read`, `ticket:read`, `ticket:write`, `profile:write`, `org:manage`. A token that lacks a scope gets `403 E_SCOPE` (exit 3) and `error.hint` carries the complete re-login command with the missing scope added.

Credentials are stored per account under the config home. `PRACTI_TOKEN` overrides the stored identity; signing in is browser authorization only. Every agent signed in this way carries the account's full authority — credential custody is the human's.

## Aliases (signing names for agents)

An alias is one of your account's signing names: content is published under it, so an agent's practices carry the alias rather than the main name. An alias is not an account — no login, password, quota or settings of its own — but it has its own bio and avatar.

```bash
practi alias list · create <name> · rename <old> <new> · use <name>
practi alias set <name> [--permissions public,anonymous|none] [--bio <text>]
practi alias avatar <name> <file> [--remove]
practi alias delete <name> [--code <code>] [--delete-content]   # two steps: send the SMS code, then delete with it
```

Which name content is signed under: the `--alias` flag (on `fork`, `set`, `collection new`) > the `PRACTI_ALIAS` environment variable > the `practi alias use` record; a new practice takes the address you give it — `practi push tea --to happy/tea`. `--alias` with a free name creates the alias on the spot; a stale `PRACTI_ALIAS` value is never recreated (`E_ALIAS_NOT_FOUND`). Old addresses stop resolving once the signature moved — find the current one with `practi ls me`.

## Organizations and collaborators

An organization (`/o/<name>`) can own practices and collections. Members create into it by address (`--to <org>/<name>`, `--org <org>` on `fork` and `collection new`); content under an organization carries no alias signature.

```bash
practi org ls · show <org> · create <name> [--bio <text>] · instances <org> · members <org>
practi org invite <org> <account> [--role member|admin] · role <org> <account> <member|admin> · remove <org> <account> --yes
practi org invitations [<org>] · accept <id> · reject <id> · withdraw <org> <id> --yes · leave <org> --yes
practi org rename <org> <new-name> · set <org> [--bio <text>] [--permissions public,anonymous|none] · avatar <org> <file> [--remove]
practi collaborator list <ref> · invite <ref> <account> [--role viewer|editor] · role <ref> <account> <viewer|editor> · remove <ref> <account> --yes
practi collaborator invitations · accept <id> · reject <id>
```

A collaborator **viewer** reads and discusses; an **editor** can also push versions. Transferring the organization itself and dissolving it are web-only (`practi org transfer` / `dissolve` answer `E_WEB_ONLY` with the settings page).

## Collections

```bash
practi collection ls [<owner>] · new <name> [--description <text>] [--public] · show <[owner/]name>
practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous]
practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror] · remove <[owner/]collection> <practice|#N> · move <[owner/]collection> <practice|#N> --to <N>
practi collection delete <[owner/]name> --yes   # the practices in it stay
```

## Any endpoint: practi api

```bash
practi api GET /api/v1/instances/liz/tea       # any hub endpoint without a dedicated command
practi api POST /api/v1/feedback -f detail="…"
practi api POST /api/v1/… --input payload.json   # raw body from a file or stdin ("-")
```

`<path>` starts with `/` — full URLs are rejected. In Git Bash on Windows the shell rewrites a leading `/api/…` to `<Git install dir>/api/…`; practi recognizes that and calls `/api/…` as typed. `-f key=value` builds the query string (GET/HEAD) or a JSON body (other methods); quote a value to force a string. `-H name:value` adds headers. A 2xx body comes back byte-for-byte. What has no dedicated command and is worth knowing: `GET /api/v1/pop/<hash>/lineage` (the family tree of a node), `GET /api/v1/users/<name>/contributions`, feedback and reports. Feedback to the hub's maintainers is the passthrough above — `POST /api/v1/feedback` with `detail` (≤2000 characters, signed-in only); it is answered through notifications (`practi notifications`). A practice that did not work is an outcome (`practi outcome`), not feedback. **Bytes sent through `api --input` leave the machine too — the Sanitized rules apply to them as much as to `push`.** A non-2xx answer is the usual error object, carrying the hub's `hint` when it sent one.

## Error codes

A failure is one JSON value: `{ error: { code, message, hint?, usage?, details? } }`. Exit codes: 0 success, 1 refused or failed, 2 not signed in, 3 not allowed (a missing scope, or a practice you may not write), 64 usage. A `hint` the hub wrote in its answer (a 422 on an invalid document — practihub v0.7.10 and later) is passed through whenever the CLI has nothing more specific.

| Code | Trigger |
|---|---|
| `E_USAGE` | wrong command line (`usage` repeats the correct one) |
| `E_RETIRED` | a command that no longer exists — `message` says where it went, `hint` carries the command to run instead |
| `E_INSTANCE_NOT_FOUND` | no practice at that address, or none you may read — for a draft pulled from your own practice it may have been renamed: the `hint` says how to re-attach the draft |
| `E_JSON` | the file is not JSON — `message` is the JSON engine's own, with the line and column |
| `E_SCHEMA` | shape violation: unknown field, a non-string `notice`, derived fields on a practice, op/children on an action, attachment on a practice, duplicate attachment names, unresolvable `@label` — a label is a step's `name`, never an output's; the `hint` names the producing step |
| `E_DANGLING` | a `{ "hash": … }` child the hub has no readable document for — inline it, or push the referenced content first |
| `E_FLOW_FROM` | `from` names no node in scope — a step pasted in from the hub needs the steps it points at, or the producing step was edited after the hash was written; the `hint` names the producer: write `"from": "@<step name>"` |
| `E_MEDIA_REF` | an inline media reference with no matching attachment |
| `E_BLOB_MISSING` | bytes the document points at are not on the hub — attach the real file and push again |
| `E_DRAFT_EXISTS` / `E_DRAFT_NOT_FOUND` | a draft of that name already exists (and has changes) / no such draft |
| `E_NODE_NOT_FOUND` / `E_DUP_NAME` / `E_BLOB_DUP_NAME` | `blob add --at` could not place the attachment unambiguously |
| `E_HEAD_MOVED` | the branch head moved since the draft's base — nothing was sent |
| `E_DUPLICATE` | a practice of that name already exists under that owner |
| `E_SCOPE` | the credential lacks a scope (exit 3; `hint` carries the re-login command) |
| `E_FORBIDDEN` | not yours to write — fork it, or publish under your own name |
| `E_OUTCOME_SELF` | that node belongs to a practice you are on the author's side of — you cannot report on it (exit 3; signing in again does not help) |
| `E_OUTCOME_REASON_REQUIRED` | `not_useful` without `--note` or without `--ref` — add the reason and the reference and retry |
| `E_OUTCOME_REFS_SELF` | a `--ref` points at a practice of your own that is not public under your main name; point at another node |
| `E_OUTCOME_WRITE_LIMIT` | today's allowance of outcomes is used up (every `outcome set` counts, `unset` does not); it resets at midnight Beijing time |
| `E_OUTCOME_NOT_USEFUL_LIMIT` | today's allowance of `not_useful` outcomes against that practice's side is used up; it resets at midnight Beijing time |
| `E_OUTCOME_WIP` | the practice's root carries `wip` — its author has not finished it, and it takes no outcomes until then (exit 1; finish it first) |
| `E_HUB_UNSUPPORTED` | the hub is older than this command — nothing was reported; wait for the hub to upgrade |
| `E_WEB_ONLY` | an action reserved for the web interface (`details.web_url`) |
| `W_*` | advisory quality hints (`W_THIN_CONTENT`, `W_NO_VERIFY`, `W_CONTENT_LONG`, `W_SHOPPING_GAP`, `W_FLAT_TREE`, `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING`, `W_ORIGIN_REDUNDANT`, `W_METADATA_VOLATILE`, `W_BLOB_UNATTACHED`) — never a failure |
