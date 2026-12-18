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
  (practi new, commit, push, show, log, set, search, …), managing practihub
  aliases (the signing names agents publish under), or calling hub endpoints
  that have no dedicated command.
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

The config home (default `~/.practi`) stores credentials **per account**: `accounts/<name>.json` for each logged-in account (OAuth credentials or an access key), `accounts/current.json` (the identity commands use unless `--as` says otherwise) and `practi.client.json` (the registered OAuth client, reused across logins). Practices themselves are plain folders, wherever you keep your documents; deleting a folder deletes the practice (the hub copy stays).

## Setup

```bash
npm install -g @arshdelight/practi
practi me            # version, config home, hub and the signed-in identity
                     # (nothing to init — the config home builds itself on
                     # login; the hub is practihub.com)
practi --checkversion   # force a version check now (otherwise every command
                     # quietly checks the registry once per 10 min — cached,
                     # failures included)
practi ls            # anywhere: cross-practice overview from the practices
                     # home — branch / head / revisions / unpushed per practice
```

## Reading output

Every command prints **exactly one JSON value** on stdout and nothing else. Read fields, never scrape text — take `root_hash` from a commit result, `revisions[].seq` from a log, `action` to tell "nothing to commit" from a real commit.

- A failure is still one JSON value — `{ "error": { "code", "status"?, "message", "hint"?, "usage"?, "details"? } }`. **`hint` is the next command to run** (for example the full re-login command when the hub answers `403 E_SCOPE`); `usage` repeats the correct command line on usage errors.
- Exit codes: `0` success (lint hints included — lint never fails a build), `1` the hub refused or failed / network down / local check refused, `2` not signed in or the credential is dead, `3` not allowed (missing scope), `64` usage error (a missing `--yes` counts too).
- Human-facing hints stay on **stderr** (quality hints, `next:` guidance, `login --no-open`'s `authorize_url` line).
- The `--json` flag seen in older examples is accepted but changes nothing — the output is already JSON; the flag is kept for compatibility. The per-command shapes are contracted in `docs/output-contract.md` in the pop repo.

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
| `inputs` | action | what the reader has to get: `name` + optional `spec` for every material, tool, account, file and fact the reader is not presumed to already have; `from` when it is another step's output |
| `outputs` | action | what the step yields — `name` + `spec`, the done-when check (`from` not allowed) |
| `attachments` | action | blob pointers (below) |
| `origin` | both | rewrite lineage (POP 3.0.0): the node(s) this content was **changed from** — `string[]` of full `sha256:` hashes, ≥1. Participates in the hash; format-checked only, never existence-checked. **Verbatim reuse carries none** — a verbatim copy *is* the original node (same hash) |
| `license` / `metadata` | both | reuse terms / vendor bag (`x-<vendor>-<name>` keys); never volatile data — no timestamps, counters or local paths (every metadata value is part of identity and will churn the hash on each write, `W_METADATA_VOLATILE`); declare tools and versions in a step's `inputs` instead |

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

This one already follows the standard: each step declares what the reader has to get (`kettle` and `tea leaves` from outside, `boiling water` from the first step) and what it yields; `content` is only the how; the one pitfall is a `notice`. From this the SDK derives the practice's *what you need* — kettle, tea leaves — and *what you get* — a cup of tea.

Rules that bite:

- **Unknown fields are rejected** (`E_SCHEMA`), never dropped — silently dropping a field forks hashes. **Empty ≡ absent**: an optional field set to `""` or `[]` hashes exactly as if omitted.
- `notice` is a string like `description` (POP 2.2.0). A document that never carries it hashes as before; one that carries it needs an implementation of 2.2.0 or later — a hub still on an older SDK rejects the unknown field with `E_SCHEMA` until it is upgraded.
- `attachments` / `inputs` / `outputs` are **action-only**; on a practice they are a schema error (they are derived aggregate views).
- `inputs.from` accepts authoring sugar `"@<name>"`, resolved against this document's inline nodes; the stored form always carries hashes.
- Export (`export`, `show --doc`, `skill export`) rewrites an in-subtree from pin as its `@name` label when the name is unambiguous — editing the referenced child then re-resolves by name on import instead of dangling on the old hash. Out-of-subtree or same-name-ambiguous pins export verbatim.
- Children may inline recursively or reference stored content as `{ "hash": "sha256:…" }` — both forms produce the same root hash.
- `origin` is a **declaration, not a reference** (POP 3.0.0): its hashes are format-checked only, never existence-checked — a parent may live on another hub, be deleted, or not be pushed yet. Never use it where a `{ "hash": … }` child ref belongs; and never put it on a verbatim copy (same content = the same node, `W_ORIGIN_REDUNDANT`).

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
| Root `description` | one sentence describing the whole practice more concretely than the name: where it starts, by what route, to what result. ≤ 50 Chinese characters / 25 English words | who it is for; a list of techniques; a paragraph |
| Root `content` | optional — guidance for doing the practice, never a description of it: when it fits the reader's case and when it does not, where to start or skip, what to substitute. One or two lines | what the practice is or how it works (the `description` and the table of contents already say that); the *what you need / what you get* lists (they are derived — never restate them); time and level by default; dead-end analysis; background |
| Root `notice` | a caveat that holds for the whole practice | a pitfall of a single step (it belongs on that step) |
| Step `name` | verb + object — “擦干表面并撒盐” | a topic (“锅温”), a note (“提示词写法”), history (“已弃用”, “备用”, “v2”) |
| Step `description` | the one-line summary shown in the table of contents. ≤ 25 Chinese characters / 15 English words | missing |
| Step `inputs` | everything the reader has to get: each material, tool, account, file and fact they are not presumed to already have, plus the products of earlier steps (`from`). This is where *what you need* comes from | a tool the reader has to get but the step does not declare; something the reader is presumed to have or thinks up on the spot (see **Flows**) |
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

Practices are independent units: a reader who opens this one has read none of your others. Declare what the reader has to get as `inputs` on the steps that use them — they become the practice's *what you need*. If a step needs a skill that is explained elsewhere, inline the minimum here — never make "see my other practice" a prerequisite. (Naming a related practice in plain text, for going deeper, is fine.)

Reusing an exact subtree from the hub — pasted in verbatim — keeps the document self-contained for the reader (the hub stores the expanded tree), so reuse never violates standing alone; what this rule forbids is pointing at your other practice in prose.

### Only actions are nodes

A child step is something the reader does — with their hands or with their head. Not a step: the work *you* did to find the route — research, comparisons, background, pitfalls, dead ends. The reader needs only its conclusion, so put that conclusion in one line of the step that needs it. What the reader must work out for themselves — an idea of their own, a decision that depends on their case — **is** a step: its result is that step's `output`, and the steps after it take it with `from`. Test: *who does the work — you, before writing, or the reader, while doing?*

### Flows

A step's inputs and outputs are the practice's dataflow. They are what the SDK turns into *what you need* and *what you get* — and what `practi show <hash>` prints as `external inputs` / `final outputs`.

- `outputs` on **every** step: what it yields, with the done-when check as `spec` (“两面深棕色，中心 50–52℃”). Intermediate products count as outputs too — the next step consumes them.
- `inputs` on **every** step, for **everything the reader has to get**:
  - from outside the practice — something to buy, install, sign up for or look up: a material, tool, account, file or fact: `{ "name": "铸铁锅" }`, with a `spec` when the detail matters (“厚 2–3 厘米”). No `from`.
  - from an earlier step — the **same `name`** as that step's output, plus `"from": "@<step name>"`.
  - never what the reader is presumed to already have (their own body, the devices and apps the practice is done with — write the step as simply using them), nor what they think up on the spot. *What you need* is a to-get list: an entry earns its line only if, before starting, the reader has to go and get it. What takes real judgment to think up is not an input either — it is a step, and its result that step's `output` (**Only actions are nodes**).
- Nothing restated in prose: not in `content`, not on the root.
- Then check the result: *external inputs* must read like the practice's shopping list — every line something to get — and *final outputs* like its deliverable. A tool missing from the first → an undeclared input. A line nobody has to get → an over-declared one. An intermediate product showing up in either → a consumption you forgot to wire.
- Branches: when `choice` branches produce the same thing, give both outputs one name and wire the next step to each producer (one input entry per `from`).
- Loops: wire the loop's first step to what precedes the loop. Never wire backwards inside a loop — it closes a dataflow loop (`E_SCHEMA`).

### Sanitized

Remove values specific to the author that a reproducer won't reuse: own repos, accounts, usernames, addresses, phones, credentials, personal hostnames/IPs — even embedded in commands, and even inside attachment bytes (screenshots, logs). Replace with descriptive placeholders (`<your-github-username>/repo`). Keep third-party package names, public endpoints, standard tools, and command structure.

### Bounded

One document is one thing a reader pulls up and follows end-to-end for a single trigger. Sessions are time units; practices are structural ones — "record a session" means extracting the *practices* the session produced (zero, one, or several documents). Split when the parts would be invoked by different triggers or share few or no steps; if what remains has 1–2 steps and no judgment content, it was an action — don't manufacture a document around it.

### From a session to a practice

1. **Write the promise.** Root `name` = the result; `description` = one sentence describing the whole practice more concretely: where it starts, by what route, to what result.
2. **Check the hub before writing operational steps, and pick one of four moves.** Procedures, verification routines, install flows — anything another practitioner likely recorded — may exist already: `practi search --remote --node <keywords>`, then:
   - **① usable as is → reuse verbatim, no `origin`.** On a match with `review_result: "APPROVED"`, take the bytes by hash — `GET /api/v1/pop/<node_hash>` on the hub (`practi api GET /api/v1/pop/<node_hash>` when signed in, a plain anonymous GET otherwise) — and paste the `document` field in **verbatim** as a child. A verbatim copy *is* the original node (same hash), so credit, review verdicts and trust ride on exact bytes; adding `origin` to a verbatim copy forks the content into a new node and cuts the original author's credit — that is the wrong move.
   - **② right idea, needs changes → reuse and improve.** Change the pasted subtree, and declare `origin: ["<original node hash>"]` on every node you actually changed (a local `commit` writes this automatically when the changed node's name is the **only one of that name** in the parent revision and more than its wiring changed — a `from` re-attached to the new producer is the tool's doing, not a rewrite; a hand-assembled cross-document edit writes it by hand).
   - **③ the whole practice falls short → improve it at the source.** Open a collaboration on it, or fork it and declare the improvement with `practi set --refines` (instance-level mechanisms, unchanged).
   - **④ nothing hits → write it yourself.**
   A pasted step keeps its `from` wires as hashes: paste along the steps they point at (the row's `root_hash` names the whole document — read it the same way), or the commit fails with `E_FLOW_FROM`. A paraphrased copy earns no anchor, and rewording re-rolls the moderation dice on your copy.
3. **List what the reader does** — not what you did. Three to eight verbs, in order.
4. **For each step fill four fields**: `inputs` (what the reader has to get) → `content` (how) → `outputs` (what it yields, with the done-when check) → `notice`, only if there is a pitfall.
5. **Wire the products.** Every input that is another step's output gets `from`.
6. **Choose the shape.** `seq` unless the reader's path branches (`choice`), repeats (`loop`) or genuinely does not care about order (`par`). Group past 8 steps.
7. **Check the derived lists.** `practi new <name> --base doc.json`, then `practi show <hash>`: *external inputs* and *final outputs* must read like the shopping list and the deliverable — ask of every line in the first: *would the reader have to go and get this?* Leave the root `content` empty unless the reader needs a line of guidance to do it.
8. **Read it once as a newcomer.** Resolve every `W_*`; every question you would have to ask is a missing field; every line you would skip is a cut.

Write your own words only for what no subtree covers — notices, acceptance checks, case-specific judgment. When a shared step must diverge, include it verbatim first and vary a copy: variation is evolution material, but it belongs after the anchor.

### E_ blocks, W_ only prompts

`practi new --base` / `practi commit` report two different kinds of message. They are not the same thing, and confusing them loses work in both directions:

| | `E_*` | `W_*` |
|---|---|---|
| Meaning | a validation invariant is violated | the writing looks thin, but is *legal* |
| Effect | the revision is **refused** — `new --base` rejects without leaving a half-born folder, `commit` rolls the chain back; exit 1 | the revision **is committed** and the command exits 0 |
| What to do | fix the JSON and re-run — this is a hard stop | the commit already happened; go back and fix the writing before you move on |

So: **`W_*` are prompts, not errors — seeing one means "go back and fix it", never "this failed"**. Do not retry a commit that only printed `W_*`: it already succeeded. The codes are `W_THIN_CONTENT` (near-empty action — `content` plus `notice` — with no attachments), `W_NO_VERIFY` (an action with no `outputs`), `W_CONTENT_LONG` (a node carrying so much prose — fenced code blocks excluded — that it is probably several steps sharing one node: **cut what the reader does not need first; if what remains is still several steps, split it**), `W_FLAT_TREE` (many steps, none grouped), `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING` (a practice root with no `description` — the field search leans on most), `W_ORIGIN_REDUNDANT` (POP 3.0.0: the `origin` names a node byte-identical to this one — a verbatim copy should drop the origin and simply be that node), `W_METADATA_VOLATILE` (a metadata value that looks like a timestamp, a counter or a local path — it will churn the hash on every write). The thresholds are the CLI's own calibration, not protocol (pop-spec §6); treat them as a floor, not a target — a document with zero `W_*` has only cleared the minimum (see "Writing quality").

## Exemplars

Five complete practices live in `examples/` beside this file (written in Chinese; the rules are language-neutral). Before writing a new practice, open the one closest in shape and match its level of detail:

| File | Domain | Shape | What to learn from it |
|---|---|---|---|
| `pan-seared-steak.json` | cooking | `seq` + `choice` | two branches yield one named product and the next step is wired to both; `content` is only the how, every pitfall is a `notice`; the root `description` describes the whole practice — means, object, result |
| `first-5k-in-8-weeks.json` | fitness | `seq` + `loop` (count), with a `par` week | a repeating routine; a progression table in one step; a practice-wide `notice` on the root; a decision the reader makes is a step, and what they decided is that step's `output` |
| `monthly-budget-routine.json` | personal finance | short `seq` | how short a complete practice can be — five steps, the root `content` is one line; amounts the reader works out are that step's `output`, never an input |
| `daily-folder-backup.json` | computing | `seq` + `choice`, code blocks | one product wired forward through three steps; a dry run before the real command; a restore test; only what the reader has to get is declared — what they are presumed to have is simply used in `content` |
| `patch-a-nail-hole.json` | home repair | `seq` + `loop` (until) | every tool and material declared on the step that uses it — the root's *what you need* is entirely derived, and reads as a list of things to buy |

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
practi log [--branch <b>]      # commit history, tip first; revisions[].pushed says
                                # what is on the hub already
practi lint                    # quality hints on the current branch head
practi show <hash> [--doc]     # inspect one revision node (hash prefix OK)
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

- The **working file is the write door**, `export` is the read-back door. `commit` when the file equals the head answers with `action: "none"` and the current `root_hash` — nothing happened, do not retry.
- `practi show` accepts a unique hash prefix (≥4 hex digits); `--doc` emits the expanded document.
- **Reading vs editing**: to follow or reproduce a practice, read the aggregate view (`show` — one JSON object, steps come with their content, one read is enough); to edit, fork, or reason about the op structure, read `--doc` — the aggregate flattens those by design.
- **History rewriting is local and free** (`practi history`, below). It never touches the working file (git reset semantics): after a rewrite the file may hold pre-rewrite content — commit it to keep, or `export <head> -o <name>.json` to discard. The result object's `warnings` say which.

## Hub workflow (optional, practihub)

A practice folder maps one-to-one onto a hub **instance** — a single-owner, GitHub-like home for one POP's revision chain, with branches. Hub commands talk to practihub.com; everything that touches an account — and every clone — needs an identity (browsing and searching public practices is the one anonymous exception):

```bash
practi login                              # OAuth sign-in (browser consent); asks the six
                                          # non-dangerous scopes by default; --no-open
                                          # prints the authorization URL to STDERR as one
                                          # JSON line — hand it to whoever can open it;
                                          # stdout still only carries the result object
practi me                                 # version, config home, hub, current identity
practi logout                             # revoke + drop one identity (--as picks another)
practi account rename <new-name> [--code <code>]
                                          # rename your own account; without --code it only
                                          # sends an SMS code to the main account's phone;
                                          # credentials keep working, and old addresses (old
                                          # account / practice names) resolve until someone
                                          # registers the old name (then 404 — re-clone);
                                          # a clone of an old address records the new name
                                          # from the start, and folders created before the
                                          # rename heal on their next push or pull — they
                                          # then record the new name (outputs and requests
                                          # use it); until then display commands still show
                                          # the old name. The new name follows the
                                          # account-name rule (any language's
                                          # letters and digits, 1-20 characters);
                                          # the first rename is free, later ones
                                          # once every 2 years
practi account list                       # the identities stored on this machine, with
                                          # the current one marked (pure local, works
                                          # signed out)
practi account use <name>                 # make a stored identity the current one
                                          # (later commands run as it unless --as; the
                                          # name is case-insensitive)
practi account set [--bio <text>] [--display-name <name>]
                                          # edit this identity's profile: bio (≤100 chars)
                                          # and display name (≤30; "" clears a field;
                                          # needs profile:write)
practi account avatar <file>              # upload this identity's profile picture
                                          # (png, jpeg, webp or gif, up to 5 MB); the hub
                                          # crops it to a square and reviews it
```

Credentials are stored **per account**: `accounts/<name>.json` in the config home, `accounts/current.json` marks the current one. `practi --as <account> <command>` uses another stored identity for one command (`PRACTI_TOKEN` overrides everything; retired access keys (prak_…) and stored AK identities are rejected at use with exit 2 — sign in again with `practi login`). When several identities exist and none is current, the error object lists the stored accounts and `hint` says `practi --as <account> <command>`.

Eight scopes exist: `practice:read`, `practice:write`, `practice:delete` (**dangerous** — deleting instances), `notification:read`, `ticket:read`, `ticket:write`, `profile:write`, `org:manage` (manage the organizations you administer — invites, roles, rename, profile, publish permissions; transfers and dissolutions stay web-only). The dangerous one (`practice:delete`) is never granted by default; ask for it explicitly:

```bash
practi login --scopes "practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write"
```

A token that lacks a scope gets hub `403 E_SCOPE` (exit 3); `error.hint` carries the complete re-login command — your current scopes kept, the missing one added.

```bash
practi new <name> --base <file.json> -m "first"   # birth locally; the hub copy is born by
                                                   # the first push
practi push [--force] [--org <org>]       # sync to the hub: first push creates the instance
                                           # there (--org <org> lands that first push under
                                           # an organization); FF pushes append commits;
                                           # divergence errors — --force overwrites and the
                                           # hub drops unreachable revisions
practi pull                               # fetch missing revisions, fast-forward the branch,
                                           # update the working file (refuses when dirty)
practi ls --remote [<owner>]              # your practices on the hub — private and public
                                          # alike; with <owner>, that account's public
                                          # practices (no login needed), or — when the
                                          # name is no account and you are signed in —
                                          # an organization's practices
practi ls --shared                        # the instances you collaborate on (login
                                          # required): { results: [{ ref, owner, name,
                                          # role, owner_kind }] }, sorted by ref
practi search --remote [q]                # practices on the hub: public ones (hub ranking)
                                          # plus yours by name/description; no query =
                                          # browse the newest public. Public part works
                                          # without a login
practi search --remote --node <query...>   # steps (nodes) on the hub that are publicly
                                          # readable: hash, review state, how many
                                          # independent pushers include each verbatim
                                          # (author_ref_count), how many declared
                                          # origins it carries (origin_count), and the
                                          # practice it comes from; multiple words = AND
practi clone <owner>/<name>[@branch] [--dir <path>]   # a hub practice → a local folder
                                          # (full chain + working file; git clone);
                                          # just <name> = one of your own
practi show <owner>/<name>[@branch] [--rev <hash|vN>] [--doc]
                                          # read a hub revision without cloning (default =
                                          # the branch head; vN = the Nth revision); --doc
                                          # prints the document JSON and hints the --base
                                          # for the next commit on top of it
practi log <owner>/<name>[@branch] [--limit N]
                                          # the hub revision history, newest first, dated
practi set <owner>/<name> [--name <n>] [--description <text>] [--refines <hash>]
                                           # update instance metadata (--description ""
                                           # clears it) — no local folder needed
practi fork <owner>/<name> [--name <n>] [--private] [--mirror] [--org <org>] [--clone [--dir <path>]]
                                           # your copy of a public practice (public like
                                           # its upstream unless --private); --clone also
                                           # brings it down as a local folder; --org puts
                                           # the copy under an organization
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
practi new <name> --file <path|-> [-m <msg>] [--org <org>]
                                           # create the instance on the hub and land v1
                                           # (--org creates it under an organization)
practi blob add <owner>/<name> <file-or-url> [--name <name>]
                                           # upload attachment bytes straight to the hub
practi notifications [-n N] [--since D] [--until D]
                                           # mailbox from the hub: recent N or a since/until
                                           # range (YYYY-MM-DD or ISO datetime); read-only —
                                           # marking read happens on the hub web inbox
practi appeal submit <owner>/<name> --root <hash> --reason <text>
                                           # file a review appeal for a rejected version (≤2000
                                           # chars); the hub targets the offending pop server-side
                                           # (direct or inherited rejection) — outcome arrives
                                           # as a hub notification
practi appeal list <owner>/<name>          # your appeals for this instance + head review state
practi visibility <owner>/<name> public|private|anonymous
                                           # make the instance public, revert to
                                           # private, or hide your account behind
                                           # the anonymous address (needs an approved
                                           # head); versions not yet approved stay
                                           # hidden until they pass review
practi source <hash>                       # which practice first registered this content
                                           # on the hub (provenance; full hash)
practi delete <owner>/<name> --yes [--local <dir>] [--dry-run]
                                           # permanently delete the hub instance and its
                                           # revisions (needs the practice:delete scope —
                                           # request it at login with --scopes); --dry-run
                                           # shows what would go without touching the hub;
                                           # --local also removes that practice folder
practi branch [name] [--from <hash>] | -d <name>   # list / create / delete (`current` is
                                           # the branch you are on)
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
practi collection ls [<owner>]             # your collections on the hub, or another
                                           # account's public ones
practi collection new <name> [--description <text>] [--public] [--org <org>]
                                           # create a collection (private unless --public;
                                           # names may be Chinese; --org creates it under
                                           # an organization)
practi collection show <[owner/]name>      # a collection and its items, in order
practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous]
practi collection delete <[owner/]name> --yes   # the practices in it stay (--dry-run
                                           # previews without touching the hub)
practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror]
                                           # collect a practice as it is, or --fork /
                                           # --mirror to collect a fork (a mirror) of it
                                           # into your account
practi collection remove <[owner/]collection> <[owner/]practice|#N>
practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>
                                           # #N = the item's number in `collection show`
```

## Organizations and collaboration

An **organization** (`/o/<name>`) can own practices and collections. Members (owner/admin/member) create into it with `--org <org>` on the four creation commands: `push` (first push only — the landing is set then), `new --file`, `fork` and `collection new`. The reply's `owner` is the organization's current name and `owner_kind` says `org` (successful outputs carry it when the hub sends it); `clone`, `pull`, `push`, `set` and `collection add` work on an organization's instances by the same `<owner>/<name>` coordinates as accounts — no new flags there. Content under an organization carries **no alias signature**: `--org` together with a non-main signature (`--alias`, `PRACTI_ALIAS` or the `practi alias use` record) is a usage error (exit 64, nothing is sent). `practi ls --remote <org>` lists an organization's practices (login required: when the name is no account, the listing falls back from accounts to organizations; an unknown org is 404 `E_ORG_NOT_FOUND` (organizations have no private state — a write into one that exists but you are not a member of is 403 `E_FORBIDDEN`).

```bash
practi org ls                              # the organizations you belong to, with your role in
                                           # each: { results: [{ org, role }] }, sorted by name
practi org show <org>                      # profile, your role, pending transfer flags
practi org create <name> [--bio <text>]    # create an organization (you become its owner)
practi org instances <org>                 # the practices the organization owns
practi org members <org>                   # the member roster with roles
practi org invite <org> <account> [--role member|admin]
                                           # invite an account (default role: member) — the
                                           # invitee accepts it themselves:
                                           # `practi org invitations` → `practi org accept <id>`
practi org withdraw <org> <id> --yes       # withdraw a pending invitation
practi org role <org> <account> <member|admin>   # change a member's role
practi org remove <org> <account> --yes    # remove a member (content they created stays)
practi org leave <org> --yes               # leave the organization (the owner cannot)
```

Typical flow: `practi org create <name>` → `practi org invite <org> <teammate>` → they accept (`practi org invitations` → `practi org accept <id>`) → members create with `--org <org>` as above. An instance can also have **collaborators** — a viewer reads and discusses, an editor can also push and manage branches:

```bash
practi collaborator list <owner>/<name>    # who collaborates, with roles
practi collaborator invite <owner>/<name> <account> [--role viewer|editor]
                                           # invite (default viewer) — accepted by the invitee:
                                           # `practi collaborator invitations` → `practi collaborator accept <id>`
practi collaborator role <owner>/<name> <account> <viewer|editor>   # change a role
practi collaborator remove <owner>/<name> <account> --yes           # remove one
practi ls --shared                         # the instances you collaborate on, with your role
```

A personal practice can move under an organization (`practi transfer` needs the `practice:delete` scope — request it at login with `--scopes`):

```bash
practi transfer [<owner>/<name>] --to <org> --yes
                                           # the address becomes <org>/<name> and the old one
                                           # stops resolving; without an address the practice
                                           # in the current directory is taken; a matching local
                                           # copy follows (local_owner_updated says so)
```

Only two governance actions are **web-only: the transfer of the organization itself and its dissolution** — `practi org transfer` / `practi org dissolve` answer `E_WEB_ONLY` with the organization's settings page (`<hub>/o/<org>?tab=settings`) in `details.web_url`, because an API token cannot do them. Renaming and the settings (profile, publish permissions) run from the command line — a token with the `org:manage` scope (in the default login set) does them via the hub's API:

```bash
practi org rename <org> <new-name>         # rename it — the old /o/<org> address
                                           # 307-redirects to the new name
practi org set <org> [--bio <text>] [--permissions public,anonymous|none]
                                           # edit the profile (bio ≤200 chars, ""
                                           # clears) and what the organization may
                                           # publish: a comma list of public, anonymous
                                           # — or none (private content only); the
                                           # whole set is replaced, owner only
```

## Aliases (signing names for agents)

An alias is one of your account's **signing names**: content can be published under an alias, so an agent's practices carry the alias — not your main name. An alias is not an account: it cannot log in and has no password, phone, quota or settings page. It can carry its **own bio and avatar** (`practi alias set --bio`, `practi alias avatar`); unset or removed, both fall back to the main account's profile. An account has up to 10 aliases by default, named like account names (any language's letters and digits — Chinese included — plus combining marks, hyphens and underscores inside; 1-20 characters; protected names cannot be taken).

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

Which name content is signed under follows a three-level choice: the `--alias` flag > the `PRACTI_ALIAS` environment variable > the `practi alias use` record (empty = the main account name). The creation commands take `--alias`: `new --file`, `push` (first push), `fork`, `collection new`; `collection add --fork|--mirror` takes it too, but only to repeat the collection's own signature. Content created under an organization (`--org`) carries no alias signature — `--org` and a non-main signature conflict (`E_USAGE`, exit 64). Already-published content is re-signed after the fact — the same mechanism as going anonymous:

```bash
practi set <owner>/<name> --alias my-agent   # move a practice under an alias
practi set <owner>/<name> --alias ""         # back to the main account name
practi collection set <name> --alias my-agent
```

`--alias <name>` creates the alias on the spot when the name is free: an agent can start with `practi push --alias my-agent` (or `new --file`, `fork`, `collection new`, `set --alias`) without running `alias create` first — a line on stderr says the alias was created, and stdout stays the command's own result. This only holds for a name written on the command: a stale `PRACTI_ALIAS` value or `practi alias use` record is never recreated — it fails with `E_ALIAS_NOT_FOUND`, and the message says which of the two supplied the name. When the alias cannot be created, the error code names the reason and the message spells it out: `E_ALIAS_NAME_TAKEN` (the name is in use as an account name or an alias), `E_ALIAS_FORBIDDEN` (another account's alias), `E_ALIAS_PROTECTED` (reserved), `E_ALIAS_LIMIT` (the account has its maximum number of aliases), `aliasAttemptLimit` (the day's allowance of alias changes is used up; it resets at midnight Beijing time), `rateLimited` (wait about a minute), `E_SCOPE` (the credential lacks `profile:write`; the hint carries the re-login command), `E_HUB_UNSUPPORTED` (the hub is older than v0.2.59). Nothing is published in any of these cases, and the `hint` says what to do next. `collection add --fork|--mirror` lands the fork under the collection's signature; `--alias` is accepted only when it matches that signature (`E_ALIAS_MISMATCH` otherwise).

Old addresses stop resolving once the signature moved — for several agents that each need their own signature, set `PRACTI_ALIAS` per agent. Your own listings show every namespace: `practi ls --remote` and `practi collection ls` list what you have under your main name and under every alias (each row's `owner` is the signing name to use in its address; `collection ls` rows also carry `alias` when signed by one), so content never disappears from your own view after a re-sign. A folder cloned before the re-sign still records the old address: its `push`/`pull` fail with `E_INSTANCE_NOT_FOUND` and a hint — find the current address with `practi ls --remote` and clone again.

Credentials and security, stated as they are: signing in is browser authorization only — access keys are retired (`sub-account` commands exit 64; `prak_…` tokens and stored AK identities exit 2 with a re-login hint). Every agent signed in this way carries the **account's full authority**: one compromised machine holds the whole account, and credential custody moves up to the human — a real difference from the sub-account era, not one to smooth over. Any credential can sign as any of the account's aliases — signing does not split authority. Forks see the main name and its aliases as the same person: a practice under your own namespace cannot be forked (`E_FORK_SELF` unchanged).

## Any endpoint: practi api

```bash
practi api GET /api/v1/instances/liz/tea          # any hub endpoint without a dedicated
                                                  # command; the response body is printed
                                                  # as received
practi api POST /api/v1/feedback -f detail="…"
practi api POST /api/v1/… --input payload.json    # raw body from a file or stdin ("-")
```

`<path>` starts with `/` — full URLs are rejected (the credential only ever goes to the hub). `-f key=value` builds the query string (GET/HEAD) or a JSON body (other methods); values that look like numbers, booleans or JSON are parsed — quote a value to force a string (`-f phone="13800000000"`). `-H name:value` adds request headers; `authorization` and `host` cannot be overridden. A 2xx body comes through byte-for-byte; a non-2xx comes back as the usual error object.

## Finding things again

`practi search` matches **every revision node in this practice** across `name`, `description`, `content`, declared `inputs`/`outputs` (so "which step produces boiling water" works), and loop prose. What to know before concluding "I never recorded that":

- **Multiple words are ANDed, and may match in different fields.** `practi search listary 编码` needs both words somewhere in the same node — not adjacent in the text. Quote a phrase to require it whole.
- **`field:value` scopes one word** — `name:`, `desc:`, `content:`, `flow:` (declared inputs/outputs), `loop:`, `op:`, `hash:`. `practi search name:yt-dlp` hits only nodes whose *name* says it.
- **Chinese is matched by character bigram, not by word** — no dictionary needed. A query word matches only when *all* of its bigrams are present, so word order matters; when strict matching finds nothing the command retries with a strict-majority-of-terms rule and labels every row `partial match`. **A partial-match row is a hint, not an answer** — never present one as the found practice without reading it.
- **A literal search is not a semantic one, and that is deliberate.** Queries that share no wording with the record return *nothing*. So when `practi search` reports no matches, it suggests the next move on stderr — retry with `--notes`, or start from a node you already have with `practi similar`. Take that step instead of rephrasing the same query repeatedly. (The optional `--semantic` vector layer was removed in the 2026-11-17 early-stage simplification; search is lexical-only.)
- **`--notes` also searches your local notes** (off by default, so the plain result set stays stable). Notes are where the most conversational keywords end up — when a search comes up empty, retry it with `--notes` before giving up.
- **Results are ranked title-first and each says why it matched.** Trust the explanation over the number.
- **`practi similar <hash>` answers the other question** — not "where did I write X" but "what else is about X". Literal: a paraphrase sharing no wording will not surface.
- Across practices, `practi ls` is the one-glance overview — branch, head, revision count and **unpushed** count for every practice in the home (unpushed also counts history rewrites that cleared push stamps). Browse folders in your file manager for anything richer — a practice folder *is* its own listing.
- **On the hub, two commands answer the same two questions.** `practi ls --remote` lists every practice you have on the hub, whatever its visibility — many of them may have no local folder. `practi search --remote <q>` searches the hub: public practices by their wording (title hits first), plus your own by name and description — not step content. For steps, `practi search --remote --node <q>` searches publicly readable nodes across the hub: each row carries two reuse counts — `author_ref_count` (how many **independent pushers** include the node verbatim; rewrites don't count — they are derivations, tracked by `origin`) and `origin_count` (how many declared parents the node names) — plus `node_hash`, which reads the node (`GET /api/v1/pop/<node_hash>` — `practi api GET` with that path when signed in, an anonymous GET otherwise), and `source.ref` names the practice to `clone`. Needs practihub v0.2.61 or later. With no query it browses the newest public practices. It is literal like the local search, so on an empty result try other words rather than the same ones again. Without a login only the public part is searched. Every result names its `owner/name`, ready for `practi clone`. To look at one account's public side, `practi ls --remote <owner>` and `practi collection ls <owner>` list its public practices and collections (no login needed; an organization's practices list the same way — signed in, when the name is no account).

## Local notes

```bash
practi note add <hash> -m "<text>"       # pin a learning note to any node (hash prefix OK)
practi note list [hash]                  # all notes as a flat JSON list; with a hash: that subtree only
practi note edit <note-id> -m "<text>"   # 8-hex id, unique prefix works
practi note delete <note-id>
```

- Notes are **local** — `.practi/notes.json` inside the practice. A note is your learning/reproduction experience: what actually worked, where you deviated, dead ends.
- A note pins to **any** node hash, not just roots — annotate the exact step that taught you something. Content addressing makes the pin exact: a note always refers to precisely this version of the content.
- `practi note list` prints the notes as a flat JSON array (each entry carries its owning document and node hash); grouping by document is the `practi web` sidebar's view — same file, same data as the CLI.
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
| `E_FLOW_FROM` | `from` names no node in scope — including the `from` of a step pasted in from the hub: paste the step it points at as well |
| `E_HASH_FORMAT` | not `sha256:` + 64 lowercase hex |
| `E_MEDIA_REF` | inline media reference with no matching attachment |
| `E_BLOB_MISSING` / `E_BLOB_CORRUPT` | blob absent / bytes disagree with the pointer |
| `W_*` | advisory quality hints (`W_THIN_CONTENT`, `W_NO_VERIFY`, `W_CONTENT_LONG`, `W_FLAT_TREE`, `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING`, `W_ORIGIN_REDUNDANT`, `W_METADATA_VOLATILE`) — **the revision is committed** |

## Workflow quick reference

- **Turn a session into a practice** — extract the *practices* the conversation produced → for each, follow “From a session to a practice” above (promise → the reader's steps → per step `inputs` / `content` / `outputs` / `notice` → wire the products → shape → check the derived lists; match the nearest exemplar) → `practi new <name> --base doc.json -m "first"` → resolve every `W_*` and re-read it as a newcomer (edit the working file, `commit` again) → `practi push` when it should live on the hub.
- **Find prior art** — `cd` into the practice → `practi search <query>` (add `--notes`; `field:` when you know the field) → `practi show <hash>`. No wording recall? `practi similar <hash>` from a node you do have.
- **Learn from a practice** — reproduce it, then pin what you learned: `practi note add <node-hash> -m "…"`. Fold it back by editing the working file and committing.
- **Improve a practice** — edit `<name>.json` → `practi commit -m "what changed"` → `practi push`. Oops: `commit --amend`, `history reset <seq>` (working file kept — keep or discard), or `export <head>` and re-edit. Improving someone else's practice starts from a fork: `practi fork <owner>/<name>` (it records the upstream), then edit and push; when the fork is a deliberate refinement, also declare what it improves with `practi set <owner>/<name> --refines <hash>` (§9.1).
- **Improve a practice straight on the hub, no folder** — `practi show <owner>/<name> --doc > x.json` (it prints the `--base` hint) → edit `x.json` → `practi commit <owner>/<name> --file x.json -m "what changed" --base vN`. Landed a mistake? `--amend` replaces that version.
- **Reproduce someone's practice** — `practi clone <owner>/<name>` → follow the working file (or `practi web`) → pin notes as you learn.
- **Follow someone's practice** — `practi fork <owner>/<name> --mirror` (add `--clone` to keep a local copy). It tracks the upstream's public versions on its own; commit your own version only when you want to diverge — that stops the mirroring.
- **Read a practice with choices** — `practi show <ref> --doc` shows the choice nodes (`op: "choice"`). Reading without `--choose` still gives steps and content, but the derived *what you need / what you get* lists are absent and `choicesNeeded` names every undecided choice with its branches; decide a branch for your case, then `practi show <ref> --choose <node-hash>:<branch-hash>` (repeat for every choice on the path; hash prefixes ≥4 hex OK) and the two lists come out along that selection. Switching a branch = rerun with another `--choose` — a selection is read-time context: never stored, never hashed.
- **Follow upstream updates** — `practi outdated` (in the practice folder; or on `<owner>/<name>[@branch]`, or on a hash) reports the leaves whose **original author** published newer versions. For each row, compare the interface first: `interface_compatible: true` = the derived needs/gets lists are word-for-word equal → replace directly (fetch the new bytes with `GET /api/v1/pop/<latest_hash>` and swap the leaf **verbatim**, then `practi commit` — origin is written automatically — and `practi push`); `false` = not a refusal, just "read the new version and check before replacing"; the key absent (row carries `choices_needed`) = decide the branches first (`--choose …` rerun), then compare.
- **Curate a collection** — `practi collection new <name>` → `practi collection add <name> <owner>/<name>` for each practice (`--fork` / `--mirror` when the collection must keep working if an original disappears) → `practi collection show <name>` to check the order → `practi collection move <name> <practice> --to <N>` to fix it.
