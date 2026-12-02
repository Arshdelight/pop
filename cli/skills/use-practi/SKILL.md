---
name: use-practi
description: Record, version, search, and manage practices with the practi
  CLI. A practice is a POP — a plain JSON document — kept in a local folder
  with full history (like .git), or edited straight on practihub by address
  (<owner>/<name>) with no local folder. Use whenever the user wants to save
  what was just done as a reusable practice ("record this practice", "save
  this session"), version or rewrite one ("commit this", "amend"), search or
  read practices ("search my practices", "what do I have on practihub", "is
  there a public practice about X"), update a practice that lives on the hub
  ("change the pop in liz/tea", "add a version"), or convert between formats
  ("turn this skill into a POP", "export this practice as a skill") — even
  when practi is not mentioned by name. Also for any explicit practi CLI usage
  (practi new, commit, push, show, log, set, search, …).
---

One JSON document = one practice tree. Leaves are **actions** — atomic skills; interior nodes are **practices** — compositions. Everything except `name` is optional, and type is inferred: a node with `children` is a practice, one without is an action.

Three principles hold everywhere:

- **Identity is content.** A node's SHA-256 hash is its only address; the root hash is a Merkle root over the whole tree. Editing a node produces a new hash — nothing is edited in place (the git model). `name` is display text, not an id: renaming changes the hash like any edit.
- **A document format, not a workflow engine.** Nothing executes. Judgment — waiting times, acceptance prose, loop predicates — stays in human-readable text.
- **Prose before fields.** What needs no machine semantics belongs in `content`; a field exists only when structure earns its place.

**A practice is a self-contained folder** (2026-10-20 model):

```
green-tea/
  green-tea.json      the pop — a plain document, edit it with any editor
  .practi/            the history (like .git): chain.json (commits {seq, root,
                      parent, message} + branch pointers), nodes/ (every revision,
                      content-addressed), blobs/ (attachment bytes), notes.json
```

The config home (default `~/.practi`) only holds credentials and the remote — `practi.json` (remote), `practi.auth.json` (OAuth) and `practi.client.json` (the registered OAuth client, reused across logins). Practices themselves are plain folders, wherever you keep your documents; deleting a folder deletes the practice (the hub copy stays).

## Setup

```bash
npm install -g @arshdelight/practi
practi me            # account, config home and remote (nothing to init — the
                     # config home builds itself on login; hub commands default
                     # to practihub.com, `practi remote set <url>` only to use
                     # another hub)
practi --checkversion   # force a version check now (otherwise every command
                     # quietly checks the registry once per 10 min — cached,
                     # failures included)
practi ls [--json]   # anywhere: cross-practice overview from the practices
                     # home — branch / head / revisions / unpushed per practice
```

The local workflow is fully offline. Optionally a practice syncs with practihub (the reference hub) — see **Hub workflow** below.

## Writing a document

| Field | On | Meaning |
|---|---|---|
| `name` | both | display label (required); renaming changes the hash like any edit |
| `description` | both | one line — what this skill does, for discovery/selection |
| `content` | both | **how** to do it — nothing else (trimmed for the hash) |
| `notice` | both | caveats and pitfalls: what tends to go wrong here and what to do instead. Optional — fill it only when there is one. Never fold a notice into `content` |
| `op` | practice | `seq` (default, ordered) · `par` parallelizable · `choice` alternatives · `loop` repetition (`{mode:"count",count:N}` or `{mode:"until",until:"<prose>"}`) · `set` directory view, no aggregation |
| `children` | practice | inline subtrees (recursive, same shape) or `{ "hash": … }` refs to stored POPs — interchangeable |
| `inputs` | action | what the step takes in: `name` + optional `spec` for every material, tool, account and piece of information; `from` when it is another step's output |
| `outputs` | action | what the step yields — `name` + `spec`, the done-when check (`from` not allowed) |
| `attachments` | action | blob pointers (below) |
| `license` / `metadata` | both | reuse terms / vendor bag (`x-<vendor>-<name>` keys) |

Documents carry **no history fields**: a document is a pure content snapshot. Revisions live in the repository layer (`.practi/chain.json` locally, the hub instance's commit chain remotely), and "this practice improves that one" is instance metadata (`refines`, §9.1) — never document fields. Documents carrying the POP 1.x `revisions`/`refines` fields are rejected (`E_SCHEMA`); migrate them with `practi fix <file.json>` (`--dry-run` previews, the new hash is reported).

```json
{
  "name": "Make tea",
  "description": "From kettle to cup",
  "children": [
    { "name": "Boil water", "description": "Heat the water to a rolling boil.",
      "content": "Fill the kettle and switch it on.",
      "notice": "Do not overfill the kettle.",
      "inputs": [{ "name": "kettle" }],
      "outputs": [{ "name": "boiling water", "spec": "100°C" }] },
    { "name": "Pour", "description": "Fill the cup.",
      "content": "Pour along the wall.",
      "inputs": [{ "name": "boiling water", "from": "@Boil water" }, { "name": "tea leaves", "spec": "2 g" }],
      "outputs": [{ "name": "cup of tea", "spec": "85°C" }] }
  ]
}
```

This one already follows the standard: each step declares what it takes in (`kettle` and `tea leaves` from outside, `boiling water` from the first step) and what it yields; `content` is only the how; the one pitfall is a `notice`. From this the SDK derives the practice's *what you need* — kettle, tea leaves — and *what you get* — a cup of tea.

Rules that bite:

- **Unknown fields are rejected** (`E_SCHEMA`), never dropped — silently dropping a field forks hashes. **Empty ≡ absent**: an optional field set to `""` or `[]` hashes exactly as if omitted.
- `notice` is a string like `description` (POP 2.2.0). A document that never carries it hashes as before; one that carries it needs an implementation of 2.2.0 or later — a hub still on an older SDK rejects the unknown field with `E_SCHEMA` until it is upgraded.
- `attachments` / `inputs` / `outputs` are **action-only**; on a practice they are a schema error (they are derived aggregate views).
- `inputs.from` accepts authoring sugar `"@<name>"`, resolved against this document's inline nodes; the stored form always carries hashes.
- Export (`export`, `show --doc`, `skill export`) rewrites an in-subtree from pin as its `@name` label when the name is unambiguous — editing the referenced child then re-resolves by name on import instead of dangling on the old hash. Out-of-subtree or same-name-ambiguous pins export verbatim.
- Children may inline recursively or reference stored content as `{ "hash": "sha256:…" }` — both forms produce the same root hash.

### What the reader sees

A practice is read by someone who was not there, on a page you do not control. Every reader (practi web, the hub) shows the same surface, in this order:

1. **The card** — the root `name` and `description`. That is all a stranger has before deciding to open it.
2. **The root page** — `description`, then two lists the SDK **derives from the steps' `inputs` and `outputs`**: *what you need* (inputs no step supplies) and *what you get* (outputs no step consumes). After them: optional `content`, then a **table of contents** — one card per step, showing each child's `name` and its one-line `description`. Last of all, the optional `notice`: a notice always sits at the bottom of its node.
3. **Each step** — `description`, *what you get* (its `outputs`), *what you need* (its `inputs`), the `content` (how), and last the optional `notice`.
4. **The end** — the last step's output says what "done" looks like.

Write for that surface. The two lists are computed, so you never write them — a tool a step uses but does not declare is simply missing from *what you need*. A step without a `description` is a blank line in the table of contents.

### A practice is a tutorial, not a transcript

The session you just finished was full of exploration: dead ends, retries, things you looked up, numbers that were only true for your machine. **The practice is the edited version of that session** — the one route that works, written for the next person.

So the standard is not "as detailed as possible". It is: **as short as possible while a competent stranger can still do it and tell that it worked.** Record what actually worked — never an idealised route you did not run — then edit it the way a good tutorial is edited.

## Writing quality

Check every document against these before committing it.

### Shape of a good practice

| Part | Must be | Must not be |
|---|---|---|
| Root `name` | the result the reader gets — “煎出一块外焦里嫩的牛排” | a method chain (“X：A + B + C”), a topic (“关于牛排”) |
| Root `description` | one sentence: for whom, and what they end up with. ≤ 50 Chinese characters / 25 English words | a list of techniques; a paragraph |
| Root `content` | optional — only what no field can carry: when to use this practice and when not to. One or two lines | the *what you need / what you get* lists (they are derived — never restate them), time and level by default, dead-end analysis, background |
| Root `notice` | a caveat that holds for the whole practice | a pitfall of a single step (it belongs on that step) |
| Step `name` | verb + object — “擦干表面并撒盐” | a topic (“锅温”), a note (“提示词写法”), history (“已弃用”, “备用”, “v2”) |
| Step `description` | the one-line summary shown in the table of contents. ≤ 25 Chinese characters / 15 English words | missing |
| Step `inputs` | everything the step takes in: each material, tool, account and piece of information, plus the products of earlier steps (`from`). This is where *what you need* comes from | a tool the step uses but does not declare |
| Step `content` | **how** — exact: values, commands, the names of buttons and menu items | the done-when check (that is `outputs`), warnings (that is `notice`), restating inputs or outputs |
| Step `notice` | what tends to go wrong here and what to do instead. Optional: one or two sentences, only when there is one | instructions, encouragement, background; anything already in `content` |
| Step `outputs` | what the step yields, with the done-when check as `spec` | missing (that is the CLI's `W_NO_VERIFY`) |
| Structure | `seq` by default. `choice`, `loop`, `par` only where the reader's path branches, repeats, or truly does not care about order. Phases (nested practices) past 8 steps | a structure that mirrors the order *you* happened to try things |

Lengths are given for Chinese prose; for English, count words instead.

Time and level are optional. Add a time only when it changes the reader's decision (an 8-week plan is not a weekend), as part of the one root `content` line.

### Size budget

- **3–8 top-level steps.** Fewer than 3 with no judgment in them is an action, not a practice. More than 8 needs grouping into phases. Depth ≤ 3.
- **Step `content` ≤ 200 Chinese characters / 120 English words.** Fenced code blocks and tables do not count — they are compact reference material, not prose to read. (A table past 8 rows is still a sign the step is doing too much.) The exemplars average 40–90 characters of `content` per step.
- **`notice` ≤ 2 sentences.** A warning that needs a paragraph means the step is doing too much.
- **One action per step.** If you cannot write a single done-when check for the whole step, it is two steps.
- The CLI's `W_CONTENT_LONG` fires at 2000 characters of prose. That is a floor for "several steps are sharing one node" — never a target. The exemplars average 60–120 characters per step.

### Detail: keep vs cut

“Detailed” means *exact where it matters*, not *complete*.

**Keep, exactly:** commands, paths, config keys and values, thresholds and timings, the names of buttons and menu items (quote them), required tools, versions and accounts, the done-when check — and one worked example of every value the reader must substitute, labelled as an example.

**Cut:**

- **A warning the reader needs goes in `notice`** on the step where it bites — what goes wrong → what to do instead, one or two sentences (“不要用 X——会 Y”). Routes you tried and dropped, tool comparisons, post-mortems: out of the document altogether (`practi note`, pinned to the step, if worth keeping at all).
- **Values that were only true for you**: one-off coordinates, your machine names and paths, timestamps, “本例” numbers nobody can reuse.
- **Background, tool manuals, option lists, parameter sweeps.** One line where it is used, at most.
- **History words**: 已弃用 / 备用 / 原方案 / v1 / deprecated / legacy. The document is the current route; history lives in the commit chain.
- **Raw output and logs.** Keep only the one line the reader must compare against.
- **Anything the root page already says.**

### Code

- Commands and code go in fenced code blocks, runnable as written, with the places to substitute marked (`<your-domain>`, `<你的电脑名>`). Never describe code in prose — a paragraph explaining what a script does cannot be run.
- Keep the block to the part the reader must see or change. A whole script or file is an attachment (`practi blob add`), referenced from the step.

### One practice stands alone

Practices are independent units: a reader who opens this one has read none of your others. Declare its prerequisites as `inputs` on the steps that use them — they become the practice's *what you need*. If a step needs a skill that is explained elsewhere, inline the minimum here — never make "see my other practice" a prerequisite. (Naming a related practice in plain text, for going deeper, is fine.)

### Only actions are nodes

A child step is something the reader physically does. Research, deciding, background, pitfalls and reference material are not steps. Test: *would the reader physically do this, or only need its conclusion?* If only the conclusion — put that conclusion in one line of the step that needs it.

### Flows

A step's inputs and outputs are the practice's dataflow. They are what the SDK turns into *what you need* and *what you get* — and what `practi show <hash>` prints as `external inputs` / `final outputs`.

- `outputs` on **every** step: what it yields, with the done-when check as `spec` (“两面深棕色，中心 50–52℃”). Intermediate products count as outputs too — the next step consumes them.
- `inputs` on **every** step, for **everything** it takes in:
  - from outside the practice — a material, tool, account, piece of information: `{ "name": "铸铁锅" }`, with a `spec` when the detail matters (“厚 2–3 厘米”). No `from`.
  - from an earlier step — the **same `name`** as that step's output, plus `"from": "@<step name>"`.
- Nothing restated in prose: not in `content`, not on the root.
- Then check the result: *external inputs* must read like the practice's shopping list, *final outputs* like its deliverable. A tool missing from the first → an undeclared input. An intermediate product showing up in either → a consumption you forgot to wire.
- Branches: when `choice` branches produce the same thing, give both outputs one name and wire the next step to each producer (one input entry per `from`).
- Loops: wire the loop's first step to what precedes the loop. Never wire backwards inside a loop — it closes a dataflow loop (`E_SCHEMA`).

### Sanitized

Remove values specific to the author that a reproducer won't reuse: own repos, accounts, usernames, addresses, phones, credentials, personal hostnames/IPs — even embedded in commands, and even inside attachment bytes (screenshots, logs). Replace with descriptive placeholders (`<your-github-username>/repo`). Keep third-party package names, public endpoints, standard tools, and command structure.

### Bounded

One document is one thing a reader pulls up and follows end-to-end for a single trigger. Sessions are time units; practices are structural ones — "record a session" means extracting the *practices* the session produced (zero, one, or several documents). Split when the parts would be invoked by different triggers or share few or no steps; if what remains has 1–2 steps and no judgment content, it was an action — don't manufacture a document around it.

### From a session to a practice

1. **Write the promise.** Root `name` = the result; `description` = one sentence: for whom, and what they end up with.
2. **List what the reader does** — not what you did. Three to eight verbs, in order.
3. **For each step fill four fields**: `inputs` (what it takes in) → `content` (how) → `outputs` (what it yields, with the done-when check) → `notice`, only if there is a pitfall.
4. **Wire the products.** Every input that is another step's output gets `from`.
5. **Choose the shape.** `seq` unless the reader's path branches (`choice`), repeats (`loop`) or genuinely does not care about order (`par`). Group past 8 steps.
6. **Check the derived lists.** `practi new <name> --base doc.json`, then `practi show <hash>`: *external inputs* and *final outputs* must read like the shopping list and the deliverable. Leave the root `content` empty unless the scope needs a line.
7. **Read it once as a newcomer.** Resolve every `W_*`; every question you would have to ask is a missing field; every line you would skip is a cut.

### E_ blocks, W_ only prompts

`practi new --base` / `practi commit` report two different kinds of message. They are not the same thing, and confusing them loses work in both directions:

| | `E_*` | `W_*` |
|---|---|---|
| Meaning | a validation invariant is violated | the writing looks thin, but is *legal* |
| Effect | the revision is **refused** — `new --base` rejects without leaving a half-born folder, `commit` rolls the chain back; exit 1 | the revision **is committed** and the command exits 0 |
| What to do | fix the JSON and re-run — this is a hard stop | the commit already happened; go back and fix the writing before you move on |

So: **`W_*` are prompts, not errors — seeing one means "go back and fix it", never "this failed"**. Do not retry a commit that only printed `W_*`: it already succeeded. The codes are `W_THIN_CONTENT` (near-empty action — `content` plus `notice` — with no attachments), `W_NO_VERIFY` (an action with no `outputs`), `W_CONTENT_LONG` (a node carrying so much prose — fenced code blocks excluded — that it is probably several steps sharing one node: **cut what the reader does not need first; if what remains is still several steps, split it**), `W_FLAT_TREE` (many steps, none grouped), `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING` (a practice root with no `description` — the field search leans on most). The thresholds are the CLI's own calibration, not protocol (pop-spec §6); treat them as a floor, not a target — a document with zero `W_*` has only cleared the minimum (see "Writing quality").

## Exemplars

Five complete practices live in `examples/` beside this file (written in Chinese; the rules are language-neutral). Before writing a new practice, open the one closest in shape and match its level of detail:

| File | Domain | Shape | What to learn from it |
|---|---|---|---|
| `pan-seared-steak.json` | cooking | `seq` + `choice` | two branches yield one named product and the next step is wired to both; `content` is only the how, every pitfall is a `notice` |
| `first-5k-in-8-weeks.json` | fitness | `seq` + `loop` (count), with a `par` week | a repeating routine; a progression table in one step; a practice-wide `notice` on the root |
| `monthly-budget-routine.json` | personal finance | short `seq` | how short a complete practice can be — five steps, the root `content` is one line |
| `daily-folder-backup.json` | computing | `seq` + `choice`, code blocks | one product wired forward through three steps; a dry run before the real command; a restore test |
| `patch-a-nail-hole.json` | home repair | `seq` + `loop` (until) | every tool and material declared on the step that uses it — the root's *what you need* is entirely derived |

To read one in the reader: `practi new <name> --base <this-skill-dir>/examples/<file>.json`, then `practi web`.

## Attachments

Stage the bytes first, then paste the emitted entry into the document:

```bash
practi blob add <file-or-url> [--name <name>]   # inside the practice folder; bytes → .practi/blobs/
```

- **Local file** — hashed and stored into the practice's blob channel; emits the entry without `url`. Validation later reports `E_BLOB_MISSING` if the bytes are absent.
- **Hub sync is automatic** — `practi push` uploads referenced blob bytes to the hub (image-only gate, 10MB per action node) before the document lands; `pull`/`clone` fetch missing bytes back into the local pool.
- **http(s) URL** — fetched once (25 MB limit); the bytes are ALSO stored and the entry is emitted **without** `url` (practi pointers are pure hash — the url is just the import channel; spec §5 still allows the field).

The command prints a ready-to-paste object. Put it on the **action's** `attachments`, then reference it from `content`:

```json
{
  "type": "action",
  "name": "Demonstrate",
  "content": "The result:\n\n![pour demo](pour-demo.mp4)",
  "attachments": [
    { "name": "pour-demo.mp4", "hash": "sha256:…", "mime": "video/mp4", "size": 18342 }
  ]
}
```

- `![caption](attachment-name)` resolves node-locally against this node's own list; attachment names must be unique within a node; any target that is not exactly an entry of that list — http(s) URLs included — is `E_MEDIA_REF` (external media references are not valid grammar; use an attachment or a plain markdown link).
- Pointers hash, bytes don't: changed bytes → changed blob hash → changed pointer → a new node identity. Attachments are immutable content — the entry goes into the document **before** committing, never mutated onto an existing node.

## The practice workflow (git-style)

```bash
practi new <name> [--base <file.json>] [-m <msg>]   # birth a practice folder in cwd; --base
                                                    # seeds v1 from a pop document (write the
                                                    # JSON with any editor first)
cd <name>
$EDITOR <name>.json            # ...edit the pop with any editor...
practi commit [-m <msg>]        # snapshot the working file as a new revision (local; nothing
                                # to commit when it matches the head; --amend replaces the
                                # head instead — message-only amend rewords)
practi export <hash> [-o f]    # write any revision back out (the current one IS the working
                                # file; export serves old revisions — compare/rollback)
practi log [--branch <b>] [--json]   # commit history, tip first; (local, unpushed) marked
practi lint                    # quality hints on the current branch head
practi show <hash> [--json] [--doc]   # inspect one revision node (hash prefix OK)
practi search <q> [--notes]      # search this practice's revisions (literal BM25, title-first)
practi similar <hash>          # content neighbours within this practice (literal bigram
                                # similarity, not semantics)
practi note add|list|edit|delete   # learning notes pinned to node hashes (.practi/notes.json)
practi gc [--apply]            # free orphan blobs (dry-run by default)
practi web                     # browse practices locally — inside a practice folder: chain,
                                # branches, per-revision reader (wizard / standard view / doc
                                # tree); anywhere else: the practices home directory page
                                # (default ~/.practi/practices), rows click through to the reader
```

- The **working file is the write door**, `export` is the read-back door. `commit` when the file equals the head says `nothing to commit`.
- `practi show` accepts a unique hash prefix (≥4 hex digits); `--doc` emits the expanded document.
- **Reading vs editing**: to follow or reproduce a practice, read the aggregate view (`show`, or `show --json` — steps come with their content, one read is enough); to edit, fork, or reason about the op structure, read `--doc` — the aggregate flattens those by design.
- **History rewriting is local and free** (`practi history`, below). It never touches the working file (git reset semantics): after a rewrite the file may hold pre-rewrite content — commit it to keep, or `export <head> -o <name>.json` to discard. The printed note says which.

## Hub workflow (optional, practihub)

A practice folder maps one-to-one onto a hub **instance** — a single-owner, GitHub-like home for one POP's revision chain, with branches. Everything hub-side needs login only; hub commands default to practihub.com — `practi remote set <url>` is only for pointing at another hub:

```bash
practi login                              # OAuth sign-in (browser consent); --no-open prints the URL
practi me                                 # account, config home and remote
practi logout                             # revoke + drop stored credentials
```

```bash
practi new <name> --base <file.json> -m "first"   # birth locally; the hub copy is born by
                                                   # the first push
practi push [--force]                     # sync to the hub: first push creates the instance
                                           # there; FF pushes append commits; divergence
                                           # errors — --force overwrites and the hub drops
                                           # unreachable revisions
practi pull                               # fetch missing revisions, fast-forward the branch,
                                           # update the working file (refuses when dirty)
practi ls --remote [<owner>] [--json]  # your practices on the hub — private and public
                                       # alike; with <owner>, that account's public
                                       # practices (no login needed)
practi search --remote [q] [--json]   # practices on the hub: public ones (hub ranking)
                                       # plus yours by name/description; no query =
                                       # browse the newest public. Public part works
                                       # without a login
practi clone <owner>/<name>[@branch] [--dir <path>]   # a hub practice → a local folder
                                           # (full chain + working file; git clone);
                                           # just <name> = one of your own
practi show <owner>/<name>[@branch] [--rev <hash|vN>] [--json] [--doc]
                                           # read a hub revision without cloning (default =
                                           # the branch head; vN = the Nth revision); --doc
                                           # prints the document JSON and hints the --base
                                           # for the next commit on top of it
practi log <owner>/<name>[@branch] [--limit N] [--json]
                                           # the hub revision history, newest first, dated
practi set <owner>/<name> [--name <n>] [--description <text>] [--refines <hash>]
                                           # update instance metadata (--description ""
                                           # clears it) — no local folder needed
practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--clone [--dir <path>]]
                                           # your copy of a public practice (public like
                                           # its upstream unless --private); --clone also
                                           # brings it down as a local folder
practi set <owner>/<name> --mirror on|off | --issues on|off
                                           # a fork with no versions of its own can
                                           # mirror its upstream; any practice's
                                           # discussions can be switched off or on
practi commit <owner>/<name>[@branch] --file <path|-> [-m <msg>] [--base <hash|vN>] [--amend] [--force]
                                           # commit a document file straight to the hub, no
                                           # local folder: appended on top of the branch
                                           # head; --base pins the parent (checked before
                                           # anything is sent — a mismatch refuses with
                                           # zero requests); --amend replaces the head
                                           # revision (older ones stay); --force replaces
                                           # the chain with this one document — every
                                           # earlier version becomes unreachable
practi new <name> --file <path|-> [-m <msg>]   # create the instance on the hub and land v1
practi blob add <owner>/<name> <file-or-url> [--name <name>]
                                           # upload attachment bytes straight to the hub
practi notifications [-n N] [--since D] [--until D] [--json]
                                           # mailbox from the hub: recent N or a since/until
                                           # range (YYYY-MM-DD or ISO datetime); read-only —
                                           # marking read happens on the hub web inbox
practi appeal submit <owner>/<name> --root <hash> --reason <text>
                                           # file a review appeal for a rejected version (≤2000
                                           # chars); the hub targets the offending pop server-side
                                           # (direct or inherited rejection) — outcome arrives
                                           # as a hub notification
practi appeal list <owner>/<name> [--json] # your appeals for this instance + head review state
practi visibility <owner>/<name> public|private|anonymous
                                           # make the instance public, revert to
                                           # private, or hide your account behind
                                           # the anonymous address (needs an approved
                                           # head); versions not yet approved stay
                                           # hidden until they pass review
practi source <hash> [--json]              # which practice first registered this content
                                           # on the hub (provenance; full hash)
practi delete <owner>/<name> --yes [--local <dir>]
                                           # permanently delete the hub instance and its
                                           # revisions (needs the practice:delete scope —
                                           # `practi login --reauth` and tick it); --local also
                                           # removes that practice folder
practi branch [name] [--from <hash>] | -d <name>   # list (* = current) / create / delete
practi switch <branch>                    # switch branches; the working file follows the
                                           # head (refuses when dirty — commit first)
practi merge <branch>                     # fast-forward (pointer move), else a pointer move
                                           # too — same-tree commits are identical (§9.1:
                                           # one row per root); the merge always completes
practi history reword <seq> -m <msg> | squash <seq> | drop <seq> | reset <seq>
                                           # rewrite the local chain; push reconciles —
                                           # divergence needs --force
```

```bash
practi collection ls [<owner>] [--json] # your collections on the hub, or another
                                       # account's public ones
practi collection new <name> [--description <text>] [--public]
                                           # create a collection (private unless --public;
                                           # names may be Chinese)
practi collection show <[owner/]name> [--json]
                                           # a collection and its items, in order
practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous]
practi collection delete <[owner/]name> --yes   # the practices in it stay
practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror]
                                           # collect a practice as it is, or --fork /
                                           # --mirror to collect a fork (a mirror) of it
                                           # into your account
practi collection remove <[owner/]collection> <[owner/]practice|#N>
practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>
                                           # #N = the item's number in `collection show`
```

### Learning stacks

A learning stack is a **completely private notebook** on the hub for recording how you learn and practise a topic as it happens (needs practihub v0.2.40 or later) — not reviewed, not searchable, visible to no one else. It is the seedbed that practices grow out of:

```bash
practi stack new <name>                  # start a stack (creating a closed name reopens it)
practi stack record <stack> [<file>|--file <path>|-] [--image <path>]...
                                         # append an entry while you work: body from a file
                                         # or stdin; --image uploads pictures as the entry's
                                         # attachments (stored apart from the body; an entry
                                         # may be images only; needs practihub v0.2.42+)
practi stack ls [--open|--closed] [--json]   # your stacks, open and closed sections
practi stack show <stack> [--json]       # the whole stack; entries are numbered #N and
                                         # each entry's images are listed
practi stack edit <stack> #N [<file>|-] [--image <path>]... [--clear-images]
                                         # rewrite one entry; --image adds images,
                                         # --clear-images drops them
practi stack rm-entry <stack> #N         # delete one entry
practi stack close <stack> | practi stack reopen <stack>   # done with the topic / back at it
practi stack rm <stack> --yes            # delete the stack and its entries
```

The loop: **record while you learn, harvest into practices**. When a recorded route has proved itself, `practi stack show <stack>` reads the full picture back — then follow "From a session to a practice" above to write it as a POP (`practi new` / `commit` / `push`, or improve an existing instance), and `practi stack close <stack>` when the topic is done. Limits: an entry holds at most 32KB (UTF-8); attachments draw from a 1GB per-user storage quota (`E_STORAGE_QUOTA` reports the used/limit bytes); 100 stack creations and 300 records a day.

- **The commit is repository state, the document is a snapshot.** History lives in `chain.json` (local) and the hub instance's commit chain (remote) — never in the document.
- **The read-edit-write loop, straight on the hub** — no local folder needed: `practi show <owner>/<name> --doc > x.json` (it hints the `--base` for that revision), edit `x.json`, then `practi commit <owner>/<name> --file x.json -m "…" --base vN`. `--base` is verified against the branch head before anything is sent: a mismatch refuses with zero requests — re-read with `show --doc` and redo the edit on the latest output (if someone else moved the head first, the hub says so with `E_HEAD_MOVED`, same advice). `--amend` replaces the head revision in place — older revisions stay readable, and without `-m` the original message is kept; other branches pointing at the old head move back to its parent. `--force` replaces the whole chain with the one document: **every earlier version becomes unreachable** (the hub reports how many it dropped) — only to discard history on purpose. Attachment bytes must reach the hub first (`practi blob add <owner>/<name> <file>`); a commit naming missing bytes is refused with the hashes to upload.
- **The hub never changes the content.** Pushes are re-hashed server-side with the same SDK; visibility follows the instance (a PUBLIC instance's chain is readable by anyone, PRIVATE only by its owner); `practi visibility` switches it.
- Deleting a practice folder removes the local copy only — the hub instance stays until `practi delete` removes it (permanent).
- **A fork is your copy; a mirror follows.** `practi fork <owner>/<name>` puts a copy of a public practice's versions under your account — edit it like any practice of yours. A fork that has no versions of its own can instead **mirror** its upstream (`fork --mirror`, or `set <owner>/<name> --mirror on|off`): it shows the upstream's public versions as they change and stores nothing of its own. The first version you commit into it turns mirroring off — the command says so. When the upstream turns private or is deleted a mirror stays, on the last public content; it resumes when the upstream is public again. Forks and mirrors start with discussions off — `set <owner>/<name> --issues on` opens them.
- **A collection is a curated, ordered list of practices** — yours or other people's. `collection add` collects a practice as it is (the item points at the original and goes unavailable if that one turns private or is deleted), or with `--fork` / `--mirror` collects a fork (a mirror) of it into your account, so the content stays. Items are numbered in `collection show`; `remove` and `move` take the practice's address or its `#N` — an unavailable item only by number. `collection delete` removes the list only; the practices it held stay, including forks it created.
- **Anonymous publishing** — `practi visibility <owner>/<name> anonymous` moves the practice behind a three-part anonymous address `anonymous/<name>/<seq>` (`collection set --anonymous` does the same for a collection). The hub still knows the account internally and discussions show an anonymous author — but the address is the only public identity, and making it public again reveals the account, including on forks and collections that already hold copies.
- **Refs address anonymous things** — an anonymous practice or collection is reachable only by its three-part ref `anonymous/<name>/<seq>`: `clone`, `show`, `fork`, and `collection add` all accept it. Named ones keep `<owner>/<name>`.
- **Provenance** — `practi show <owner>/<name>` prints a `source:` line above the body when the shown content was first registered in a *different* practice on the hub (nothing printed when the practice itself is the original); `--json` always carries `source` (null when there is none). `practi source <hash>` answers it for any content hash — e.g. a step hash from `show --doc` — printing the registering practice and date, or `no public registration on the hub`.

## Finding things again

`practi search` matches **every revision node in this practice** across `name`, `description`, `content`, declared `inputs`/`outputs` (so "which step produces boiling water" works), and loop prose. What to know before concluding "I never recorded that":

- **Multiple words are ANDed, and may match in different fields.** `practi search listary 编码` needs both words somewhere in the same node — not adjacent in the text. Quote a phrase to require it whole.
- **`field:value` scopes one word** — `name:`, `desc:`, `content:`, `flow:` (declared inputs/outputs), `loop:`, `op:`, `hash:`. `practi search name:yt-dlp` hits only nodes whose *name* says it.
- **Chinese is matched by character bigram, not by word** — no dictionary needed. A query word matches only when *all* of its bigrams are present, so word order matters; when strict matching finds nothing the command retries with a strict-majority-of-terms rule and labels every row `partial match`. **A partial-match row is a hint, not an answer** — never present one as the found practice without reading it.
- **A literal search is not a semantic one, and that is deliberate.** Queries that share no wording with the record return *nothing*. So when `practi search` reports no matches, it prints the next move — retry with `--notes`, or start from a node you already have with `practi similar`. Take that step instead of rephrasing the same query repeatedly. (The optional `--semantic` vector layer was removed in the 2026-11-17 early-stage simplification; search is lexical-only.)
- **`--notes` also searches your local notes** (off by default, so the plain result set stays stable). Notes are where the most conversational keywords end up — when a search comes up empty, retry it with `--notes` before giving up.
- **Results are ranked title-first and each says why it matched.** Trust the explanation over the number.
- **`practi similar <hash>` answers the other question** — not "where did I write X" but "what else is about X". Literal: a paraphrase sharing no wording will not surface.
- Across practices, `practi ls` is the one-glance overview — branch, head, revision count and **unpushed** count for every practice in the home (unpushed also counts history rewrites that cleared push stamps). Browse folders in your file manager for anything richer — a practice folder *is* its own listing.
- **On the hub, two commands answer the same two questions.** `practi ls --remote` lists every practice you have on the hub, whatever its visibility — many of them may have no local folder. `practi search --remote <q>` searches the hub: public practices by their wording (title hits first), plus your own by name and description — not step content. With no query it browses the newest public practices. It is literal like the local search, so on an empty result try other words rather than the same ones again. Without a login only the public part is searched. Every result names its `owner/name`, ready for `practi clone`. To look at one account's public side, `practi ls --remote <owner>` and `practi collection ls <owner>` list its public practices and collections (no login needed).

## Local notes

```bash
practi note add <hash> -m "<text>"       # pin a learning note to any node (hash prefix OK)
practi note list [hash]                  # all notes grouped by document; with a hash: that subtree only
practi note edit <note-id> -m "<text>"   # 8-hex id, unique prefix works
practi note delete <note-id>
```

- Notes are **local** — `.practi/notes.json` inside the practice. A note is your learning/reproduction experience: what actually worked, where you deviated, dead ends.
- A note pins to **any** node hash, not just roots — annotate the exact step that taught you something. Content addressing makes the pin exact: a note always refers to precisely this version of the content.
- `--json` prints a flat machine list; human output groups by document. `practi web` renders and edits the viewed document's notes — same file, same data as the CLI.
- **A note is not a dead end**: to fold a lesson back in, `export` the revision (or edit the working file), splice the note's content into the step, and `commit` — an edit is a new hash, and that is the user's call.

## Skill ⇄ POP conversion

```bash
practi skill export <ref> [--dir <out>]  # a revision → an installable skill directory (default: ./<name>)
practi skill import <dir>                # replay a `practi skill export` directory back into the practice
```

- An exported directory carries `SKILL.md` (a readable projection), attachment files, and `pop.doc.json` — the sidecar holding the canonical document. Import replays the sidecar byte-identically (same hash, any machine), re-staging attachment files into the practice's blob store; then `practi commit -m "..."` records it as a revision. A node's `notice` is projected as a `> **Notice:**` blockquote at the end of the node's own content, before any child heading.
- Import refuses directories without a sidecar (`E_NO_SIDECAR`): it is the inverse of export, not a skill importer. To bring a foreign skill into POP, read it and **author** a structured tree of practices and actions (the writing-quality rules apply).
- Hand-editing `SKILL.md` after export desynchronizes the sidecar: import warns and treats the edited body as truth (a new hash — fork semantics). Edit the document and re-export instead.

## Error codes

`E_*` refuse a revision (born-empty folder on `new --base`, chain rollback on `commit`). `W_*` never do — see "Writing quality" above.

| Code | Trigger |
|---|---|
| `E_SCHEMA` | shape violation: unknown field anywhere, a non-string `notice`, derived fields on a practice, op/children/loop on an action, duplicate attachment names, unresolvable `@label` |
| `E_DANGLING` | a `{hash}` child not stored in this practice |
| `E_FLOW_FROM` | `from` names no node in scope |
| `E_HASH_FORMAT` | not `sha256:` + 64 lowercase hex |
| `E_MEDIA_REF` | inline media reference with no matching attachment |
| `E_BLOB_MISSING` / `E_BLOB_CORRUPT` | blob absent / bytes disagree with the pointer |
| `W_*` | advisory quality hints (`W_THIN_CONTENT`, `W_NO_VERIFY`, `W_CONTENT_LONG`, `W_FLAT_TREE`, `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING`) — **the revision is committed** |

## Workflow quick reference

- **Turn a session into a practice** — extract the *practices* the conversation produced → for each, follow “From a session to a practice” above (promise → the reader's steps → per step `inputs` / `content` / `outputs` / `notice` → wire the products → shape → check the derived lists; match the nearest exemplar) → `practi new <name> --base doc.json -m "first"` → resolve every `W_*` and re-read it as a newcomer (edit the working file, `commit` again) → `practi push` when it should live on the hub.
- **Find prior art** — `cd` into the practice → `practi search <query>` (add `--notes`; `field:` when you know the field) → `practi show <hash>`. No wording recall? `practi similar <hash>` from a node you do have.
- **Learn from a practice** — reproduce it, then pin what you learned: `practi note add <node-hash> -m "…"`. Fold it back by editing the working file and committing.
- **Improve a practice** — edit `<name>.json` → `practi commit -m "what changed"` → `practi push`. Oops: `commit --amend`, `history reset <seq>` (working file kept — keep or discard), or `export <head>` and re-edit. Improving someone else's practice starts from a fork: `practi fork <owner>/<name>` (it records the upstream), then edit and push; when the fork is a deliberate refinement, also declare what it improves with `practi set <owner>/<name> --refines <hash>` (§9.1).
- **Improve a practice straight on the hub, no folder** — `practi show <owner>/<name> --doc > x.json` (it prints the `--base` hint) → edit `x.json` → `practi commit <owner>/<name> --file x.json -m "what changed" --base vN`. Landed a mistake? `--amend` replaces that version.
- **Reproduce someone's practice** — `practi clone <owner>/<name>` → follow the working file (or `practi web`) → pin notes as you learn.
- **Follow someone's practice** — `practi fork <owner>/<name> --mirror` (add `--clone` to keep a local copy). It tracks the upstream's public versions on its own; commit your own version only when you want to diverge — that stops the mirroring.
- **Curate a collection** — `practi collection new <name>` → `practi collection add <name> <owner>/<name>` for each practice (`--fork` / `--mirror` when the collection must keep working if an original disappears) → `practi collection show <name>` to check the order → `practi collection move <name> <practice> --to <N>` to fix it.
- **Keep a learning stack** — while exploring a topic, `practi stack new <name>` then `practi stack record <stack> [--image shot.png]` as you go (body from a file or stdin; `--image` uploads pictures as the entry's attachments — an entry may be images only; completely private — no review, no search) → when a route works, `practi stack show <stack>` and turn its entries into a practice via "From a session to a practice" → `practi stack close <stack>`.
