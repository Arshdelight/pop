# POP — Protocol of Practice

> This document normatively defines POP, **version 3.1.0**. Versioning, tooling and history: see the [README](README.md). The SDK ships this file (`readSpec()`) so consumers render the exact spec they implement — no network fetch.

## 1. Writing POP

A practice is a tree. Leaves are **actions** — atomic steps. Interior nodes are **practices** — compositions.

**Every document reads as a skill**: an action is an atomic skill; a practice is a compositional skill (a skill that composes skills). POP is a content-addressed superset of the skill ecosystem — any skill maps losslessly **into** a document (name → `name`, description → `description`, body → `content`, files → `attachments`); the reverse direction is a **projection**: flow wiring and op composition have no skill-side serialization, so a document read as a skill is a view of it, not a lossless encoding.

```
Practice := Action | Op(Practice...)
Op ∈ { seq, par, choice, loop, set }
```

You write one JSON document. Everything except `name` is optional:

```json
{
  "name": "Make tea",
  "description": "From kettle to cup",
  "children": [
    { "name": "Boil water", "content": "Heat until boiling.",
      "outputs": [{ "name": "boiling water", "spec": "100°C" }] },
    { "name": "Pour", "content": "Pour along the wall." }
  ]
}
```

Nodes carry no ids — a node's content hash is its only address (§3). `name` is display text, not an address; renaming a node changes its hash like any other content change. Wiring that needs an address (a ChildRef, an inputs.from) uses the referenced node's hash:

```json
{ "name": "Pour",
  "inputs": [{ "name": "boiling water", "from": "sha256:<hash of the Boil water node>" }] }
```

Rules:

1. **Type by inference**: `children` present → practice, absent → action (explicit `type` must match the inference)
2. **Defaults**: `op` → `"seq"`; `content` → `""`. Optional fields are never materialized, and **empty ≡ absent**: an optional field set to an empty array, or to an empty/whitespace-only string, is treated exactly like the absent field — for the hash (§3.2) and for the canonical form (§9); an `origin` array is canonicalized (deduplicated, code-point sorted) in the canonical form (§9). This applies to fields that are **legal for the node type**; the derived-view fields (`attachments`/`inputs`/`outputs`) on a practice are rejected regardless of value (§2.3)
3. **children inline recursively** — a child is a full same-shaped object; one JSON = one tree. A child may also be a **ChildRef** (`{ hash }`, §2.3) — a reference to an already-stored POP, resolved by the importing implementation into a full subtree at store time (§9). Inline and ChildRef are interchangeable: both contribute the child's own hash to the parent (§3.2), so the two forms produce the same root hash. The same child hash may appear more than once (**twins** are legal — content sharing has no identity cost)
4. **`from`** carries the producing node's hash — any node of this document, or any node of the importing node library (§4). Document form also accepts `"@<name>"` — authoring sugar: the importer resolves the label against this document's **inline** nodes of that name and stores the hash instead (resolution failures are `E_SCHEMA`, §6; twins share a hash and resolve unambiguously). The stored form always carries hashes
5. **The document carries no history — a node may carry its origin.** Revision history is a repository-layer record (§9.1), never a document field. What a node may additionally carry is its **origin** (`origin`, §2.1/§2.3): hashes of the node(s) this content was **changed from**, declared by the author, participating in the hash (§3.2). Origin is provenance, not history — it says where the content came from, never when, never by whom — and it is a declaration, not a reference: it binds nothing and is format-checked only (§6). Origin marks **derivation, not reuse**: a verbatim copy of a node is that node (same hash, no origin written); only content changed in the act of deriving carries one. **Full round-trip fidelity** is a hard requirement: any subtree exported as a document and re-imported elsewhere keeps every field, with hash byte-identical

Principles, binding for every implementation:

- **A document format, not a workflow engine.** No runtime, no evaluation. Anything requiring judgment (until-predicates, material specs, flow matching) is human-readable text; judgment rests with a person or an agent.
- **Identity is content, and a reference is content too** (§3). A ChildRef or `from` pins a hash; the addressed content is immutable, so a reference can never go stale *while its target is stored* — whether and how long referenced content is kept stored is repository-layer policy (§9.1), never a property of the document. Editing a node produces a *new* node under a new hash, and old references keep addressing the old content (the git model; there is no drift and no repinning). A declared origin is content too — it participates in the hash like any field, which is exactly why tools must never write one for verbatim reuse (§2.1)
- **Nominal matching, no inference.** `inputs.from` names the producing node's hash; alignment is by flow name, with no type algebra.
- **Prose before fields.** Anything that needs no machine semantics belongs in `content` (waiting times, acceptance prose, context). A field exists only when structure earns its place — keep the writing surface minimal.
- **Evolution adds optional fields.** Absent fields do not participate in hashing, so existing identities never change without cause (§8).

## 2. Node model

### 2.1 ActionNode (leaf)

| Field | Type | Required | Meaning |
|---|---|---|---|
| `type` | `"action"` | yes | |
| `name` | string | yes | Human-readable label (**display text**; it is content — renaming changes the node's hash like any edit) |
| `description` | string | no | One-line description — what the skill does, for discovery/selection |
| `notice` | string | no | Caveats and pitfalls attached to this node: what tends to go wrong here, and what to do instead. Prose like `content`, with a role of its own so readers and renderers can surface it apart from the instructions. Omit it when there is nothing to warn about; whitespace-only ≡ absent |
| `content` | string | yes (defaults to `""` in document form) | Body: details, narrative |
| `license` | string | no | Reuse terms — a license name or a bundled license file reference; empty ≡ absent |
| `metadata` | `{ [k: string]: JSON value }` | no | Extension bag: vendor-specific properties; keys should be `x-<vendor>-<name>`; values are arbitrary JSON participating in the hash as-is; empty ≡ absent. Tooling must not write **volatile data** (timestamps, counters, local paths) into `metadata` — every value is part of identity (§3.2); implementations *may* warn (`W_METADATA_VOLATILE`, §6) |
| `origin` | `string[]` | no | **Derivation provenance** (3.0.0): hashes (`sha256:` full form) of the node(s) this content was **changed from** — the author's declared lineage. Written only when the content was derived **by modification**; a verbatim copy *is* the original node (same hash) and carries none (§1 rule 5). Elements are **format-checked only, never existence-checked** (§6) — a parent may live on another hub, have been reclaimed, or be un-pushed. ≥1 element when present; empty ≡ absent (§1 rule 2); the array participates in the hash **order-independently** (§3.2). On a practice, only derivation of the practice's **own** fields (op/content/notice/description) warrants an origin — descendant-only changes do not (§2.3) |
| `attachments` | `Attachment[]` | no | Blob pointers (§5); empty array ≡ absent |
| `inputs` | `FlowItem[]` | no | Consumed flows — **need vs wiring**: `name`+`spec` declare the need (any producer satisfying them qualifies); `from` optionally wires *this* composition to one specific producer (`"@name"` sugar, §1 rule 4) |
| `outputs` | `FlowItem[]` | no | Produced flows — **the step's acceptance criteria**: a step is successful when its declared outputs are produced (`from` not allowed) |

### 2.2 Compound types

```ts
FlowItem   = { name: string; spec?: string; from?: string }    // from: inputs only; a node hash (or an "@name" label —
                                                               // document-form authoring sugar, §1 rule 4). When present
                                                               // it must name an existing node, else E_FLOW_FROM (§6).
                                                               // ABSENT means the need is unwired: the item is prepared
                                                               // externally, or supplied by any producer meeting name+spec.
LoopConfig = { mode: "count"; count: integer ≥1 } | { mode: "until"; until: string }
              // until is a natural-language predicate, never evaluated
Attachment = { name: string; hash: string; mime?: string; size?: integer ≥0; url?: http(s) URL }   // §5: url is an external fetch path, does not participate in the hash
```

### 2.3 PracticeNode (composition)

| Field | Type | Required | Meaning |
|---|---|---|---|
| `type` / `name` / `description` / `notice` / `content` / `license` / `metadata` | as action | | |
| `origin` | `string[]` | no | Derivation provenance (3.0.0) — as §2.1 |
| `op` | `Op` | yes (defaults to `"seq"` in document form) | Composition operator |
| `children` | `ChildRef[]` | yes, ≥1 | Containment pins |
| `loop` | `LoopConfig` | no | Only with op=loop |
| `wip` | `true` | no | **Work in progress** (3.1.0) — the author's own statement that the practice is **not finished**. Only the literal `true` is legal; there is no `false`: absent means the practice is complete as written, and any other value is `E_SCHEMA` (§6), so a tool can never fork a hash by writing it off. Participates in the hash — finishing the practice is a new version. Legal only on the **root** of a document (else `E_SCHEMA`): it describes the whole practice, and the steps written so far are real steps that were done |

```ts
ChildRef = { hash: string }   // the referenced POP's root hash — legal as a children entry in
                               // any form; resolved by the implementation into a full subtree at
                               // store/import time (§4.2, §9). Not stored (here / on the hub)
                               // → E_DANGLING.
```

Constraints:

- `attachments` / `inputs` / `outputs` are **leaf-only**; on a practice they are a schema error (they are derived aggregate views, §7)
- `loop` config only on op=loop. Per-iteration semantics are descriptive: count marks repetition ×N, until marks an open predicate — never evaluated, totals never invented
- `origin` on a practice: as §2.1, written only when the practice's **own composition or prose** is derived from another node; a practice whose change is limited to its descendants stays origin-free — lineage lives on the changed descendant
- A node library may form a DAG; a document may repeat a child hash (twins, §1 rule 3); containment cycles are structurally impossible (§4.1)

## 3. Identity: content hash

### 3.1 Canonical serialization

The hash input is not arbitrary JSON — it is the canonical string:

```
stableStringify(v):
  null    → "null"
  array   → "[" + elements stableStringified, joined by "," + "]"
  object  → drop keys whose value is undefined → sort remaining keys by Unicode code point
            (≡ UTF-8 byte order; sort the RAW key then JSON-escape — beware JavaScript's
            default sort, which compares UTF-16 code units and deviates for emoji)
            → "{" + per key JSON.stringify(k) + ":" + stableStringify(v), joined by "," + "}"
  other   → JSON.stringify(v)    (undefined never occurs in canonical input; if encountered, serialize as null)
```

Example: `{b:1, a:undefined, c:[2, {d:null}]}` → `{"b":1,"c":[2,{"d":null}]}`

### 3.2 Node hash

```
hash(node) = "sha256:" + hex(sha256(stableStringify(payload)))

payload:
  {
    type, name,
    content: trim(content),          // the only rewritten field: leading/trailing whitespace stripped
    description? — if present and non-empty
    notice?      — if present and non-empty (either node type)
    license?     — if present and non-empty
    metadata?    — if present and non-empty (values participate as-is)
    origin?                       — if present and non-empty (either node type);
                                    elements deduplicated and sorted by Unicode
                                    code point before hashing — origin is a SET
                                    of parents: two writings of the same set are
                                    the same node (order carries no meaning, cf.
                                    object keys in §3.1)
    action:
      attachments?                   — if present and non-empty; each pointer contributes name/hash/mime/size only — url (§5) is stripped and does not participate
      inputs? / outputs?             — if present and non-empty
    practice:
      op
      children: [ childHash, … ]    // ★ Merkle: each child contributes its OWN node hash —
                                     //   inline and ChildRef forms are interchangeable (§1 rule 3)
      loop?                          — if present (only with op=loop)
      wip?                          — if true (3.1.0): participates, so finishing is a new version
  }
```

The payload is always derived from the **canonical node**: §1 defaults apply first — `{name:"r"}` ≡ `{name:"r", type:"action", content:""}`. "If present" in the table means present *after* §1 rule 2 (empty ≡ absent), and the payload constructor applies that rule itself: the hash is a **total function** — a not-yet-normalized node hashes exactly like its canonical form, so implementations never need to pre-normalize.

Invariants (test vectors in Appendix A):

- Key order does not affect the hash (stableStringify)
- Omitted ≡ defaulted: §1 defaults apply before payload construction
- Leading/trailing whitespace of `content` does not affect the hash (trim; the set is ECMAScript trim's — Unicode White_Space plus U+FEFF, not ASCII-only)
- Child order participates (seq is ordered); see §3.4 for the computational model
- Attachment **pointers** participate in the node hash; attachment **bytes** do not (§5). A pointer's `url` does not participate — the url may change without changing identity; verification of url-hosted bytes is by the pointer's `hash` (fetch → recompute sha256 → compare)
- Format is always `sha256:` + 64 lowercase hex digits

**Stripped hash** (3.0.0, informative): the node hash of an origin-carrying node computed **without** its `origin` field — i.e. the hash of the same node as if it were original. It is a derived value, not a second identity: implementations may expose it (`computeStrippedHash(node)`; for an origin-free node it equals the node's own hash) and hubs may index it alongside the node hash (§9.1), so that lookups and lineage queries can match a node **both** as itself and as an origin-carrying derivative of the same content. A node with no `origin` has exactly one hash.

### 3.3 Content-addressing semantics

Same hash ⇒ same content (verifiable), **including every descendant** — the hash is a Merkle root over the whole tree. Same hash ⇏ globally unique: forks and copies producing independent storage records of the same content are legal (cf. git). Uniqueness is an upper-layer concern (e.g. per-author working sets).

### 3.4 Computational model (informative)

Hashing a tree is a single bottom-up pass: each node is serialized and hashed once — O(total content), memoizable per node. Editing a node invalidates only that node and its ancestor chain: re-hashing after an edit is O(depth), and verifying that a subtree belongs to a document needs only the subtree plus its ancestor hashes (Merkle granularity, cf. git). A stored node hashes in O(own fields) — children participate as pins, not content. Pins are full-length hashes; truncation would break uniqueness.

## 4. Document form and the node library

The protocol defines one artifact: the **document** — a single JSON tree (§1); its identity is the root hash (§3). Authoring and cross-document reuse happen against a **node library** — an implementation's local collection of nodes, addressable **by content hash** (full hash, or a unique prefix of it — ≥4 hex digits by convention), which may form a DAG. **The node library's storage is implementation-defined and outside this protocol**: files, a database, a remote hub — the spec never assumes a layout. Human-facing names/aliases are tooling concern, outside the protocol; references (children pins, `from`) are hashes, resolved by the implementation against stored content.

### 4.1 Boundaries (violations rejected)

| Boundary | Code | Note |
|---|---|---|
| Dangling ref | `E_DANGLING` | a children pin (or ChildRef) naming a hash absent from the library / not stored on the hub (§9) |

Cycles and identity conflicts are structurally impossible — a cycle would require a SHA-256 fixed point; no runtime checks are needed, and sharing (the same child hash under many parents, or twice in one children list) is legal. A stored node is immutable: editing produces a new hash; a store naming files by hash reconciles the two at load (`E_NODE_CORRUPT`).

### 4.2 The document

| Document (interchange) | |
|---|---|
| children | inline subtrees, or ChildRef references to already-stored POPs (§2.3); the same hash may repeat (twins) |
| Identity | root hash = document identity, over the whole tree (§3.3) |
| Attachment bytes | not in the document (blob channel, §9) |
| Canonical / stored form | the **expanded tree**: ChildRef references are resolved into full subtrees at store time, so a stored/exported document is self-contained |
| External references | `from` may point into the importing node library (§1), resolved by the importing implementation; ChildRef references must resolve against content already stored (here / on the hub, §9) |

## 5. Attachments

Arbitrary files ride along as **content-addressed blobs + in-node pointers** (the git/OCI/IPFS pattern).

- Pointers are **action-only** (photos, screenshots, logs naturally belong to an action); on a practice they are a schema error
- **Pointers hash, bytes don't**: changed bytes → changed blob hash → changed pointer → changed node identity; the tree stays lightweight
- Blob storage layout is implementation-defined (hash semantics are not). An example local layout: `blobs/<first 2 hex of hash>/<64 hex>` — identical content lands once
- Reconciliation: the blob must exist (`E_BLOB_MISSING`); its recomputed hash must match the pointer (`E_BLOB_CORRUPT`, covers declared-size mismatch)
- Removing a pointer never deletes a blob (it may be shared; garbage collection is undefined, deferred)
- Blob size limits are implementation policy, not protocol
- A pointer may carry an optional `url` (http/https): the bytes are hosted **externally** — the hub is not responsible for them and they never enter the blob channel. Identity remains the pointer's `hash`: a consumer fetches the bytes from `url` and recomputes sha256; a mismatch means the url is stale or false. With no `url`, bytes ride the blob channel as above

### 5.1 Inline media references

Action `content` may reference the node's own attachments with the Markdown image syntax; the attachment list doubles as the name→hash address table (bytes always travel via the blob channel):

```
See the technique first:

![pour demo](pour-demo.mp4)

Then pour along the wall.
```

- Syntax `![caption](attachment-name)`; the caption doubles as the figure caption. Images → interleaved rich text; video/audio → the tree is the chaptering (child actions = sections; timestamps stay in prose: "at 3:20 …"). Fenced code blocks are not prose — their contents are never scanned for media syntax; **inline code spans (`` `…` ``) are code the same way and are likewise never scanned** (documentation showing the media syntax itself must not be treated as a reference)
- Resolution is **node-local**: a name resolves only against this node's attachment list, and attachment names must be unique within a node (duplicates → `E_SCHEMA`). Reusing media across nodes means attaching another pointer; blobs deduplicate by content
- **Strict validation**: a referenced name absent from the list → `E_MEDIA_REF`. Markdown title syntax (`![x](name "title")`) is not part of the grammar — a parenthesized target must be exactly an attachment name; anything else (http(s) URLs and title syntax included) is `E_MEDIA_REF`. Media dangling is loud: swapping bytes never touches the prose (name indirection); deleting an attachment that is still referenced fails validation
- **No external URL targets** (v1.1.0): `![caption](https://…)` is not valid grammar — inline media resolves exclusively against this node's attachment list. External bytes are unreachable by validation (mutable and unauditable; a reviewed link does not stay reviewed), so the media grammar stays inside the content-addressed world. External links that carry no media intent still belong in `content` as ordinary markdown links; an attachment pointer's optional `url` (§5) is a fetch hint for consumers, never an inline target
- `content` participates in hashing exactly as before (raw, trimmed) — an inline reference carries no identity; the attachment table does
- Practice `content` is not validated for media references (practices carry no attachment table); a root-level illustration is an overview action child carrying the attachment
- Aggregate rendering: §7 views keep attachment provenance (the originating node's hash) so renderers resolve inline references across the whole tree

## 6. Validation invariants & error codes

| Code | Trigger |
|---|---|
| `E_SCHEMA` | Type/constraint violation (a `notice` that is not a string; derived fields on a practice; op/children/loop on an action; malformed license/metadata; invalid attachment hash/size; duplicate attachment names in a node; a ChildRef carrying any field beyond `hash`; a from-label naming no inline node of the document, several distinct nodes, or closing a dataflow loop, §1 rule 4; `wip` on an action or on a non-root practice, or with any value other than `true` (3.1.0); an **unknown field anywhere** — §8: unrecognized fields are rejected, never dropped; v1 history fields `revisions` / `refines` are unknown since 2.0.0 — strip them before importing, e.g. with `practi fix`) |
| `E_DANGLING` | a children pin or ChildRef names a hash absent from the node library / not stored on the hub (§9) |
| `E_FLOW_FROM` | inputs.from carries a hash that names no node in scope (the only flow field validated for dangling) |
| `E_OP` / `E_LOOP` | `E_OP`: an op value outside {seq, par, choice, loop, set}. `E_LOOP`: a loop config that is malformed, or carried on a non-loop op |
| `E_HASH_FORMAT` | Malformed hash (a ChildRef, children pin, from, **or `origin` element** that is not `sha256:` + 64 lowercase hex, of any JSON type; a document-form from may instead be an `@label`, §1 rule 4) |
| `E_NODE_CORRUPT` | A stored node no longer hashes to its own address (hand-edit/tamper; editing a node produces a new hash — the old address keeps its old content) |
| `E_BLOB_MISSING` / `E_BLOB_CORRUPT` | Blob absent / content or size disagrees with the pointer |
| `E_MEDIA_REF` | Inline media reference names a target that is not exactly an entry of the node's attachment list (http(s) URL targets included — external references are not valid grammar, v1.1.0) |

Commit parents and refinement edges (repository-layer history, §9.1) still live outside the document, hence outside this validation surface. A declared `origin` is different: it is **document content** (§1 rule 5) and travels with the hash — validated for format only (above), never for existence: an origin may name content absent from every store (another hub, reclaimed, un-pushed) and stays valid.

Codes beyond this table (e.g. `E_AMBIGUOUS`, `E_NOT_FOUND` for hash-prefix addressing) are implementation-local: the node library's storage and addressing are implementation-defined (§4).

Resource guards are implementation policy, as blob size is (§5): an implementation may refuse a document that exceeds its limits — nesting depth, payload size — answering `E_SCHEMA`, but never silently dropping content to fit a limit.

A hash-form `from` may name a node that contains an earlier version of the wiring node — existence-checked only; only label resolution detects dataflow cycles (§1 rule 4).

**Advisory quality warnings (`W_*`, non-normative).** Alongside validation an implementation *may* report authoring-quality hints. They are always prefixed `W_` and always **non-blocking**: a document that draws `W_*` warnings is parsed, hashed, stored and registered exactly like one that does not, and `E_*` remain the only codes that refuse a document. A document cannot be invalid *because* of a `W_*`. The vocabulary below is a convention implementations may adopt, so that agents and humans reading different tools see the same signals — never a conformance requirement:

| Code | Advisory trigger |
|---|---|
| `W_THIN_CONTENT` | an action's `content` (plus its `notice`) is near-empty and it carries no attachments |
| `W_CONTENT_LONG` | a node's `content` is long enough that it is probably several steps sharing one node — splitting is the fix, not trimming (a proxy for "this node carries too many steps"; code blocks are excluded from the count) |
| `W_SHOPPING_GAP` | an action step has the reader buy, order or sign up (purchase verbs in its name or prose, code blocks excluded) while none of its `inputs` is something the reader has to get — the things to get belong on that step's `inputs`, one line each; a list an earlier step worked out is that step's output, and the items it names are the inputs |
| `W_NO_VERIFY` | an action declares no `outputs` — no acceptance criteria |
| `W_FLAT_TREE` | a practice lists many steps without grouping any of them (deferred when the children are a single source's timestamped chapter list — one practice per video is already the right shape) |
| `W_DEEP_TREE` | a tree deep enough to be a reading burden |
| `W_DUP_NAME` | one tree names two nodes identically (this is also what makes `@name` export fall back to hash pins, §1 rule 4) |
| `W_VAGUE_NAME` | a `name` that carries no information (a placeholder or a bare number) |
| `W_DESC_MISSING` | a practice root with no `description` — the field discovery leans on most (§7) |
| `W_ORIGIN_REDUNDANT` | a node declares an `origin` element whose content is byte-identical to the node itself (compare via the stripped hash, §3.2, when the parent is locally resolvable) — a verbatim copy should drop the origin and simply *be* the parent node; tools *should* refuse to auto-write such an origin |
| `W_METADATA_VOLATILE` | `metadata` carries a value that looks volatile (timestamp-like, counter-like, or a local path) — it is part of identity and will churn the hash on every write (§2.1) |

The thresholds behind these codes are implementation policy, exactly as resource guards are: **the codes are the shared vocabulary, the numbers are local** (an implementation is expected to calibrate them against real corpora, and to report nothing it cannot justify as an outlier). A `W_*` never participates in a hash (§3.2), never enters a stored node, and never changes an exit code.

## 7. Aggregation (standard view)

When a practice is read, steps / attachments / flow / **declared inputs & outputs** are **derived** bottom-up from the subtree, never stored. This is the reading protocol — the same tree yields equivalent views in any implementation:

- Dedup keys: attachments `hash+name` (same blob under different names = different uses, kept); declared flows `name+spec+declaring node`
- **Declared flows are first-class view entries**: each action's `inputs` (needs) and `outputs` (productions, the acceptance criteria) ride along with the declaring node's hash — unwired inputs appear too, even though they generate no flow edge
- **External inputs and final outputs are derived, never stored.** From the declared flows and the flow edges: a practice's *external inputs* are the declared inputs that no flow edge supplies **from inside the practice** (what must be prepared outside the practice — a need wired to a step outside the practice counts, since that step's product has to be brought in); its *final outputs* are the declared outputs that no flow edge consumes (what the practice yields — an output consumed only by steps outside the practice counts). Intermediate products — outputs consumed downstream, needs supplied upstream — are neither. "Inside" is relative to the read root: a subtree reads the same whether it is read on its own or as part of a larger document. An edge is matched to a declaration by flow name; when the wired node declares a single flow, the edge matches that flow by hash regardless of its name (a one-flow node is unambiguous). Renderers present the two lists as the practice's *what you need / what you get*. When the subtree contains `choice` nodes, the two lists are **selection-relative** (normative, see *op semantics* below): computed along the selected branches only, and not presented while any choice on the reading path is undecided
- **`notice` rides along like `content`**: the read root's `notice` on the view, each action's `notice` on its step entry
- **Stale-pin annotation (non-normative)**: views and validators *should* annotate a `from` (or child pin) whose target has known refinements — refinement edges are repository-layer records (§9.1), so this annotation is available only where a hub has indexed them. Informational, never a validation error: informing, not forcing (pins keep addressing old content — git semantics)
- op semantics: `seq` concatenates in order; `par` marks steps parallelizable; `choice` marks alternatives; `loop` marks repetition (count ×N, until "repeat until: \<predicate\>"); `set` is a directory view — one entry per direct child, **no recursive aggregation** (aggregating unrelated practices is noise). **Choice is resolved by a selection (normative)**: reading a practice through a `choice` node means **one** branch is taken. The derived *external inputs* and *final outputs* (above) are **selection-relative**: when the subtree below the read root contains choice nodes, the two lists are computed along the selected branches only — every choice on the reading path contributes exactly its selected branch. **While any such choice is undecided, the two lists must not be presented**: an undecided choice leaves the practice's interface undetermined, and substituting one (union, majority, first branch) is inference — the protocol does none (nominal matching, no inference, §1). Implementations *may* report what remains to be chosen (which choice nodes, which branches each offers). **The selection is reading context, like the read root**: never stored, never hashed, never part of the document (§1 rule 5) — the same subtree with the same selection yields the same view, and a document without choice nodes reads exactly as before
- **Interface compatibility (informative)**: a practice's *external inputs* and *final outputs* (derived above, selection-relative) are its **interface**. Two versions of a practice with equal interfaces — same names and specs, compared as the derived sets **for the same selection** — are **substitutable**: a consumer holding the older one may adopt the newer without re-wiring. Substitutability is a reading-side judgment, never a document field: POP defines no declared interface, and the derived sets are deterministic given the tree and the selection, so any implementation reaches the same verdict for the same pair. Spec equality is literal string equality; near-miss specs are for a person or an agent to judge. **Inequality is only a flag, never a verdict**: unequal derived sets mean "someone should look"; comparisons across different selections are meaningless, and tool-side diffs localize what moved. Compatibility tooling lives with implementations, not in this protocol
- Depth is normalized to the read root: the same subtree read at any granularity yields strictly equivalent views

## 8. Compatibility

- Evolution extends the protocol with optional fields only; absent fields do not participate in hashing, so existing identities are stable
- An implementation that does not recognize a field must reject the document carrying it — silently dropping fields forks hashes — until it is updated
- Skill import maps frontmatter keys into `metadata` **verbatim** (no `x-` prefixing), so independent converters produce identical documents — and identical hashes — for the same skill
- Breaking changes bump the major version; the version policy and history live in the README

## 9. Transport (POP-over-HTTP)

Contract for hub implementations. The reference hub is PractiHub; the `practi` CLI in this repo speaks this transport. Paths below are logical; a hub may prefix them (PractiHub serves them under `/api/v1`). Public reads are anonymous; writes and private reads require authentication — the mechanism and its scopes are hub policy, not part of the protocol. A hub hosts **practice instances** — single-owner repositories whose evolution is a repository-layer commit chain (§9.1); documents themselves stay pure snapshots (§1 rule 5).

| Operation | Semantics |
|---|---|
| `GET /pop/:ref` | Fetch a stored document; `ref` = a `sha256:`-prefixed root_hash. The hub requires the full hash, and so does the CLI (since 1.0 there is no local node pool to resolve a prefix against — clients that keep one may resolve prefixes locally before sending). Content the hub serves publicly is readable anonymously; everything else only by its owner (visibility is hub policy, §9.1) |
| `GET /pop/search?q=&page=&limit=` | Search documents (index text derived by §7 aggregation, including declared inputs/outputs — the index may exceed §7, e.g. recursing into `set` children, recall first; conventions like `produces:X` / `needs:X` over declared flows keep hub query surfaces interoperable). Both title and content match, **title hits rank first**. Search scope — everything public, or the authenticated user's private content included — is hub policy. Empty `q` returns the newest documents. Vector/semantic ranking is a hub-side enhancement, reserved but not part of the contract |
| `POST /instances` | Create an empty instance owned by the authenticated user; `:owner/:name` address it thereafter. Names, descriptions and visibility are hub policy |
| `POST /instances/:owner/:name/branches/:branch/revisions` | **The write gate** — store and register in one call. Body: a document (§1 JSON), an optional commit `message`, and an optional `parent_hash`: the head the document was prepared against (`null` for an empty branch). The server parses per §3, computes the root_hash and stores it **idempotently** (one copy per hash, §9.1), then appends one commit to the branch's chain — `parent_hash` = the branch's current head (absent on the first commit) — and moves the head. The append must be a **fast-forward**. A client that sends `parent_hash` has the server enforce it: a head that differs is rejected and nothing is stored. A client that omits it is asserting that it has already reconciled — divergence is resolved client-side by merge: re-bind the head to an already-stored descendant, or append the merged snapshot as a squash commit (§9.1) |
| `GET /instances/:owner/:name/branches/:branch/revisions` | The branch's commit chain, newest first — the repository-layer history (§9.1) |
| `GET /instances/:owner/:name/branches` | The instance's branch pointers |
| `PUT /instances/:owner/:name/branches/:branch/head` | Re-bind the branch head to an already-stored root_hash — accepted only as a **fast-forward** (the target descends from the current head along the chain); how a client expresses a fast-forwarded merge without re-uploading |

Attachment **bytes are not transported**: attachments carry their content hash plus an optional external `url`; blob bytes stay client-side (§5). A hub that does host blobs exposes its own blob endpoints as an extension.

> **Implementation note — PractiHub (2026-12-19).** The reference hub serves the write gate, `GET /pop/:ref`, `GET /pop/search`, `POST /instances` and `GET /instances/:owner/:name/branches`, and one extension for history rewriting: `POST …/branches/:branch/revisions?force=1` rebuilds an instance's chain from a client-supplied commit list (how the CLI's reword / squash / drop / reset and `--amend` / `--force` are expressed). It does **not** serve `GET …/branches/:branch/revisions` (a branch's chain is returned with the instance's metadata instead) nor `PUT …/branches/:branch/head` (re-binding is carried by the write gate: re-pushing an already-stored root moves the branch pointer without appending a commit). Blob bytes are hosted through the extension named above: reading is `GET /blobs/:hash`; writing goes through an **upload session** — `POST /blobs/uploads` (the hub answers with a short-lived, pre-signed upload link) → the client PUTs the bytes straight to that link, carrying the signed headers and no credentials → `POST /blobs/uploads/:id/complete` (the hub re-hashes the bytes and registers them only after verification; uploading the same bytes again still counts you as the uploader only once all three steps complete). None of this changes the contract; a client written against the table needs only the write gate and `GET /pop/:ref`.

Transport adds, beyond §4.1:

- **Self-containment**: inputs.from may only target nodes inside the document (no external context in transit). A **ChildRef** child (`{ hash }`) is the one allowed external hook: the hub must resolve it against content it already stores — the hash exists → the child is expanded into a full subtree and the canonical tree is stored; the hash is missing → `E_DANGLING` (store the child POP first — through the write gate — then reference it). This preserves self-containment of the *stored* document while letting an author reuse stored content instead of re-inlining it
- **Origin is not a reference**: an `origin` element is a node hash by format, but it is neither a ChildRef nor a `from` — transports and hubs must not resolve, expand, existence-gate, or cascade-delete it, and it contributes no containment or dependency edge. It is document content: it entered the hash at write time (§3.2) and travels with the stored tree, nothing more. (Gating it would turn "declaring one's sources" into "needing a hub's permission", and would break cross-hub lineage — §1 rule 5)
- **Capability negotiation**: a server that does not support attachments must reject documents containing them (preventing hash forks), not strip the field
- Stored content must be the **canonical tree** (parsed, defaults applied), cross-checkable against node hashes

### 9.1 Repository semantics (hub recommendations)

Content addressing fixes *what* a document is; a hub additionally decides *who owns it* and *how long it lives*. The protocol does not mandate a layout, but every hosted hub should implement the following — it is what PractiHub does, and it keeps hubs interoperable on identity while leaving policy to each hub:

- **One copy per hash.** Storage is content-addressed: identical content (same root_hash) is stored once. A repeated store of the same root_hash is idempotent — it returns the existing record and never creates a second copy. Authorship plays no role in storage; it is carried by instances (below).
- **Instances are single-owner repositories.** A practice instance is one user's repository for one practice lineage: it owns a commit chain (§1 rule 5), and its branches are pointers into that chain. The owner controls the instance's branches and history; accounts, authentication and transfer are hub policy.
- **Children are first-class documents, inline or referenced.** Every child — an inline subtree or a `{ hash }` ChildRef (§2.3) — is stored under its own hash; a ChildRef resolves against already-stored content (missing → `E_DANGLING`) and never stores a second copy (content-addressed dedup). A child subtree may reference nodes outside itself (`inputs.from`, §1 rule 4): treat such references as dangling rather than rejecting the child — its identity is its hash, not flow-closure.
- **Commit chain.** An instance's evolution is a chain of commits — `{ seq, root_hash, parent_hash?, message?, created_at }`, one row per stored version; `parent_hash` names the head the commit grew from (absent on the first commit). Pushing a document appends one commit and moves the branch pointer (§9); the document itself carries none of this — it is a pure snapshot (§1 rule 5). Branches are pointers into the chain: a fast-forward re-binds the pointer, a diverged merge appends a squash commit. Because the chain is instance-owned, history never depends on who else has seen the documents.
- **Refinement indexing.** A practice instance may declare a `refines` edge — the root hash of the practice it improves (the fork relation of the practice world). The edge is **instance metadata, not a document field**: it lives beside the instance's history, may dangle, and is never validated by the document grammar. The hub keeps the reverse index (hash → the instances refining it), so anyone referencing a hash can discover that improvements of it exist. Publishing a refinement is optional — the edge is a lineage pointer, never enforced; several refinements of one hash form a candidate list, and ranking belongs to the trust layer, not the protocol. Annotation is advisory and never blocks validation. Node-level `origin` (§1 rule 5) is a different record: content provenance declared inside the document, not an instance-level claim of improvement. The two coexist; a hub must not infer one from the other — "the content changed" does not mean "this practice improves that one".
- **Lineage indexing.** Beyond the instance-level `refines` edge above, nodes may declare **origin** (§1 rule 5) — the content-level lineage. A hosted hub that wants to serve lineage queries should index each declared edge `(child_hash, parent_hash)` and resolve origin-carrying nodes by **both** the node hash and its stripped hash (§3.2), so lookups match derivatives and originals alike. Whether an origin declaration is *genuine* is a trust-layer question, outside the protocol: a hub may verify declarations against its own public records, but it must publish its verification criteria, and the criteria live in hub policy so they can evolve without touching this spec. Declared edges and inferred edges are different things: if a hub derives lineage edges of its own (e.g. a one-off offline migration over legacy content), it must label them as **inferred** and never present them as the author's declaration — a node without `origin` is original (§1 rule 5), and a hub must not silently overwrite that statement. Lineage traversal may be depth-capped (implementation policy).
- **Update discovery (2026-12-19).** A hub that serves update discovery — a client asking "which of the nodes I reuse have newer versions upstream" — matches candidates through the lineage index: a different node declaring the same origin is presented as "another version of the same source". Two such versions can nonetheless be the same step in disguise: rewriting one step re-points the wiring of its neighbours (`inputs[].from`, §1 rule 4), and a re-declared provenance changes `origin` — so a candidate can differ from the current node by its hash while the step itself is unchanged. A discovery row should therefore carry the node's **content hash** (informative): the hash recomputed after dropping `origin` **and** the wiring pointers (`inputs[].from`) — the §3.2 stripped-hash rule with the wiring pointers excluded as well — and a client treats a row whose `content_hash` equals the leaf's own as **not an update**: same step, differing only in wiring or provenance bookkeeping. Rewiring is not a rewrite — tools write no `origin` for it (§1 rule 5), so one declared origin legitimately spans two node hashes, and only the content hash tells them apart as "the same step".
- **Succession and discovery policy (2026-12-31).** The protocol's only succession signal is the declared origin edge: a node is a successor of X only by declaring X in its `origin` — nothing else (not time, not authorship) makes one version succeed another. A hub may additionally expose bounded multi-hop traversal over the lineage index (exact-depth ancestor and descendant layers, and an enumeration of terminal descendants) as implementation policy. What a discovery client *surfaces* as an "update" is hub and client policy: same-origin alternatives are legitimately presentable, and ordering or filtering among them (for instance by first-storage time) lives entirely in that policy — the declaration edge is the one signal it may never invent.
- **Retention.** Content addressing makes sharing free: nodes are stored once and reachable from many chains. Retention follows chain reachability — content survives while some instance's chain (or a stored document) reaches it; deleting an instance reclaims what only it referenced, and content shared with other instances survives. The cascade order is hub policy; validation (§4.1) is never a retention mechanism — a `E_DANGLING` answer means the target is genuinely absent, not that policy may reclaim it.
- **Work in progress** (3.1.0). A document whose root carries `wip` (§2.3) is unfinished by its author's own statement. It is a real document: a hub stores, addresses and serves it like any other, and its visibility is the same hub policy as every other document's. What the flag carries is a recommendation for **discovery**: a hub should keep a work-in-progress document out of the surfaces where readers look for a practice to follow — search, feeds, recommendations — while still serving it to anyone who arrives with its address or its instance page; and it should refuse trust-layer records that presuppose a finished practice (an outcome of following it). Finishing is the author's push of a version without the flag; nothing else moves
- **Visibility.** Publication status is a hub application-layer policy, not part of the protocol: hubs decide what non-public means and who may read it.
- **Blob retention.** Blob bytes are not transported (§9); they live client-side or at external urls. A hub that chooses to host blobs may let them outlive the documents that reference them; garbage collection is hub policy (§5) — such a hub should not delete a blob while any live document carries a pointer to it.
- **The trust layer.** Author identity beyond the instance's owner, cryptographic signatures, execution proofs and timestamps are trust-layer records: they live beside the repository layer, never inside documents and never in the hash — a signed document would change identity with every signature. (Mainstream counterparts: W3C PROV, sigstore/in-toto.) A companion specification may define them; this protocol only fixes the boundary: documents stay pure content (§1 rule 5)

## Appendix A: Test vectors

Implementations must reproduce every value below. Inputs are canonical node objects (nodes carry no ids); children contribute their **own hashes**, so the vectors are order-dependent — A2 wires `from` to A1's hash, A3 pins A1/A2. Sample data includes the non-ASCII `°` (U+00B0), pinning multi-byte handling. Regenerate with `sdk/scripts/vectors.ts`.

**A1 minimal action**

```json
{ "type": "action", "name": "Boil water", "content": "Heat until boiling." }
```

```
hash = sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377
```

**A2 full-field action** (description + license + metadata + inputs + outputs; `from` = A1's hash)

```json
{ "type": "action", "name": "Pour", "description": "Fill the cup",
  "content": "Pour along the wall to 70% full.",
  "license": "CC-BY-4.0",
  "metadata": { "x-demo": "teapot" },
  "inputs": [{ "name": "hot water", "from": "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377" }],
  "outputs": [{ "name": "cup of tea", "spec": "85°C" }] }
```

```
hash = sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f
```

**A3 practice pinning A1 and A2** (children contribute their own hashes)

```json
{ "type": "practice", "name": "Make tea", "content": "", "op": "seq",
  "children": [ { "hash": "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377" },
                { "hash": "sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f" } ] }
```

```
hash = sha256:95d4872db873283352020393a00381bfda021038ac701a107c33be8cab571d3a
```

**A4 equivalence**: adding leading/trailing whitespace to A1's `content` leaves the hash unchanged (trim rule)

**A5 blob vector**: the bytes `photo-bytes` (UTF-8, 11 bytes)

```
blob hash = sha256:dac6f451810bc38390a3b6e278d686b332a77cf21b2ea95145ad73722b77035d
```

**A6 stableStringify**: `{b:1, a:undefined, c:[2,{d:null}]}` → `{"b":1,"c":[2,{"d":null}]}`

**A7 ChildRef ↔ inline interchangeability**: the A3 practice written with A1/A2 **inlined** instead of ChildRefs hashes identically — both forms contribute the same child hashes (§3.2), so they are interchangeable.

```json
{ "type": "practice", "name": "Make tea", "content": "", "op": "seq",
  "children": [
    { "type": "action", "name": "Boil water", "content": "Heat until boiling." },
    { "type": "action", "name": "Pour", "description": "Fill the cup",
      "content": "Pour along the wall to 70% full.", "license": "CC-BY-4.0",
      "metadata": { "x-demo": "teapot" },
      "inputs": [{ "name": "hot water", "from": "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377" }],
      "outputs": [{ "name": "cup of tea", "spec": "85°C" }] }
  ] }
```

```
hash = sha256:95d4872db873283352020393a00381bfda021038ac701a107c33be8cab571d3a   // identical to A3
```

**A8 Merkle**: A7 with one descendant edited (`content` of Pour → `"Pour along the wall to 80% full."`) hashes differently — the root covers the whole tree (§3.3), so a descendant edit always moves the root hash.

```
hash = sha256:1974200356cf6d553ff2fce2305460c3c20d6f6e46155180070eb0fc5e62488f   // differs from A3/A7
```

**A9 `notice`** (2.2.0): the field participates in the hash; whitespace-only ≡ absent

```json
{ "type": "action", "name": "Boil water", "notice": "Do not overfill the kettle.", "content": "Heat until boiling." }
```

```
hash = sha256:25d75b54fd0f28bcacb61644c325cb12c4c2df665e389d89d0410b9949455a41
```

The same node with `"notice": "  "` hashes exactly as A1. A document that never carries `notice` hashes as it did before 2.2.0; one that carries it is rejected by implementations of 2.1.0 and earlier (`E_SCHEMA`, §8) until they are updated.

**A10 `origin`** (3.0.0): A2's `Pour` derived by modification — content changed, `origin` declared. The parent hash is A2's; the vector also asserts the **stripped hash**: removing `origin` and re-hashing yields the hash of the bare derived node.

```json
{ "type": "action", "name": "Pour", "description": "Fill the cup",
  "content": "Pour twice along the wall.",
  "license": "CC-BY-4.0",
  "metadata": { "x-demo": "teapot" },
  "origin": ["sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f"],
  "inputs": [{ "name": "hot water", "from": "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377" }],
  "outputs": [{ "name": "cup of tea", "spec": "85°C" }] }
```

```
hash          = sha256:6158b8ba75b0168f437b1e8d6dd53df39359655717b7cf788864057d8c156792
stripped hash = sha256:98aa91257e5c06626d58f7ae6b5d50dfa3ab3319e92ae516cc1f833b490b0f93
                (= the hash of the same node without `origin`)
```

**A11 `origin` is a set** (3.0.0): the order of `origin` elements does not affect the hash — same parents in any order is the same node (§3.2 sorts; cf. object keys, §3.1).

```json
{ "type": "action", "name": "Boil water", "content": "Heat until boiling.",
  "origin": ["sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f", "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377"] }
```

```
hash = sha256:f9444c3fa59df8e945a3e64f2843475d3a492e218dab12412c79c5604390877f
       — identical for origin: [A1, A2] and origin: [A2, A1]
```

**A12 `wip`** (3.1.0): A3 as a document root carrying the flag — the field participates in the hash, so finishing (pushing a version without the flag) is a new identity. Only the literal `true` is legal; `wip` on an action or on a non-root practice, or with any other value, is `E_SCHEMA` (§6).

```json
{ "type": "practice", "name": "Make tea", "content": "", "op": "seq", "wip": true,
  "children": [ { "hash": "sha256:f461f429ee82f6a3298aaac20adbfbec1c4d7c3aaf181dc24e653eaab75c3377" },
                { "hash": "sha256:7846bcba677a1585219647dfe6ba137cdaa9b4335a7b25c6991580e19ffe233f" } ] }
```

```
hash = sha256:968f74b3b65c2658831a10af31cf265022ceffc2dce97294c9b0cb6c9ac0a5af
       — the same tree without `wip` hashes exactly as A3; documents that never
         carry the field hash as they did before 3.1.0, and one that carries it
         is rejected by implementations of 3.0.0 and earlier (`E_SCHEMA`, §8)
```

The same node with `"origin": []` hashes exactly as A1 (empty ≡ absent, §1 rule 2). A document that never carries `origin` hashes as it did before 3.0.0; one that carries it is rejected by implementations of 2.2.0 and earlier (`E_SCHEMA`, §8) until they are updated.
