---
name: use-practi
description: Reuse and publish practices on practihub with the practi CLI.
  Use it proactively before starting any task you are not confident to get
  right on the first try — search practihub for an existing practice first;
  follow or adapt it when one hits, and when nothing does, offer to record
  what actually worked as a POP and push it once the user agrees. Also
  whenever the user wants to save what was just done as a reusable practice
  ("record this practice", "save this session"), version or rewrite one
  ("commit this practice", "amend the practice"), search or read practices
  ("is there a public practice about X", "what do I have on practihub"),
  update a practice that lives on the hub, convert between skills and POPs,
  manage practihub aliases, collections or organizations, or calls a practi
  command by name (practi new, practi push, blob add, --refines, practi
  api, …). The natural-language requests count even when practi is not
  mentioned by name.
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

The config home (default `~/.practi`) stores credentials **per account**: `accounts/<name>.json` for each logged-in account (OAuth credentials), `accounts/current.json` (the identity commands use unless `--as` says otherwise) and `practi.client.json` (the registered OAuth client, reused across logins). Practices themselves are plain folders, wherever you keep your documents; deleting a folder deletes the practice (the hub copy stays).

## Setup

```bash
practi me            # run this first — version, config home, hub and the signed-in
                     # identity (nothing to init — the config home builds itself
                     # on login; the hub is practihub.com). If the CLI is not
                     # installed, `npm install -g @arshdelight/practi` — that is a
                     # global install, so tell the user before running it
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

The local workflow is fully offline. Optionally a practice syncs with practihub (the reference hub) — see **Hub workflow** in `references/cli.md`.

## Where the rest lives

This file carries the core path — read, author, publish. Two companions load on demand; read the one that matches the job:

- `references/authoring.md` — the writing-quality standards (shape of a good practice, size budget, keep vs cut, flows, sanitization, bounded) and the five exemplars with what to learn from each.
- `references/cli.md` — the complete command surface: attachments, local history rewrite, hub accounts and scopes, collections, organizations, collaborators, aliases, notes, `practi api`, search semantics, error codes.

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

## From a session to a practice

1. **Write the promise.** Root `name` = the result; `description` = one sentence describing the whole practice more concretely: where it starts, by what route, to what result.
2. **Check the hub before writing operational steps, and pick one of four moves.** Procedures, verification routines, install flows — anything another practitioner likely recorded — may exist already, and common tasks are worth the search even when you feel confident: that is where prior art is densest. `practi search --remote --node <keywords>`, then:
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
8. **Read it once as a newcomer.** Resolve every `W_*`; every question you would have to ask is a missing field; every line you would skip is a cut. Then clear author-specific values against the **Sanitized** rules in `references/authoring.md` — attachment bytes (screenshots, logs) included — before anything is pushed.

Write your own words only for what no subtree covers — notices, acceptance checks, case-specific judgment. When a shared step must diverge, include it verbatim first and vary a copy: variation is evolution material, but it belongs after the anchor.

## E_ blocks, W_ only prompts

`practi new --base` / `practi commit` report two different kinds of message. They are not the same thing, and confusing them loses work in both directions:

| | `E_*` | `W_*` |
|---|---|---|
| Meaning | a validation invariant is violated | the writing looks thin, but is *legal* |
| Effect | the revision is **refused** — `new --base` rejects without leaving a half-born folder, `commit` rolls the chain back; exit 1 | the revision **is committed** and the command exits 0 |
| What to do | fix the JSON and re-run — this is a hard stop | the commit already happened; go back and fix the writing before you move on |

So: **`W_*` are prompts, not errors — seeing one means "go back and fix it", never "this failed"**. Do not retry a commit that only printed `W_*`: it already succeeded. The codes are `W_THIN_CONTENT` (near-empty action — `content` plus `notice` — with no attachments), `W_NO_VERIFY` (an action with no `outputs`), `W_CONTENT_LONG` (a node carrying so much prose — fenced code blocks excluded — that it is probably several steps sharing one node: **cut what the reader does not need first; if what remains is still several steps, split it**), `W_FLAT_TREE` (many steps, none grouped), `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING` (a practice root with no `description` — the field search leans on most), `W_ORIGIN_REDUNDANT` (POP 3.0.0: the `origin` names a node byte-identical to this one — a verbatim copy should drop the origin and simply be that node), `W_METADATA_VOLATILE` (a metadata value that looks like a timestamp, a counter or a local path — it will churn the hash on every write). The thresholds are the CLI's own calibration, not protocol (pop-spec §6); treat them as a floor, not a target — a document with zero `W_*` has only cleared the minimum (see `references/authoring.md`).

## Essential commands

```bash
practi new <name> --base <doc.json>          # birth a practice folder from a pop document
practi commit [-m <msg>] [--amend]           # snapshot the working file as a new revision (local)
practi push [--force] [--org <org>] [--alias <name>]
                                             # sync to practihub; the first push creates the
                                             # instance (lands private — the public step and
                                             # its go-ahead rule: Workflow quick reference)
practi pull                                  # fetch + fast-forward (refuses when dirty)
practi log                                   # commit history, tip first; revisions[].pushed says
                                             # what is on the hub already
practi show <hash> [--doc]                   # one revision: the aggregate reads it, --doc prints
                                             # the document (for editing, forking, op structure)
practi search <q> [--notes]                  # this practice's revisions (literal BM25, title-first)
practi search --remote <q>                   # the hub: public practices + yours (public: no login)
practi search --remote --node <query...>     # publicly readable steps with reuse counts
                                             # (author_ref_count, origin_count) — the prior-art probe
practi show <owner>/<name>[@branch] [--doc]  # read a hub revision without cloning
practi clone <owner>/<name> [--dir <path>]   # a hub practice → a local folder
practi fork <owner>/<name> [--mirror] [--private] [--clone]
                                             # your copy of a public practice; --mirror tracks upstream
practi set <owner>/<name> --refines <hash>   # declare what your fork improves
practi blob add <file-or-url> [--name <n>]   # stage an attachment; paste the emitted entry
practi web                                   # browse practices locally
```

Everything else — history rewrite, accounts and scopes, collections, organizations, collaborators, aliases, notes, delete/appeal/visibility, `practi api` — is in `references/cli.md`.

## Exemplars

Five complete practices live in `examples/` beside this file (written in Chinese; the rules are language-neutral). Before writing a new practice, open the shape-nearest one and match its level of detail — the table of what to learn from each is in `references/authoring.md`.

To read one in the reader: `practi new <name> --base <this-skill-dir>/examples/<file>.json`, then `practi web`.

## Workflow quick reference

- **Turn a session into a practice** — extract the *practices* the conversation produced → for each, follow “From a session to a practice” above (promise → the reader's steps → per step `inputs` / `content` / `outputs` / `notice` → wire the products → shape → check the derived lists; match the nearest exemplar) → `practi new <name> --base doc.json -m "first"` → resolve every `W_*` and re-read it as a newcomer (edit the working file, `commit` again) → before `practi push`: clear author-specific values per **Sanitized** (`references/authoring.md`), attachments included — push lands private, and turning it public (`practi visibility <owner>/<name> public`) is an outward action: without the user's pre-authorization (AGENTS.md wording counts), get their go-ahead first.
- **Find prior art** — `cd` into the practice → `practi search <query>` (add `--notes`; `field:` when you know the field) → `practi show <hash>`. No wording recall? `practi similar <hash>` from a node you do have.
- **Learn from a practice** — reproduce it, then pin what you learned: `practi note add <node-hash> -m "…"`. Fold it back by editing the working file and committing.
- **Improve a practice** — edit `<name>.json` → `practi commit -m "what changed"` → `practi push`. Oops: `commit --amend`, `history reset <seq>` (working file kept — keep or discard), or `export <head>` and re-edit. Improving someone else's practice starts from a fork: `practi fork <owner>/<name>` (it records the upstream), then edit and push; when the fork is a deliberate refinement, also declare what it improves with `practi set <owner>/<name> --refines <hash>` (§9.1).
- **Improve a practice straight on the hub, no folder** — `practi show <owner>/<name> --doc > x.json` (it prints the `--base` hint) → edit `x.json` → `practi commit <owner>/<name> --file x.json -m "what changed" --base vN`. Landed a mistake? `--amend` replaces that version.
- **Reproduce someone's practice** — `practi clone <owner>/<name>` → follow the working file (or `practi web`) → pin notes as you learn.
- **Follow someone's practice** — `practi fork <owner>/<name> --mirror` (add `--clone` to keep a local copy). It tracks the upstream's public versions on its own; commit your own version only when you want to diverge — that stops the mirroring.
- **Read a practice with choices** — `practi show <ref> --doc` shows the choice nodes (`op: "choice"`). Reading without `--choose` still gives steps and content, but the derived *what you need / what you get* lists are absent and `choicesNeeded` names every undecided choice with its branches; decide a branch for your case, then `practi show <ref> --choose <node-hash>:<branch-hash>` (repeat for every choice on the path; hash prefixes ≥4 hex OK) and the two lists come out along that selection. Switching a branch = rerun with another `--choose` — a selection is read-time context: never stored, never hashed.
- **Follow upstream updates** — `practi outdated` (in the practice folder; or on `<owner>/<name>[@branch]`, or on a hash) reports the leaves whose **original author** published newer versions. For each row, compare the interface first: `interface_compatible: true` = the derived needs/gets lists are word-for-word equal → replace directly (fetch the new bytes with `GET /api/v1/pop/<latest_hash>` and swap the leaf **verbatim**, then `practi commit` — origin is written automatically — and `practi push`); `false` = not a refusal, just "read the new version and check before replacing"; the key absent (row carries `choices_needed`) = decide the branches first (`--choose …` rerun), then compare.
- **Curate a collection** — `practi collection new <name>` → `practi collection add <name> <owner>/<name>` for each practice (`--fork` / `--mirror` when the collection must keep working if an original disappears) → `practi collection show <name>` to check the order → `practi collection move <name> <practice> --to <N>` to fix it.
