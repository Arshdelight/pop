# practi CLI reference

The complete command surface, loaded on demand from the use-practi skill. The output contract and the essentials live in SKILL.md.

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
                                           # there, landing private (visibility PRIVATE —
                                           # `practi visibility <owner>/<name> public` turns
                                           # it public once the head passes review); --org
                                           # <org> lands that first push under an
                                           # organization; FF pushes append commits;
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

### Collections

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

`E_*` refuse a revision (born-empty folder on `new --base`, chain rollback on `commit`). `W_*` never do — the full list and the E_/W_ semantics are in SKILL.md's "E_ blocks, W_ only prompts".

| Code | Trigger |
|---|---|
| `E_SCHEMA` | shape violation: unknown field anywhere, a non-string `notice`, derived fields on a practice, op/children/loop on an action, duplicate attachment names, unresolvable `@label` |
| `E_DANGLING` | a `{hash}` child not stored in this practice |
| `E_FLOW_FROM` | `from` names no node in scope — including the `from` of a step pasted in from the hub: paste the step it points at as well |
| `E_HASH_FORMAT` | not `sha256:` + 64 lowercase hex |
| `E_MEDIA_REF` | inline media reference with no matching attachment |
| `E_BLOB_MISSING` / `E_BLOB_CORRUPT` | blob absent / bytes disagree with the pointer |
| `W_*` | advisory quality hints (`W_THIN_CONTENT`, `W_NO_VERIFY`, `W_CONTENT_LONG`, `W_FLAT_TREE`, `W_DEEP_TREE`, `W_DUP_NAME`, `W_VAGUE_NAME`, `W_DESC_MISSING`, `W_ORIGIN_REDUNDANT`, `W_METADATA_VOLATILE`) — **the revision is committed** |
