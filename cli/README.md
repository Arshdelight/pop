# practi

The `practi` command: **the [practihub](https://practihub.com) client and the editor for POP (Protocol of Practice) documents**, built on [@arshdelight/pop-sdk](https://www.npmjs.com/package/@arshdelight/pop-sdk). A practice lives on the hub at `<owner>/<name>` — versions, branches and attachments all stay there. The only thing practi keeps on your machine is a **draft**: a plain JSON document you start or pull down, edit with anything, check, and push back.

```bash
practi lint tea.json          # hand-wrote the document? check the file first — read-only
practi new tea               # start a draft — nothing leaves the machine
practi pull liz/tea          # or bring one POP down into a draft: a practice's head,
                             #   one commit (--rev v3), or any node by its hash
… edit the file …            # any editor; an agent writes the file it was handed
practi lint tea              # check before anything leaves: E_ blocks, W_ hints, the derived lists
practi push tea              # a new practice (private), or a new version of the one it came from
```

Drafts live under the config home (default `~/.practi/drafts/`, each with a `.meta.json` recording where it came from) — never in your project tree. Nothing leaves the machine until `push`: attachments included (`blob add` only stages the bytes; `push` uploads what the document points at). Deleting a draft deletes a file; the practice on the hub stays.

## Install

```bash
npm install -g @arshdelight/practi
practi me                    # version, config home, hub and the signed-in identity
practi login                 # when `me` answers E_NOT_LOGGED_IN (exit 2)
```

## Output: one JSON value on stdout

Every command prints **exactly one JSON value** on stdout (two-space indent, trailing newline; an array counts as one value) — no banners, no tables. Hints for humans (quality hints, `next:` guidance, "opened … in the browser") go to **stderr**. Pushing answers, for example:

```json
{
  "practice": "liz/tea",
  "branch": "main",
  "action": "commit",
  "seq": 2,
  "root_hash": "sha256:9e1c1c038ccfd6b1e2a3f19c64e81a8f5c99f46ba9f80e67b6a4c0d3f7f26c25",
  "message": "what changed"
}
```

Hashes are always full (`sha256:` + 64 hex); optional keys are simply absent when they have nothing to say. One of those optional keys is `blocked_by`: it appears when the hub parked this revision behind a version that failed review — the new version will not be reviewed until that one is removed (`practi history drop <ref> <seq>`). On failure stdout still carries exactly one JSON value — the error object:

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

`hint` is the next command to run — when the hub's answer carries one (a 422 on an invalid document has, since practihub v0.7.10) and the CLI has nothing more specific, it is passed through as is; `usage` repeats the correct command line on usage errors; `details` lists per-item causes. Exit codes:

| Code | When |
|---|---|
| 0 | success — including `--help`, `version`, and `lint` with only `W_*` hints |
| 1 | the hub refuses (anything but 401/403) or fails, the network is down, a local check refuses (`lint` / `push` with document problems, a base that is no longer the branch head), the object does not exist, anything unexpected |
| 2 | not signed in, or the credential is dead |
| 3 | not allowed (hub 403, a missing dangerous scope, or a practice you may not write / rewrite) |
| 64 | usage error (unknown command, bad argument, missing required one); a missing `--yes` and a retired command count too |

Common `error.code` values: `E_USAGE` (64), `E_RETIRED` (64 — see below), `E_NOT_LOGGED_IN` (2), `E_SCOPE` / `E_FORBIDDEN` (3), `E_HEAD_MOVED` (1), `E_DRAFT_EXISTS` / `E_DRAFT_NOT_FOUND` (1), `E_BLOB_MISSING` (1), hub codes pass through unchanged (`E_DUPLICATE`, `E_INSTANCE_NOT_FOUND`, …), `E_HUB_ERROR` / `E_HUB_UNREACHABLE` / `E_HUB_UNSUPPORTED` (1), SDK codes (`E_SCHEMA`, `E_PARSE`, …). The shape of every command's output is contracted in [`docs/output-contract.md`](docs/output-contract.md).

Two exceptions keep non-JSON stdout: `--help` / `help` and `spec`. `practi api` is the flip side: a 2xx response body is passed through **byte-for-byte**, whatever it is.

## Identities, login and scopes

Credentials are stored **per account** in the config home (default `~/.practi`): `accounts/<name>.json` holds each account's OAuth credentials, `accounts/current.json` marks the current identity, and `practi.client.json` keeps the registered OAuth client. One command uses one identity, by priority: `PRACTI_TOKEN` (env) > `--as <account>` > the current identity > the only stored identity.

`practi login` asks for the **non-dangerous scopes by default**; the dangerous one is never granted implicitly — request it explicitly with `--scopes`:

| Scope | Grants |
|---|---|
| `practice:read` | read your practices |
| `practice:write` | write your practices (create, revisions, branches, publish) |
| `practice:delete` | **dangerous** — delete your practices (irreversible); only with an explicit `--scopes` |
| `notification:read` | read your notifications |
| `ticket:read` / `ticket:write` | read your tickets / submit feedback and reports, reply to tickets |
| `profile:write` | edit your profile and avatar |
| `org:manage` | manage the organizations you administer (invites, roles, rename, profile, publish permissions); transfers and dissolutions stay web-only |

A token that lacks a scope gets hub `403 E_SCOPE` (exit 3), and `error.hint` carries the complete re-login command — your current scopes kept, the missing one added.

## Commands

The long form of each command — options, outputs, the error each failure produces — is in the bundled skill's `skills/use-practi/references/cli.md` and in `practi <command> --help`. This is the map.

### Writing loop

```bash
practi new <name> [--from <file|->] [--wip]  # a draft: a skeleton, or prefilled from a JSON document; --wip starts it unfinished
practi pull <ref> [draft] [--rev <hash|vN>]   # one POP into a draft (a head, one commit, any node by hash)
practi edit <draft> [--open] [--editor <cmd>] # the draft's path, provenance, base, whether it changed
practi lint <draft|file> [--choose <node-hash>:<branch-hash>…]
                                              # before anything leaves: E_ exit 1, W_ exit 0, needs / gets;
                                              # a bare file is the read-only check before `new --from`
practi blob add [<draft>] <file-or-url> [--name <n>] [--at "<step name>"]
                                              # stage attachment bytes; with a draft (+ --at) attach them
practi push <draft> [--to <owner>/<name>[@branch]] [--base <hash|vN>] [--amend] [--force] [--no-origin] [-m <msg>]
practi wip [on|off] [<draft>]                # mark the draft unfinished — a pushed wip version stays out of search
practi ls                                     # your drafts — the resume surface for an agent
```

Pulled drafts are written in authoring form — an input produced inside the document is wired `"from": "@<step name>"`, so editing that step keeps the wire.

**Check before it is a draft.** `practi lint <file.json>` runs the same checks on a document file, read-only — nothing is created; `new --from` does not validate what it writes, so a hand-written document is checked there first (a JSON syntax error reports its line and column, an unknown field the node path and the allowed fields). With a `choice` on the path the two lists stay empty until every branch is decided: `choices_needed` names what is missing, and `--choose <node-hash>:<branch-hash>` (repeatable) decides it.

A **ref** is `<owner>/<name>[@branch]`, the anonymous address `anonymous/<name>/<seq>`, a full hash (`sha256:` prefix optional), or a bare `<name>` for one of your own — every command that takes a practice address accepts all of these (`fork` excepted: forking your own practice is refused, so it wants the full address).

**Where `push` lands.** With `--to`, exactly there. Without it: a draft pulled from a practice goes back to it as a new version; any other draft becomes a **new practice** named after the draft, under the signature in force (`PRACTI_ALIAS` or the `practi alias use` record, the account itself when neither is set) — `practi push tea --to happy/tea` puts it under the alias `happy`, `--to my-org/tea` under an organization. An address that does not exist yet is created private (the owner must be your account, one of your aliases, or an organization you can create in).

**Bases.** A new version is always based on the recorded base (or `--base`). The hub refuses an append whose base is not the branch's current head (`E_HEAD_MOVED`) — and so does practi, before anything is sent. The hint names the three ways out: pull the latest into a fresh draft, publish yours as a new practice, or start a new branch (`--to <owner>/<name>@<branch>` creates it). With `--to`, the recorded base counts as long as it is one of the target practice's versions — otherwise say `--base`.

**Renaming.** `set --name` and `set --alias` move a practice to a new address, and the drafts on this machine that still record the old one follow in the same command (a line on stderr each). A rename done elsewhere — on the web, from another machine — surfaces on the next push as `E_INSTANCE_NOT_FOUND`: find the current name with `practi ls me`, then `practi push <draft> --to <owner>/<new-name>`; the draft is attached to the new address from then on.

**History.** `practi push <draft> --amend` replaces the head version; `--force` replaces the branch's history with this one document; `practi history reword|squash|drop|reset <ref> <seq> [--dry-run]` rewrites the version list itself (`reset` force-moves the head). All of them keep every version another branch still reaches, and need the owner or an organization admin. Version numbers are assigned across the whole practice and re-assigned by a rewrite — name a version by its root hash when it has to survive one.

### Reading

```bash
practi show <ref> [--rev <hash|vN>] [--doc] [--choose <node-hash>:<branch-hash>…]
practi log <ref> [--limit N]
practi search <q> [--limit N] · practi search --node <q…>       # practices · publicly readable steps
practi outdated <ref|draft|hash> [--choose …]                    # reused leaves whose author published newer versions
practi source <hash>                                              # which practice first registered this content
practi ls [me | <owner>] [--shared]                               # the hub's practices: yours / theirs / collaborations
```

Reading and searching public practices works without a login; everything private and every write needs one. Both searches are **literal** — on an empty result try other words. A multi-word query is ANDed word by word; when nothing matches all of them, `term_hits` gives each word's own hit count — drop or reword the words with 0 first.

### Practices, branches, people

```bash
practi set <ref> [--name <n>] [--description <text>] [--refines <hash>] [--mirror on|off] [--issues on|off] [--alias <n>|""]   # rename, describe, re-sign
practi fork <ref> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>]
practi visibility <ref> public|private|anonymous      # the outward step — public needs a pushed version
practi delete <ref> --yes [--dry-run] · practi transfer <ref> --to <org> --yes
practi branch <ref> · practi branch <ref>[@<branch>] <branch> [--from <hash|vN>] · practi branch -d <ref> <branch>
practi issue list <ref> · issue new <ref> --title "…" [--body "…"] · issue show <ref> <n> · issue comment <ref> <n> -m "…" · issue comment <ref> <n> --delete <id> · issue close|reopen <ref> <n> · issue delete <ref> <n> --yes
practi notifications [-n N] [--since <date>] [--until <date>] · practi notifications read [--id <id>…]
practi outcome set <hash> --state useful|not_useful · outcome unset <hash> · outcome list <hash> · outcome list --mine [--page <n>]   # how following a node worked (one outcome per account and node)
practi collaborator list|invite|role|remove <ref> … · collaborator invitations · accept <id> · reject <id>
```

A **fork** is your copy of someone else's practice (pushing straight to theirs is refused — the error's `hint` says so); a fork with no versions of its own can **mirror** its upstream. A deliberate refinement declares what it improves with `set --refines <hash>`. **Collaborators** read and discuss (viewers) or also push (editors); they cannot rewrite history.

### Accounts, aliases, collections, organizations

```bash
practi account rename|set|avatar|list|use …        # your profile and the identities stored on this machine
practi alias list|create|rename|set|avatar|delete|use …   # signing names content is published under
practi collection ls|new|show|set|delete|add|remove|move …  # ordered lists of practices you curate
practi org ls|show|create|rename|set|avatar|instances|members|invite|role|remove|leave|invitations|accept|reject|withdraw …
```

An **alias** is one of your account's signing names — not an account: no login, password or quota of its own, but its own bio and avatar. An **organization** (`/o/<name>`) can own practices and collections; members create into it by address (`push --to <org>/<name>`, `fork --org`, `collection new --org`). The organization's own ownership transfer and dissolution are web-only: `practi org transfer|dissolve` answer `E_WEB_ONLY` with the page's address.

### Any endpoint: practi api

```bash
practi api GET /api/v1/instances/liz/tea
practi api POST /api/v1/feedback -f detail="…"
practi api POST /api/v1/… --input payload.json   # raw body from a file or stdin ("-")
```

`<path>` starts with `/` — full URLs are rejected, the credential only ever goes to the hub. In Git Bash on Windows the shell rewrites a leading `/api/…` to `<Git install dir>/api/…`; practi recognizes that and calls `/api/…` as typed. `-f key=value` builds the query string (GET/HEAD) or a JSON body (other methods); quote a value to force a string. `-H name:value` adds request headers; `authorization` and `host` cannot be overridden. **Bytes sent through `--input` leave the machine** — sanitize them like a `push`. A non-2xx answer is the usual error object, carrying the hub's `hint` when it sent one.

### Tools

```bash
practi fix <file.json> [--dry-run]     # migrate a POP 1.x document to 2.0
practi skill install|update|uninstall  # the bundled use-practi agent skill (default ~/.agents/skills)
practi spec · practi update · practi version · practi help [command]
```

Every command accepts `--as <account>` (act as another stored identity) and `--checkversion`. `practi update` self-updates via npm; every command quietly checks the registry once per 10 minutes.

## Composing practices

A POP document is a tree: leaves are **actions**, interior nodes are **practices**. A child can be an inline subtree or a reference to a node already on the hub — `{ "hash": "sha256:…" }` in `children`; the two have the same identity. So a draft can splice together POPs from anywhere: `practi pull <hash>` for the bytes, or reference the hash and let `lint` / `push` resolve it against the hub (unreadable or missing → `E_DANGLING`). Changed nodes automatically carry `origin` (POP 3.0.0 lineage) — verbatim reuse carries none, because a verbatim copy *is* the original node.

## Retired commands

The local practice folders of practi 0.48 are gone: a practice's only home is the hub. Each retired command answers `E_RETIRED` (exit 64) with where it went in `message` and, where one command replaces it, that command ready to run in `hint` — `clone` → `pull`, `commit` → the draft *is* the edit, `switch` / `merge` → `pull` into a draft and edit, `export` → `show --doc`, `note` → `issue`, `similar` → `search --node`, `web` → practihub.com, `gc` → drafts are plain files, `skill import` / `export` → `new --from` / `show --doc`. Existing local folders are left in place and no longer read. The hub API and the SDK did not change — practi 0.48 keeps working against it.

## Local testing

Hub commands connect to practihub.com. To run them against a local dev hub instead, set `PRACTI_HUB_URL` (local testing only; it must be an https origin — plain http is accepted only for `localhost` / `127.0.0.1`). Connections to loopback addresses always go direct, never through a system proxy.

Credentials and security, stated as they are: signing in is browser authorization only. Every agent signed in this way carries the **account's full authority** — one compromised machine holds the whole account, and credential custody moves up to the human. Any credential can sign as any of the account's aliases — signing does not split authority.

## The bundled skill

The package ships the `use-practi` skill for coding agents (`practi skill install`): when to search practihub for an existing practice, how to author a POP, and the full command reference. Its source lives in [`skills/use-practi/`](skills/use-practi/).

## License

MIT © 2026 arsh tech
