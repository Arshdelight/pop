# Authoring a POP: quality standards

Loaded on demand from the use-practi skill (SKILL.md); its session-to-practice recipe points here.

## Writing quality

Check every document against these before committing it.

### Shape of a good practice

| Part | Must be | Must not be |
|---|---|---|
| Root `name` | the result the reader gets — “煎出一块外焦里嫩的牛排” | a method chain (“X：A + B + C”), a topic (“关于牛排”) |
| Root `description` | one sentence describing the whole practice more concretely than the name: where it starts, by what route, to what result. ≤ 50 Chinese characters / 25 English words | who it is for; a list of techniques; a paragraph |
| Root `content` | optional — guidance for doing the practice, never a description of it: when it fits the reader's case and when it does not, where to start or skip, what to substitute. One or two lines | what the practice is or how it works (the `description` and the table of contents already say that); the *what you need / what you get* lists (they are derived — never restate them); time and level by default; dead-end analysis; background |
| Root `notice` | a caveat that holds for the whole practice and explains no single step | a pitfall of a single step (that belongs on that step's `notice`) |
| Step `name` | verb + object — “擦干表面并撒盐” | a topic (“锅温”), a note (“提示词写法”), history (“已弃用”, “备用”, “v2”) |
| Step `description` | the one line shown in the table of contents: what the step is for, in plain words — read top to bottom, the contents explain the practice. ≤ 25 Chinese characters / 15 English words | missing; a label that only restates the name (“把冷藏的牛排放到室温”); parameter names |
| Step `inputs` | everything the reader has to get: each material, tool, account, file and fact they are not presumed to already have, plus the products of earlier steps (`from`). This is where *what you need* comes from | a tool the reader has to get but the step does not declare; something the reader is presumed to have or thinks up on the spot; a list standing in for the things to get (see **Flows**) |
| Step `content` | **how**, exactly — values, commands, the names of buttons and menu items — including the variants and fallbacks a reader needs to do the step their way (no thermometer → minutes by thickness; in a hurry → warm water) | the done-when check (that is `outputs`); what the step is for (that is `description`); what to avoid (that is `notice`); restating inputs or outputs |
| Step `notice` | the pitfalls of this step — what goes wrong otherwise, then what to do instead. Optional — most steps have none; ≤ 2 sentences | a way of doing the step (a variant, a fallback — that is `content`); the reason the step exists (that is `description`); instructions, encouragement, background; anything already in `content` |
| Step `outputs` | what the step yields, with the done-when check as `spec` | missing (that is the CLI's `W_NO_VERIFY`) |
| Structure | `seq` by default. `choice`, `loop`, `par` only where the reader's path branches, repeats, or truly does not care about order. Phases (nested practices) past 8 steps | a structure that mirrors the order *you* happened to try things |

Lengths are given for Chinese prose; for English, count words instead.

Time and level are optional. Add a time only when it changes the reader's decision (an 8-week plan is not a weekend), as part of the one root `content` line.

### Size budget

- **3–8 top-level steps.** Fewer than 3 with no judgment in them is an action, not a practice. More than 8 needs grouping into phases. Depth ≤ 3.
- **Step `content` ≤ 300 Chinese characters / 180 English words** of prose, variants and fallbacks included. A parameter-heavy step may run to 350; past that the step is doing more than one thing. Fenced code blocks and tables do not count — they are compact reference material, not prose to read. (A table past 8 rows is still a sign the step is doing too much.)
- **`notice` ≤ 2 sentences.** A caveat that needs a paragraph belongs in the discussion, not on the page.
- **One action per step.** If you cannot write a single done-when check for the whole step, it is two steps.
- The CLI's `W_CONTENT_LONG` fires at 2000 characters of prose. That is a floor for "several steps are sharing one node" — never a target.

### Voice — write it to be read

No lint checks this. It is still a rule: the reader opens the page and reads `description`, the two lists and `content` top to bottom, and a wall of parameters is not readable.

These rules are about **what goes where** — which field carries which sentence — and about **what comes before what** inside a paragraph. They are deliberately not rules about sentences. You already write well; what makes a page read mechanical is a template applied step after step (“因为……所以……”, “先……再……”, a dash in front of every reason). Never turn the logic below into a sentence pattern.

- **Three fields, three jobs.** `description` says what the step is for; `content` says how to do it; `notice` says what goes wrong otherwise. The why is the `description` — shown under the title, before the lists and the how — so the reader still meets the reason before the action, and the table of contents reads as the logic of the practice. The pitfall is the `notice` — on the step where it bites, what happens otherwise, then what to do instead — so a reader (or an agent) can gather every `notice` into one list of what to watch for. POP records how a thing is done; what to avoid sits beside it, never inside it.
- **A variant is how, not a pitfall.** A reader without the thermometer still has to do the step: the minutes-by-thickness timing is `content`, not `notice` — a how hidden at the bottom of the page is a how skipped. Test each sentence: *does the reader do what it says?* → `content`. *does the reader avoid what it describes?* → `notice`.
- **An action is one operation (工序).** One transform, one check, one install. When a step chains several transforms and one of its intermediate products has a done-when check of its own, is consumed on its own, or has a fallback branch, it is a practice: make each of those an action, wire them with `from`, and give the practice a `description` that states the reason for the whole phase in one or two plain sentences. Transforms with no life of their own (upscale, blur, re-threshold) stay in one action.
- **The description is plain, the content is exact.** The description is one sentence in everyday words, with no parameter names; the exact values live in `content`.
- **One thing per paragraph.** Separate paragraphs with a blank line (`\n\n`), and put a blank line before a fenced code block — without it the block renders as inline code.
- **Connectives: natural, varied, often absent.** The order of the sentences already carries the logic, so most paragraphs need none. Keep one where the turn is not obvious, and let it differ from the one before: the same word (“所以”) on every paragraph is a tic, a different conjunction on every paragraph is a performance. Read the page aloud once; whatever you would not say, rewrite.

### Detail: keep vs cut

“Detailed” means *exact where it matters*, not *complete*.

**Keep, exactly:** commands, paths, config keys and values, thresholds and timings, the names of buttons and menu items (quote them), required tools, versions and accounts, the done-when check — and one worked example of every value the reader must substitute, labelled as an example.

A constant measured against a third-party service — a pixel box, a selector, a URL pattern — has a shelf life. Date it where it stands (`2026-12, 2816×1584 output`), keep the step that measures it on the path before the step that uses it, and never make your measurement the default the reader runs without measuring: the month the upstream changes, that default is wrong and the reader trusted it.

**Cut:**

- **A pitfall goes into `notice`** on the step where it bites — what happens otherwise, then what to do (see **Voice**); a variant or fallback of the how stays in `content`. Routes you tried and dropped, tool comparisons, post-mortems: out of the document altogether; POP has no place for them.
- **Values that were only true for you**: one-off coordinates, your machine names and paths, timestamps, “本例” numbers nobody can reuse.
- **Background, tool manuals, option lists, parameter sweeps.** The why under **Voice** is the one line of background a step gets — what the reader needs in order to do it, no more.
- **History words**: 已弃用 / 备用 / 原方案 / v1 / deprecated / legacy. The document is the current route; history lives in the commit chain.
- **Raw output and logs.** Keep only the one line the reader must compare against.
- **Anything the root page already says.**

### Code

- Commands and code go in fenced code blocks, runnable as written, with the places to substitute marked (`<your-domain>`, `<你的电脑名>`). Never describe code in prose — a paragraph explaining what a script does cannot be run.
- A script of up to a few hundred lines goes inline, whole, in the step that runs it — fenced code is outside the prose budget, so length is never a reason to shrink code into a description. Cut what the reader need not see or change (boilerplate, generated output); what remains and still will not fit is two steps. The hub takes images and UTF-8 text files as attachments (`practi blob add <file> --at "<step name>"`): attach what is too long to read inline — a whole script, a config, several files the reader must run or copy — and point at it from `content` by file name.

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
  - from an earlier step — the **same `name`** as that step's output, plus `"from": "@<step name>"`. The label is the producing step's `name` — a node's `name` in this document, never an output's name (writing the output's name is `E_SCHEMA`; the `hint` names the step to point at). A pulled draft already wires this way.
  - **named in full, on the step where the reader first gets them.** Each external thing carries its own line: the list the reader works out on the spot (“配件清单”) is that step's `output`, and the things it names are inputs on the step where they are bought (“下单与验货” carries 主板、CPU、显卡…, one line each); a list that exists outside the practice (“上个月的账单”) is an input itself. Downstream steps keep consuming the step's product (“已验货的配件”) — the wiring stays and the things still get their lines.
  - never what the reader is presumed to already have (their own body, the devices and apps the practice is done with — write the step as simply using them), nor what they think up on the spot. Not sure whether the reader has it → declare it: a skipped line costs the reader a shrug, a blocked step is not. *What you need* is a to-get list: an entry earns its line only if, before starting, the reader has to go and get it. What takes real judgment to think up is not an input either — it is a step, and its result that step's `output` (**Only actions are nodes**).
- Nothing restated in prose: not in `content`, not on the root.
- Then check the result: *external inputs* must read like the practice's shopping list — every line something to get — and *final outputs* like its deliverable. For every step ask: *where does the reader get each thing this step uses? Buy, install, sign up or look up → a line here; “an earlier step gave me a list of them” does not answer it.* A tool missing from the first → an undeclared input. A line nobody has to get → an over-declared one. An intermediate product showing up in either → a consumption you forgot to wire.
- Branches: when `choice` branches produce the same thing, give both outputs one name and wire the next step to each producer — one input entry per `from`, each naming its own step (`pan-seared-steak.json`: “煎到三分熟的牛排” comes from `@每面煎 2 分钟不要翻动` and `@连锅放进烤箱烤到中心 50℃`).
- Loops: wire the loop's first step to what precedes the loop. Never wire backwards inside a loop — it closes a dataflow loop (`E_SCHEMA`).

### Reader's perspective

Every step is written for a stranger redoing the practice — the subject of every step is the reader. A step whose `content` references assets the reader cannot have — your other sites, your own repos, your team or employer, your company's template library, sibling projects of yours — is a violation, **whether the values are real or invented, and whether or not lint passes** (lint sees values, not perspective; this check has no tool, only you). Generalize the step into the action the reader would run — “把修好的模式沉淀进你自己的模板仓库” — or cut it. This binds on every practice meant to be shared, public now or later.

Everyone the document speaks of is someone the reader can be or reasonably has: the reader does the steps, runs the checks, holds the roles. When the practice came from a request, state the requirement itself, not who assigned it (“要求：支持离线播放”；“人耳听感交给老板” fails this — the by-ear check is the reader's own done-when test). The voice may stay subjective (“你”).

A practice kept private is exempt — private storage is where author-specific detail belongs, recorded in full. When the practice *is* your own setup (a fleet of client repos, an internal pipeline), the split is the supported shape, not a compromise: keep the full-detail version private and publish the generalized route as a separate instance — one practice, an open version and a self-use version.

### Sanitized

Remove values specific to the author that a reproducer won't reuse: own repos, accounts, usernames, addresses, phones, credentials, personal hostnames/IPs — even embedded in commands, and even inside attachment bytes (screenshots, logs). Replace with descriptive placeholders (`<your-github-username>/repo`). Keep third-party package names, public endpoints, standard tools, and command structure. Like **Reader's perspective**, this binds on a practice meant to be shared; a private one may keep its own values.

The version message is public surface too: the version list of a public practice is readable by anyone, so a `push -m` message follows the same rules as the document body. Clearing one afterwards means `history reword` (`--dry-run` shows the result first).

An outcome's `--note` and `--ref` descriptions are public text too: the same rules apply. A failure reason tends to carry your own paths and machine names — generalize them before `practi outcome set`.

### Licensed

A public practice without a `license` grants no reuse rights (pop-spec: empty ≡ absent; the hub applies no default) — on a platform for circulation that is a defect, not a neutral choice. Write `CC-BY-4.0` unless the user says otherwise: the blank draft from `practi new` already carries it, and a hand-written `doc.json` takes it at the root. A private practice may leave it out.

### Bounded

One document is one thing a reader pulls up and follows end-to-end for a single trigger. Sessions are time units; practices are structural ones — "record a session" means extracting the *practices* the session produced (zero, one, or several documents). Split when the parts would be invoked by different triggers or share few or no steps; if what remains has 1–2 steps and no judgment content, it was an action — don't manufacture a document around it.

**One topic, many practices: compose, never copy.** Practices stay small; a topic grows by composition. When the reader would do several of yours in a row, the larger practice's children are `{ "hash": … }` references to the small ones — verbatim reuse keeps one identity, credit and `practi outdated` tracking, where a pasted copy is a second source of truth that drifts. Before writing a step an existing practice already covers, `practi search --node` and reference it. In the composing practice those members are its **steps** — write of them as steps ("step 1…", "第 1 步…"), never as articles. Choose that practice's `op` by whether the reader really does them in order: `seq` only when one step has to follow another; a directory of related practices the reader picks from is `set` (the spec gives `set` no recursive aggregation on purpose — its *what you need / what you get* stay empty); where the reader's path forks, that is a `choice` node whose children are the references.

## Exemplars

Five complete practices live in the skill's `examples/` directory (written in Chinese; the rules are language-neutral). All five are written the way **Voice** describes: each step's `description` says what the step is for, `content` is only how (variants and fallbacks included), and a `notice` carries only pitfalls. Before writing a new practice, open the one closest in shape and match its level of detail:

| File | Domain | Shape | What to learn from it |
|---|---|---|---|
| `pan-seared-steak.json` | cooking | `seq` + `choice` | two branches yield one named product and the next step is wired to both; each step's `description` says what it is for, the no-thermometer timings stay in `content`, and the three pitfalls (hot water, salting early, carry-over cooking) sit in `notice`; the root `description` describes the whole practice — means, object, result |
| `first-5k-in-8-weeks.json` | fitness | `seq` + `loop` (count), with a `par` week | a repeating routine; a progression table in one step; a practice-wide `notice` on the root; a decision the reader makes is a step, and what they decided is that step's `output` |
| `monthly-budget-routine.json` | personal finance | short `seq` | how short a complete practice can be — five steps, the root `content` is one line; amounts the reader works out are that step's `output`, never an input |
| `daily-folder-backup.json` | computing | `seq` + `choice`, code blocks | one product wired forward through three steps; a dry run before the real command; a restore test; only what the reader has to get is declared — what they are presumed to have is simply used in `content` |
| `patch-a-nail-hole.json` | home repair | `seq` + `loop` (until) | every tool and material declared on the step that uses it — the root's *what you need* is entirely derived, and reads as a list of things to buy |

To see one the way a reader will: `practi lint <this-skill-dir>/examples/<file>.json` — read-only, no draft needed — it prints the derived *what you need / what you get* lists next to any hints (the two `choice` exemplars keep the lists empty until you decide the branch: `choices_needed` names what is missing, `--choose <node-hash>:<branch-hash>` decides it).
