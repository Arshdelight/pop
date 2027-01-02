# practi 输出契约——每个命令输出什么、失败长什么样、退出码是多少

本文件是 practi 输出的**唯一依据**（stdout 形状、退出码、错误码）。改任何命令的输出、错误码或退出码时，同一次改动里更新它（见仓库根 `AGENTS.md`“输出形状以 docs/output-contract.md 为唯一依据”）。实现与它对不上时按 bug 处理：要么改实现回到本文件，要么定案后改本文件——不要两边各改一点。

practi 1.0（2026-12-19）起实践只住在 hub 上、本地只有工作稿——本文件按 1.0 重写；0.48 及之前的本地实例命令（`clone`、`commit`、`switch`、`merge`、`note`、`similar`、`web`、`gc`、`export`、`init`、`skill import/export`）全部退役，见第三节的 `E_RETIRED`。

## 一、总则

1. **stdout 只有一个 JSON 值**：一条命令成功时，stdout 恰好是一个 JSON 值（`printJson`：两空格缩进、末尾换行），没有任何别的字符。数组也是“一个值”（`ls me`、`collection ls`）。
2. **hub 应答原样**：连 hub 的命令，凡是 hub 的应答体就是这个命令的结果，就把应答的 JSON 值原样输出——不包壳、不改字段名、不挑字段。“原样”指值原样，不是字节原样（字节原样是 `practi api` 的事）。命令另有本地事实要给（后果提示）时，**在同一个对象上加键**，不动 hub 的键。
3. **没有文本模式**：0.48 的 `--json` 形状就是唯一输出；`--json` 开关留着，传不传都一样（兼容，不报错）。
4. **哈希一律全形**：结果对象里的哈希都是 `sha256:` 加 64 位十六进制。命令行上的哈希可以省 `sha256:` 前缀，不足 64 位一律不是哈希（本地没有节点池，没有东西能解析前缀）。
5. **后果提示进对象**：后果提示进结果对象的 `warnings` 数组（字符串）；没有就不带这个键。给人看的提示（质量提示、版本检测、“已打开浏览器”、`next:` 指引、改写后版本编号变了）走 stderr。
6. **失败不在命令里打印**：命令遇到失败一律 `throw`，由最外层 `reportFatal` 统一在 stdout 印错误对象、设退出码。
7. **错误对象自带提示**：`{ error: { code, status?, message, hint?, usage?, details? } }`。`hint` 是“下一步执行什么”（带能直接拼的标识），给 agent 读，所以放在对象里而不是 stderr。失败时 stderr 不打印错误的文本。hub 的应答体里写了 `hint` 的（2026-12-24 起，如 422 协议校验的“怎么改”），CLI 没有更具体的提示时原样带出。
8. **两个例外**（stdout 不是 JSON）：`--help`／`help`、`spec`。
9. **一种原因一个码**（2026-12-12 用户定：“只要建不出来，给到agent的报错码一定要把理由写具体，不然agent不知道是具体为什么”）：同一类操作的不同失败原因不能共用一个笼统的码；hub 的原话太短时，CLI 在 `message` 里写清是哪条规则挡的、这次命令有没有留下东西，`hint` 给能照着做的下一步。别名与组织的失败表在 `cli/src/cli/hub-hints.ts`。
10. **文档问题走报告，不走错误出口**：`lint` 把文档本身的一切问题（坏 JSON、引用取不到、导入被拒、校验问题）放进结果的 `errors` 清单，退出 1；只有用法错、未登录、缺范围照旧走错误对象。`push` 遇到同样的文档问题回 `E_LOCAL`，`details` 带同一份清单。这样 `lint` 的输出形状只有一种。
11. **名字规则一份**（唯一真相是 SDK 子路径 `@arshdelight/pop-sdk/names`，hub 同源）：账号名与别名名 1–20 个字符、实践名／分支名／工作稿名／实践集名 1–40 个字符，都按码点计；可用任何语言的文字与数字，连字符 `-` 与下划线 `_` 只能放在中间，首尾须是文字或数字，组合符号每个名字最多 8 个；发送前归一（去首尾空白→NFKC→小写）。CLI 本地预检的位置：`new <稿名>`、`pull` 的显式稿名、各命令的 `--alias <名>`、`alias create|rename`；不合法 → `E_USAGE`、退出 64、不发请求，`message` 写明是哪一条规则。保护名、占名、内容审核一律由 hub 判。

## 二、退出码

| 退出码 | 什么时候 |
|---|---|
| 0 | 成功（含 `--help`、`version`；`lint` 只有 `W_*` 提示时也是 0） |
| 1 | hub 拒绝（401、403 以外）或出错、hub 应答读不懂、网络不通、本地检查拒绝（`lint`／`push` 的文档问题、`E_HEAD_MOVED`、工作稿重名）、找不到对象、未预期的异常 |
| 2 | 未登录、凭据已失效（`PRACTI_TOKEN` 被 hub 拒、OAuth 续签被拒、身份文件的 hub 与 `PRACTI_HUB_URL` 不一致），或用的是已退役的 AK（`prak_…` 令牌——不发请求） |
| 3 | 权限不够（hub 回 403；本地预检发现凭据缺危险范围；本地预检发现对这处实践不可写／不可管理——`E_FORBIDDEN`） |
| 64 | 用法错（未知命令、参数不对、缺必填）；**缺 `--yes` 也算**（`delete`、`collection delete`）；**退役命令也算**（`E_RETIRED`，`message` 带指路话） |

## 三、错误码

| `error.code` | 退出码 | 什么时候 |
|---|---|---|
| `E_USAGE` | 64 | 用法错；带 `usage`（这条命令的正确写法，`practi ` 开头）。已退役的选项（`--dir`、`--remote`、`new --base`、`fork --clone`、`delete --local`）没有指路机制，照常报它 |
| `E_RETIRED` | 64 | 退役命令：`clone`、`commit`、`switch`、`merge`、`export`、`note`、`similar`、`web`、`gc`、`remote`、`skill import`／`skill export`（子命令级）、`list`／`remove`／`publish`、更早的 `claim`／`unclaim`／`fetch`／`repair`／`migrate`／`instance`／`practice`／`init`／`config`、`sub-account` 六子命令。`message` 是 `` `practi <命令>` was retired — <指路话> ``，本地实例命令的指路话末尾带 `(local practice folders are no longer read — their content is on the hub)`；有明确替代命令的带 `hint`（那条能直接执行的命令，如 `practi pull <owner>/<name>`） |
| `E_NOT_LOGGED_IN` | 2 | 写命令没有身份（读命令在从没登录过的配置家上以匿名发，见“五、预检与兜底”）；`PRACTI_TOKEN` 被 hub 回 401；OAuth 续签被拒；用了已退役的 AK |
| `E_SCOPE` | 3 | hub 回 403 且 code 是 `E_SCOPE`；或本地预检发现凭据缺 `practice:delete` |
| `E_FORBIDDEN` | 3 | **本地权限预检**（零请求）：追加时实例视图 `writable` 为 false（别人的实践、协作者 viewer）；`--amend`／`--force`／`history` 时 `manageable` 为 false（协作者）；`branch` 建支／删支时 `writable` 为 false。`message` 说清是谁的实践，`hint` 给 `practi fork` 与请主人加 editor 两条路。hub 回 403 的其它情形 code 照 hub |
| hub 的 code | 401→2，403→3，其余 1 | hub 回非 2xx 且应答带 `code`（`E_DUPLICATE`、`E_INSTANCE_NOT_FOUND`、`E_DEFAULT_BRANCH`、`E_ANONYMOUS_ADDRESS_TAKEN` …）；`status` 是 HTTP 状态；应答体带 `hint` 的，CLI 没有更具体的提示时原样进 `error.hint` |
| `E_HEAD_MOVED` | 1 | 追加时基准不是目标支现在的头——**本地预检就拒**（无 `status`，零写请求）；漏网时 hub 的 409 同码（带 `status`）。`hint` 给三条路：换名重拉、当新实践推、另起一支 |
| `E_DRAFT_EXISTS` | 1 | `new` 撞了已有的工作稿名；`pull` 的目标工作稿改过，或未改过但来自另一个来源（不被覆盖）。`hint` 给出路 |
| `E_DRAFT_NOT_FOUND` | 1 | `edit`／`lint`（按稿名）／`push`／`blob add <稿名>`／`outdated <稿名>` 找不到工作稿；`hint` 是 `list drafts with practi ls` |
| `E_BLOB_MISSING` | 1 | 文档指向的附件字节本地没有（记了待传却读不出），或 hub 回它（字节不在 hub 上）；`details` 逐个列哈希，`hint` 给 `practi blob add <稿名> <文件> --at <节点>` |
| `E_BLOB_UPLOAD` / `E_BLOB_UPLOAD_MISSING` / `E_BLOB_CORRUPT` | 1 | 上传会话没走完（2027-01-02 三步起）：`E_BLOB_UPLOAD`＝hub 签发的直传链接被拒或网络失败，或完成时会话 id 无效／过期／不是本人的；`E_BLOB_UPLOAD_MISSING`＝完成时暂存字节不在了（没传上去或已过期）；`E_BLOB_CORRUPT`＝完成时 hub 重算的字节与声明的哈希不符。三者 `hint` 同款：重跑 `push`；反复失败就 `practi blob add <稿名> <文件> --at <节点>` 重挂再推 |
| `E_NODE_NOT_FOUND` / `E_DUP_NAME` / `E_BLOB_DUP_NAME` | 1 | `blob add --at` 放不准：没有这个节点（前者）、名字匹配多个内联节点（`details` 列候选）、同节点已有同名条目 |
| `E_NOT_FOUND` / `E_BRANCH_NOT_FOUND` | 1 | 版本号不在链上（`history <动作> <ref> <seq>`、`branch <ref> <支> --from vN`）；ref 指的支不在实例上（`history`、`branch <ref>@<支> <新支>`）；空支不能当新支的起点。都零写请求，`hint` 指向 `practi log`／`practi branch` |
| `E_LOCAL` | 1 | 本地状态不满足、又没有更具体的码；`push` 的文档有问题时也是它（`details` 是 `lint` 同款的 `errors` 清单） |
| `E_JSON` | 1 | 文件不是 JSON（`lint` 的 `errors` 里；`new --from`、`blob add --at`、`fix` 的错误出口）。`message` 原样是 JSON 引擎的原话，带出错的行号与列号（Node 22 及以上） |
| `E_DANGLING` | 1 | `{ "hash": … }` 子引用在 hub 上不存在或无权读取（`lint` 的 `errors` 里；`hint` 说“不存在与无权同口径，确信存在就先 `practi login`”） |
| `E_HUB_ERROR` | 1 | hub 回非 2xx 但应答没有 `code`；或 2xx 但应答体不是 JSON；hub 回的文档验根不符；实例的历史链在 hub 上是断的（改写前的闭合检查） |
| `E_HUB_UNREACHABLE` | 1 | 网络、超时、token 端点不可达 |
| `E_HUB_UNSUPPORTED` | 1 | 旧 hub 没有这个接口（别名、节点检索要 practihub v0.2.61 起；批量更新检测要 v0.7.0 起——常量 `MIN_HUB_POP3_VERSION`，`cli/src/cli/hub-hints.ts`；照做结果：带照做结果的 hub 起（2026-12-25 第一批），message 不写版本号） |
| `E_OUTCOME_SELF` | 3 | `outcome`：报的节点在“我”是作者一方的实践里——不是缺范围，重登没用 |
| `E_OUTCOME_WIP` | 1 | `outcome`：这篇实践的根带 `wip`（作者标明未完成），做完之前收不到照做结果；CLI 的 hint 把这句话说清 |
| `E_OUTCOME_REASON_REQUIRED` / `E_OUTCOME_REFS_SELF` / `E_OUTCOME_WRITE_LIMIT` / `E_OUTCOME_NOT_USEFUL_LIMIT` | 1 | `outcome` 照 hub 原样透传：缺原因或缺引用／引用指向自己名下对外非主名的实践／当日额度用完（额度与重试时间的数字在 hub 的 message 里） |
| `E_UPDATE_FAILED` | 1 | `practi update` 自己的各步失败（npm registry 不通、应答不对、安装器起不来、`npm install` 失败） |
| SDK 的 code | 1 | SDK 抛的 `PracticeError`（`E_NOT_FOUND`、`E_PARSE`、`E_SCHEMA`、`E_MEDIA_REF`、`E_FLOW_FROM`、`E_HASH_FORMAT`、`E_MISSING` …）——在 `lint`／`push` 里进 `errors` 清单；其它命令里 `code` 原样、`hint` 取它的。`E_FLOW_FROM`（`from` 的哈希在文档里对不上节点）与 `E_SCHEMA` 的 @标签查无节点，`hint` 会指认产出该输入的步骤并给出 `"from": "@<步骤名>"` 的写法——上游步骤被编辑后存量哈希失效、或把输出名当标签写，都走这里 |
| `E_WEB_ONLY` | 1 | 只开网页会话的动作（`org transfer`／`dissolve`）：**不调 hub**，本地直接报——`message`/`hint` 带组织设置页地址，`details` 是 `[{ code, message, web_url }]` |
| `E_INTERNAL` | 1 | 其它没预料到的异常（堆栈打到 stderr） |
| `E_LOGIN_ME_FAILED`、`E_IDENTITY_HUB_MISMATCH` | 1、2 | 登录后读不到账号名；身份文件签发的 hub 与这次要连的不一致 |

别名类的码（`E_ALIAS_NOT_FOUND`、`E_ALIAS_MISMATCH`、`E_ALIAS_FORBIDDEN`、`E_ALIAS_COLLISION`、`E_ALIAS_PROTECTED`、`E_ALIAS_LIMIT`、`E_ALIAS_NAME_TAKEN`、`aliasAttemptLimit`、`rateLimited`、`E_ALIAS_FAILED`、`E_ALIAS_NAME_SAME`）与组织落点、组织与协作命令的失败码 hint 自 0.48 起不变——表在 `cli/src/cli/hub-hints.ts`（`ALIAS_FAILURES`、`ORG_HINTS`、`MEMBERSHIP_HINTS`），这里不重复。

`message`：hub 的错误沿用 `hub returned HTTP <status> (<code>) — <detail>` 的形状，`status` 另给。本地拒的（`E_HEAD_MOVED`、`E_FORBIDDEN`、`E_DRAFT_*`）说清事实，不带 `status`。

**`E_SCOPE` 的 `hint`**：完整的重登命令，多行字符串：

```
this credential has no practice:delete — sign in again with:
  practi login --scopes "practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write org:manage"
```

范围这样取：当前身份的范围并上缺的那一项，按 `KNOWN_SCOPES` 的顺序排；不知道当前范围（`PRACTI_TOKEN`）就只带默认的非危险范围，再并上缺的那一项——危险范围（`practice:delete`）不替人加。

## 四、逐命令输出契约

`?` 表示没有就不带这个键。工作稿的来历对象 `source` 是 `null`（`new` 出来的）｜`{ "kind": "instance", "owner", "name", "branch", "seq" }`（匿名实例的 `seq` 是那个序号，其余为 `null`）｜`{ "kind": "hash", "hash" }`（按裸哈希拉的）；`base` 是 `null`｜`{ "seq", "root_hash" }`（按裸哈希拉的 `seq` 为 `null`）。

### 写作闭环

| 命令 | 成功时的输出 |
|---|---|
| `new <稿名> [--from <文件\|->]` | `{ "action": "created", "draft", "path" }`。不联网。不给 `--from` 写骨架 `{ "name": "<稿名>", "description": "", "license": "CC-BY-4.0" }`（一个合法的动作节点；`license` 是默认的复用条款——公开实践不写等于没授予复用权，作者可改可删）；`--from` 把文件原样写进去（不替它补 `license`）、不校验合法性，唯一改写是指向本文档内节点的接线哈希改成 `"@<步骤名>"`，文件解析不了的原样写（建稿前想先校验文件：`practi lint <文件>`，只读、不建稿）。稿名不合法 → `E_USAGE`（64）；已存在同名工作稿 → `E_DRAFT_EXISTS`（1），`hint` 是 `edit it with practi edit <稿名>, or pick another name`；`--from` 的文件读不到 → `E_LOCAL`、不是 JSON → `E_JSON`（退出 1，不落盘） |
| `pull <ref> [稿名] [--rev <哈希\|vN>]` | `{ "action": "created" \| "updated" \| "unchanged", "draft", "path", "source", "base": { "seq", "root_hash" } }`。只取一版文档。落盘的是书写形式——文档内的接线写成 `"@<步骤名>"`（名字有歧义的仍是哈希），根哈希不变。`unchanged`＝同名工作稿没改过、根也没变——磁盘文档与这次的书写形式一致时不写；不一致（典型：旧版 CLI pull 下来的哈希接线）把文件改写成现在的书写形式并重记 `file_hash`，`action` 仍是 `unchanged`、`meta.base` 不动；`updated`＝没改过、头往前走了（更新文档与来历）；改过的稿 → `E_DRAFT_EXISTS`，`hint` 是 `this draft has changes of its own — pull under a new name: practi pull <ref> <稿名>-2`。**缺省稿名且没有与实例名同名的稿时**，先认本机 meta.source 指向同一实例的旧稿（改名前 pull 的，kind=instance、owner/name 同为现在的值、branch 相同或两边都缺省 main）：恰好一份沿用（stderr 一行 `draft "<旧稿名>" already tracks this practice (it was pulled under a former name) — updated it instead of creating "<实例名>"`，照常走三态）；找不到照旧新建；多于一份 → `E_DRAFT_EXISTS`（1），`details` 列出候选稿名、`hint` 是显式给稿名的写法。显式给了稿名时行为不变。实践还没有版本时给骨架（`action: "created"`、`base: null`，`source` 记这个实例与支）。`--rev` 与裸哈希同给 → `E_USAGE`；`--rev vN` 不在支上 → `E_LOCAL`；hub 404 的 `hint` 照实说：`not found, or private to someone else (the hub answers 404 for both) — if you are sure it exists, practi login first` |
| `edit <稿名> [--open] [--editor <命令>]` | `{ draft, path, source, base, changed, valid, root_hash, last_push }`。`changed`＝文件字节与 practi 最近一次写入时不同；`valid`＝`true`／`false`／`null`（含 `{ "hash": … }` 引用时离线算不出）；`root_hash` 算得出才给，否则 `null`。文件不合法不报错（stderr 提示 `lint`）。`--open` 没有可用的编辑器 → `E_USAGE` |
| `lint <稿名\|文件> [--choose <节点哈希>:<分支哈希>…]` | `{ target, draft?, path, root_hash, errors, warnings, needs, gets, choices_needed, pending_blobs }`。`errors`／`warnings` 每项 `{ code, message, hash?, name?, hint? }`；`needs`／`gets` 是两张派生清单（SDK `aggregateView` 的 external inputs／final outputs）；`choices_needed` 是未决的选择（SDK `choicesNeeded` 原样：`[{ nodeHash, name, branches: [{ branchHash, name? }] }]`，没有就是 `[]`）；`pending_blobs` 是这份稿记下的待传附件。有文档问题时 `root_hash: null`、两张表为空、`errors` 非空、退出 1。路径上有未决的 choice 时两张表为空、`choices_needed` 列出还差哪些（退出 0），stderr 一行 `N choice(s) still undecided`；`--choose`（POP 3.0.0，可重复，哈希 ≥4 位 hex 前缀）选定分支后两张表沿所选分支计算——选择不合法 → SDK 的 `E_NO_SUCH_BRANCH`／`E_NOT_FOUND`／`E_AMBIGUOUS`（1），文法不对 → `E_USAGE`（64）。按文件路径时是只读校验，不建稿。`W_*` 同时照 `printQualityHints` 打到 stderr |
| `blob add [<稿名>] <文件或URL> [--name <n>] [--at <节点名>]` | `{ name, hash, mime, size, "storage": "local", draft?, node?: { name, hash? } }`。字节只存进本地附件库（`<配置家>/blobs/`，内容寻址）。两个位置参数且第一个是工作稿名＝挂接模式（多 `draft`；`--at` 挂到节点上，多 `node`——文档含 `@标签` 时算不出最终哈希，省略 `node.hash`）。mime 不是 png/jpeg/webp/gif、或超 10MB → stderr 一行提醒，不拦 |
| `push <稿名> [--to <owner>/<name>[@branch]] [--base <哈希\|vN>] [--amend] [--force] [--no-origin] [-m <msg>]` | `{ "practice": "<owner>/<name>", "branch", "action": "create" \| "commit" \| "amend" \| "force" \| "none", "seq"?, "root_hash", "message", "uploaded_blobs"?: [<附件名>…], "dropped"?: <数>, "blocked_by"?: { "seq", "root_hash" } }`。`action: "none"`＝文档就是支头（零写请求，不带 `seq`）；`dropped` 只在 `--force` 时带（hub 丢弃的不可达版本数）；`blocked_by` 出现＝这一版排在被拒版本后面、不会被送审（2026-12-19，见“push 的细则”）。详见下文“push 的细则” |
| `ls` | `{ "drafts": [{ name, path, source, base, changed, last_push }] }`，按稿名排序。`last_push` 是 `null`｜`{ at, owner, name, branch, seq, root_hash }` |
| `ls me` | `[{ owner, name, ref, visibility, title, description, revisions, open_issues?, fork, forked_from, mirror, updated }]`——你名下**全部署名空间**的实践，别名名下的行 `owner`／`ref` 是别名名；极老 hub 缺三键时不写；`open_issues`＝该实践 open 状态的讨论数（2026-12-30，hub 行给了才写，`ls <owner>` 的公开清单不带） |
| `ls <owner>` | `[{ owner, name, title, description, updated, owner_kind: "profile" }]`（hub 给了 `is_fork` 时每行再加 `fork`、`forked_from`、`mirror`）。名字查无且已登录时试组织：行与“我的”同一形状（`owner`＝组织名、`owner_kind: "org"`）；两条都查无才报 `E_NOT_FOUND`（`message` 用 `no account or organization named …`），未登录时 `hint` 点明“如果它是组织，登录后才能列出”。等于自己的账号名时同 `ls me` |
| `ls --shared` | `{ results: [{ ref, owner, name, role, owner_kind }] }`——你协作的实例，按 `ref` 排序；与 `<owner>` 同给 → `E_USAGE` |

**push 的细则**

- **落点**：`--to` 说了算；不给时工作稿的来历是实例 → 追加到它；来历不是实例 → 新建 `<署名>/<稿名>`（署名＝`PRACTI_ALIAS` 或 `practi alias use` 的记录，都没有就是账号本身）。来历是裸哈希的稿必须给 `--to`（否则 `E_USAGE`）。
- **新建**：`POST /api/v1/instances { name, visibility: "PRIVATE", alias?|org? }` → 首版。`--to` 的 owner 归类：等于我的账号名 → 不带主体键；在我的别名清单里 → `alias`；否则当组织 → `org`，由 hub 判成员资格；hub 回组织查无／别名查无时 `hint` 是 `<owner> is neither your account, nor one of your aliases, nor an organization you belong to — practi alias create <owner> first, or check the name`（`--to` 不自动建别名）。撞名 409 `E_DUPLICATE` 的 `hint`：`add a version instead: practi pull <地址>, or push under another name with --to`。实例建成而首版失败 → 实例保留，`hint` 给重试命令。stderr 一行 `invisible to others — request publication with: practi visibility <owner>/<name> public`。
- **新实践的第一版落默认支**：`--to …@<支>` 而实例还不存在 → `E_USAGE`（64）。
- **来历地址查无**（没给 `--to`、实例不在场）：`E_INSTANCE_NOT_FOUND`（带 `status: 404`）。实例改名不走这条——改名后 hub 把旧地址解析到同一个实例（2026-12-31 实例旧名表），视图给现用名，push 照常成功、稿子改记现地址（见上文「成功后」）。走到这条的是三种：实例已删；旧地址已被同一署名空间里另一个实例认领、而那个实例也已不在；这个凭据读不到它（hub 对不存在与不可读同一个 404）。`hint`：`it may have been deleted, or it is not readable by this credential (the hub answers 404 for both) — if you are sure it exists, find its current address with practi ls me (or practi ls --shared for practices others shared with you), then push to it: practi push <稿名> --to <owner>/<new-name>; if it was deleted, push it as a new practice: practi push <稿名> --to <owner>/<稿名>`。
- **追加**：请求体恒带 `parent_hash`＝基准（`--base` 优先，否则来历里的 `base`；都没有 → `E_USAGE`：`onto an existing practice, declare what you based it on with --base, or pull it first`）。`--to` 到与来历不同的地址时，来历里的 `base` 是目标实践的一版才算数（实例改名之后 `push <稿> --to <新地址>` 一条命令接得回去），不是才要 `--base`。基准 ≠ 支头 → 本地 `E_HEAD_MOVED`。目标支不在实例里 → 先建支（`from_hash` 仅当基准是这个实例已登记的版本），再追加。
- **自动 origin**（POP 3.0.0）：对基准文档做树 diff，改了的内联节点写 `origin`（`--no-origin` 不写）；新建落点也写（基准取稿子的来历 `base`）。**引用进来的子树不会被写 origin、哈希也不重算**——`{hash}` 子引用钉死的节点作者改不了，发出去的文档仍钉原哈希（2026-12-30 修：此前本地重算会造出 hub 上不存在的根）。写入时 stderr 一行 `origin written to N node(s)`；基准文档取不到时 `origin skipped: base document unavailable`。实际上传的那份（带 `origin`）写回工作稿。
- **附件**：文档引用到的待传附件按**上传会话三步**走——`POST /api/v1/blobs/uploads`（body `{ hash, size, mime }`，应答给短时直传链接 `upload.url`／`upload.method`／`upload.headers`）→ 对链接 `PUT` 直传字节（**不带凭据**——链接在 OSS 域上，带上 hub 的 Bearer 等于泄露；请求头照 hub 签发的 `upload.headers` 原样带上，预签名绑定了 Content-Type）→ `POST /api/v1/blobs/uploads/<upload_id>/complete`（无 body；hub 重算哈希验真后才登记，应答 `{ stored, hash, bytes, format, url }`）。每传一件 stderr 一行 `uploading <名> (<字节> bytes)`；传完才写文档。直传那步被拒（403 签名不符等）或网络失败 → `E_BLOB_UPLOAD`。
- **`--amend`**：换掉支头那一版（更早的版本与别的支不动），要主人或组织管理员；`--force`：把这条支的历史换成这一份文档，别的支还够得着的版本留下。两者互斥、都不与 `--base` 同给、都要实例已存在（否则 `E_USAGE`）。空支上的 `--force` 按普通首版走。
- **成功后**：工作稿写回、来历改成落点（匿名带 `seq`）、`base` 写成新头、`last_push` 更新、已上传的附件从待传清单移除。**根以 hub 写应答为准**：追加/新建看应答的 `root_hash`、`--amend`/`--force` 看应答的 `head`，应答没带才回落本地算的根（2026-12-30 起；本地算的根只用于发送前的基准比对）。来历里的地址与视图的现用名不同（账号改名之后 hub 把旧地址解析到同一个实例）→ stderr 一行 `this practice moved on the hub (<旧> → <新>) — the draft now records the new address`；`--to` 推到与来历不同的地址 → stderr 一行 `this draft now follows <新地址> (it was pulled from <旧地址>) — the next practi push <稿名> lands there`。写入成功时实例还在镜像 → stderr 一行 `this practice stopped mirroring its upstream — it now has a version of its own`。W_* 质量提示照 `lint` 打到 stderr（按最终上传的那份文档算）。
- **版本说明缺省**：新建＝文档名；追加＝`update`；amend＝沿用被替换那版的说明；force＝文档名。
- **blocked_by（版本审核闸门，2026-12-19）**：只在追加／新建首版的写应答里读 hub 的 `blocked_by`（`{ "seq", "root_hash" }`＝挡在前面、没过审的那一版；对象缺 `seq` 数字或 `root_hash` 字符串不认）。认出时 stdout 带这个键，stderr 一行 `this revision sits behind rejected revision v<seq> and will not be reviewed — remove that version with practi history drop <ref> <seq>; if the same step is rejected again, change it and push --amend`（`<ref>`＝`<owner>/<name>@<branch>`）。应答没有 `blocked_by` 就不带键、无提示；`--amend`／`--force`／`action: "none"` 路径不带。

### 读

| 命令 | 成功时的输出 |
|---|---|
| `show <ref> [--rev <哈希\|vN>] [--doc] [--choose <节点哈希>:<分支哈希>…]` | 现状（读者视图；`--doc` 输出文档 JSON）。`ref` 收地址、匿名三段、完整哈希、裸名（＝我的实例）。**`--choose`**（POP 3.0.0，可重复；哈希 ≥4 位 hex 前缀）：两张派生表只沿所选分支聚合；路径上有选择未定时 `externalInputs`／`finalOutputs` 键缺省、`choicesNeeded` 数组照 SDK 输出，stderr 一行 `N choice(s) still undecided`；选择不合法 → SDK 的 `E_NO_SUCH_BRANCH`（1）；文法不对 → `E_USAGE`（64）。`--rev` 与裸哈希同给 → `E_USAGE`。顶层带 hub 应答的 `outcomes`（`{ useful, not_useful, mine }`，`mine` 是你自己的照做结果或 `null`），排在 `source` 之后；旧 hub 没有这个键、或两个数不齐时整个不写（不补零）；`--doc` 不带；文档根带 `wip` 时 stderr 一行「未完成：作者标明这篇还没做完，不进检索」 |
| `log <ref> [--limit N]` | `{ practice, branch, revisions: [{ seq, root_hash, parent_hash, message, created_at, status }] }`，新的在先。`--limit N` 只输出最新的 N 条，真被截断时多带 `truncated: true` 与 `total`。`ref` 必给 |
| `search [query…] [--limit N]` | `{ query, mode, results, public_total }`；行＝`ls me` 的行加 `mine: true`（公开行＝`ls <owner>` 的行加 `mine: false`）。不带词＝最新的公开实践（这部分不用登录）。多词空结果时多带 `term_hits: [{ term, total }]`——多词是 AND（每个词各查一次取交集），`total` 是 hub 给的该词命中总数；stderr 多一行 `hits per word` |
| `search --node <query…> [--limit N]` | `{ query, mode: "nodes", results: [], public_total: 0, node_results, total }`——`node_results` 按服务端顺序原样透传，每行 `{ node_hash, type, name, description, review_result, ref_count, author_ref_count, origin_count, outcomes, root_hash, source, created }`（`outcomes` 是照做结果两个数 `useful`／`not_useful`，排在 `origin_count` 之后；旧 hub 的行没有这个键就不写，不补零）；`total` 是命中数（多词＝AND）。匿名请求。不带词 → `E_USAGE`。多词空结果时多带 `term_hits: [{ term, total }]`（节点面的 `total` 是 hub 封顶后的行数，上限 50），stderr 多一行 `hits per word` |
| `source <hash>` | 现状（哪个实践最先登记这份内容；要全哈希） |
| `lineage <hash> [back\|forward\|latest] [n]` | `{ hash, query: { dir, depth }, nodes: [行], truncated }`——自 1.3.8 新增。back n＝沿声明边回溯第 n 级祖先（链比 n 浅时停在最深层，行带 `depth` 第几级、`original` 原始祖先、`reachable`）；forward n＝恰好第 n 层后代（不含浅层，行带 `depth`/`tip`）；latest＝全部末端后代（无公开可达后代的节点，按时间降序）。n 为正整数、无步数上限；`truncated: true`＝节点预算截断、结果不全；像哈希但不足 64 位 → `E_USAGE` |
| `outdated [<ref> \| <稿名> \| <hash>] [--choose …]` | `{ practice, action: "outdated", checked, successors: [{ leaf_hash, leaf_name, direction: "children", latest_hash, latest_name, source: { ref, owner, owner_kind?, name }, interface_compatible, choices_needed? }], siblingHints: [同形，direction 恒 "siblings"], has_more }`——自 1.3.8：`updates` 拆成两个数组。successors＝真后继（候选声明改写自叶子本身，声明边就是「更新」，豁免时间闸）；siblingHints＝同源兄弟里不早于叶子首存的（指向它完成演进）；更早的同主体兄弟静默（自己更早的平行改写），跨作者的早分支照报（裁决 19 场景）。稿名先预检算出根哈希再查；像哈希但不足 64 位 → `E_USAGE`。无候选两个数组都空、退出 0；stderr 一行人读摘要 |

### 分支与历史

| 命令 | 成功时的输出 |
|---|---|
| `branch <ref>` | `{ practice, branches: [{ name, head_hash, is_default, seq, revisions }] }`，默认支排第一；`seq` 是支头那条的版本号，`revisions` 是这条支上的版本数 |
| `branch <ref> <支名> [--from <哈希\|vN>]` | `{ practice, branch, head_hash, created: true }`。起点：`--from` 优先；不给时 ref 带 `@支` 就从那一条的支头分出（`branch liz/tea@dev exp`；指的就是默认支时与不写同义）；都没有落默认支头。`--from vN` 在实例各支的历史里找（找不到 `E_NOT_FOUND`）；ref 里的支查无 → `E_BRANCH_NOT_FOUND`、是空支 → `E_NOT_FOUND`（1，不发建支请求）。409 `E_DUPLICATE` 的 `hint`：`list them with practi branch <owner>/<name>` |
| `branch -d <ref> <支名>` | `{ practice, branch, deleted: true }`；422 `E_DEFAULT_BRANCH` 的 `hint`：`the default branch stays — move the practice to another head with practi history reset` |
| `history reword <ref> <seq> -m <msg>` | `{ practice, branch, action, dry_run: false, dropped, commits: [{ seq, root_hash, message }] }`——改写后目标支的链，新的在先；`dropped` 取 hub 应答的数 |
| `history squash <ref> <seq> [-m <msg>]` | 同上。第 seq 条并进它的后继：根取后继的、父取前者的、说明取前者的（`-m` 换掉说明） |
| `history drop <ref> <seq>` | 同上。丢掉一条，后继接到它的父上 |
| `history reset <ref> <seq>` | 同上。支头强制移到第 seq 条，之后的版本不可达 |
| 以上四种带 `--dry-run` | 同上，`dry_run: true`，`dropped` 是本地算的；不发请求 |

`history` 的规则：**一个版本只有再没有任一支够得着它时才丢**（四种操作与 `push --amend`／`--force` 共用这一套组装，走 `?force=1` 整实例重建）。用法错（64，零请求）：squash 的那条是头（`v<seq> is the head of <支> — nothing comes after it to squash into (use drop)`）、drop 后这条支一条不剩（`a branch needs at least one version`）、reset 的那条已经是头、`drop`／`reset` 带了 `-m`、`<ref>` 给的是哈希（history 改的是实例的历史）。`v<seq>` 不在目标支的链上 → `E_NOT_FOUND`（1），`hint` 是 `practi log <owner>/<name>@<支>`。要主人或组织管理员（`manageable`）——协作者本地 `E_FORBIDDEN`（3）。真实写入后，留存的版本里有编号变了的 → stderr 一行 `version numbers were re-assigned — re-read them with practi log <owner>/<name>`（hub 按链序重排实例内的 seq）。

### 实例管理

| 命令 | 成功时的输出 |
|---|---|
| `set <ref> [--name <n>] [--description <text>] [--refines <hash>] [--mirror on\|off] [--issues on\|off] [--alias <n\|"">]` | 最后一次 `PATCH` 的 hub 应答原样（`{ ok: true, changes }`）。`--alias` 的改署名、查无就建、撞名 409、关镜像分两步的 `hint`——自 0.48 不变。**改名／改署名成功后本机的工作稿跟着搬**：来历（`source`）或上次推送（`last_push`）记着旧地址的稿改记新地址，每改一份 stderr 一行 `draft "<稿名>" now records <owner>/<name> — practi push <稿名> lands there`（新地址取 hub 应答的 `changes.name.to`／`changes.alias.to`）。改名与改署名的旧地址待遇不同（2026-12-31 实例旧名表起）：改名后的旧地址 hub 仍解析到同一个实例，不搬也能推，搬是为了让稿子直接记现地址；改署名后的旧地址不再解析，不搬的话下一次 push 会 404。在别处（网页、另一台机器）改的名，本机稿子靠 push 的「成功后」那一条自愈 |
| `fork <ref> [--name <n>] [--private] [--mirror] [--alias <n>] [--org <org>]` | hub 应答原样；镜像相关的后果提示进同一对象上的 `warnings`。`--alias`／`--org` 的落点规则自 0.48 不变（不再有 `--clone`）。`fork` 只收完整地址（裸名只能是自己名下的，fork 自己的实践没有意义） |
| `visibility <ref> public\|private\|anonymous` · `appeal submit\|list <ref> …` · `collaborator … <ref> …` | 现状；`<ref>` 都收裸名（＝我自己的实例，owner 由登录账号补全） |
| `delete <ref> --yes [--dry-run]` | hub 应答原样。没带 `--yes` → `E_USAGE`（64），`usage` 是 `practi delete <owner>/<name> --yes`；`--dry-run` 时 `{ dry_run: true, would_delete: "<owner>/<name>" }`（不连 hub、退出 0；裸名时 owner 取本机当前身份的账号名，未登录写 `<your-account>`）。本地工作稿不动 |
| `transfer <ref> --to <org> --yes` | hub 应答原样。地址必填（不带地址 → `E_USAGE`）；其余预检自 0.48 不变 |

### 讨论与通知

| 命令 | 成功时的输出 |
|---|---|
| `issue list <ref> [--state open\|closed]` | `GET …/issues` 的 hub 应答原样 |
| `issue list me [--state open\|closed\|all]`（等价别名 `--mine`，2026-12-30） | `GET /api/v1/issues?state=…` 的 hub 应答原样——我名下**全部实践**上的讨论（owner 全量视角；`--state` 缺省不发参数，hub 按 open 答）。`--state` 取值非法 → `E_USAGE`（64，零请求）；旧 hub 没有这条路由（404）→ `E_HUB_ERROR`（1），`hint` 说明这个 hub 版本还没有 `GET /api/v1/issues`、需要升级 hub。stderr 提示：state 为 open 或 all 且有行时一行 `N open discussion(s) on your practices — read with practi issue show <ref> <number>, reply with issue comment, close with issue close, delete with issue delete <ref> <number> --yes`（N＝items 里的 OPEN 条数）；没有行时 `no open discussions on your practices`；items 少于 total 时再一行 `showing the first <items 数> of <total> — the rest stay on the hub` |
| `issue new <ref> --title "<t>" [--body "<b>"]` | `POST …/issues` 的 hub 应答原样（201）。`--title` 必给（不给 → `E_USAGE`） |
| `issue show <ref> <编号>` | `GET …/issues/<编号>` 的 hub 应答原样 |
| `issue comment <ref> <编号> -m "<正文>"` | `POST …/issues/<编号>/comments` 的 hub 应答原样（201）。`-m` 必给 |
| `issue comment <ref> <编号> --delete <回复 id>` | `DELETE …/issues/<编号>/comments/<回复 id>` 的 hub 应答原样（`{ deleted: true }`）。回复 id 在 `issue show` 的 `comments[].id`；与 `-m` 互斥、都不给 → `E_USAGE` |
| `issue close <ref> <编号>` / `issue reopen <ref> <编号>` | `PATCH …/issues/<编号>` 的 hub 应答原样（`{ status }`）。实例主人（或组织管理员）与讨论作者才能改，其余 hub 回 403 `E_FORBIDDEN`（退出 3） |
| `issue delete <ref> <编号> --yes` | `DELETE …/issues/<编号>` 的 hub 应答原样（`{ deleted: true, number }`）。永久删除：回帖一并删除；只有实例主人（组织行是 owner/admin）能删，讨论作者只能关闭不能删。`--yes` 缺失 → `E_USAGE`（64，零请求）；非主人 hub 回 403 `E_FORBIDDEN`（退出 3）；编号不存在或已删 hub 回 404 `E_NOT_FOUND`（退出 1） |
| `notifications [-n N] [--since <日期>] [--until <日期>]` | 现状 |
| `notifications read [--id <id>…]` | `POST /api/v1/notifications/read` 的 hub 应答原样。不给 `--id`＝全部标已读 |

### 照做结果

| 命令 | 成功时的输出 |
|---|---|
| `outcome set <hash> --state useful\|not_useful [--note "<text>"] [--ref <hash>:<role>[:"<text>"]]…` | `PUT /api/v1/pop/<hash>/outcomes/mine` 的 hub 应答原样（`{ hash, action: "created" \| "updated", outcome, counts }`）。`<hash>` 是完整节点哈希（`sha256:` 前缀可省，发出去的一律补上小写 `sha256:` 前缀（hub 端点只认全形））；没给的 `note`、`refs` 不进请求体。`referencing` 已废除（2026-12-25 定案）：传了按非法取值拦下。本地预检见第五节 |
| `outcome unset <hash>` | `DELETE /api/v1/pop/<hash>/outcomes/mine` 的 hub 应答原样（`{ hash, action: "deleted" \| "none" }`）——没有可删的行也是 200、退出 0（撤回是幂等的） |
| `outcome list <hash> [--page <n>]` · `outcome list --mine [--page <n>]` | 各自 `GET` 的 hub 应答原样（`list <hash>` 匿名可发、走 `readFetch`；`list --mine` 要登录）。`--page` 缺省不发这个参数；`<hash>` 与 `--mine` 同给、或 `--page` 不是正整数 → `E_USAGE`（64，零请求） |
| `wip [on\|off] [<draft>]` | `{ draft, path, wip }`（on/off 另带 `action`）；on/off 的后果说明走 stderr。on/off 前用 SDK 解析一次工作稿：根不是 practice（单步 action、带 `{hash}` 引用、文档不合法）→ `E_LOCAL`（1，零请求）。`on` 把根的 `wip` 设为 true、`off` 删掉（参与哈希——推一个不带它的版本才算做完）；已是想要的值照常成功、不重写文件。写文件后同步 meta 的 `file_hash`（不算「改过」） |

### 账号、别名、实践集、组织、协作者、通用接口

`account`（`rename`／`set`／`avatar`／`list`／`use`）、`login`／`logout`／`me`、`alias`、`collection`、`org`、`collaborator`、`api` 的输出自 0.48 不变，两处增减：

| 命令 | 变化 |
|---|---|
| `me` | `data_dir` 是配置家，另给 `drafts_dir`（工作稿目录；暂存的附件字节在 `<data_dir>/blobs/`） |
| `org avatar <org> <文件> [--remove]` | `{ avatar_url }`（`--remove` 时 `avatar_url: null`）——与 `alias avatar`、`account avatar` 同形；hub 的完成应答回 `avatarUrl`（`--remove` 的 DELETE 回 `{ ok: true }`），CLI 归一。照 `alias avatar`：扩展名不对／读不到／空文件／超 5MB 本地就拦（`E_USAGE`，不发请求）；上传与附件同一条上传会话三步——发起 `POST /api/v1/orgs/<org>/avatar/uploads`（body `{ hash, size, mime }`）→ 直传链接发字节（不带凭据；被存储拒 `E_UPLOAD_FAILED`，hint 提示重跑）→ 完成 `…/uploads/<id>/complete`；`--remove` 走 `DELETE /api/v1/orgs/<org>/avatar`。两个形态互斥、都不给 → `E_USAGE` |

`remote` 不再是软存根：并入 `E_RETIRED`（指路话是 `the hub is practihub.com — PRACTI_HUB_URL points the CLI elsewhere for local testing`）。

## 五、预检与兜底

- `delete`、`collection delete`、`transfer` 在连 hub 之前先看凭据：没有身份 → `E_NOT_LOGGED_IN`（2）；凭据的范围里没有 `practice:delete` → `E_SCOPE`（3）并带上面那个 `hint`。**范围预检只对范围已知的凭据做**；`PRACTI_TOKEN` 不带范围，本地不预检，请求照发、由 hub 判。`PRACTI_TOKEN=prak_…` 与盘上的 ak 身份在身份解析时即报退役错误（退出 2），不发请求。
- **追加的快进预检**：`push` 取到实例视图后先比基准与支头，不等就本地拒（`E_HEAD_MOVED`，零写请求）；请求体仍带 `parent_hash`，漏网的（准备期间头动了）由 hub 回 409。`--amend`／`--force`／`history` 发送前复查一次支头。
- **权限预检**：`push`（追加）看实例视图的 `writable`，改历史的五种看 `manageable`，`branch` 建支／删支看 `writable`；不够就本地 `E_FORBIDDEN`（3，零请求）。来由：hub 对可读但不可写／不可管理的写请求一律回 404（与不存在同口径），不先判的话 agent 看到的是“实例不存在”。旧 hub 的视图不带这两个键时不预检，请求照发。
- 参数本身非法（格式、类型、互斥、缺必填）→ `UsageError`（64）；参数合法但对象不存在或状态不允许 → `E_LOCAL`／SDK 已有的码（1）。
- **身份**：凭据按账号存 `accounts/<账号名>.json`，`accounts/current.json` 是当前身份；一次命令用哪个身份按 `PRACTI_TOKEN` > `--as <账号>` > 当前身份 > 唯一身份。`--as` 写在命令前后都认。盘上有好几个身份却没有当前身份 → `E_NOT_LOGGED_IN`（2），`message` 列出已有的账号，`hint` 是 `practi --as <account> <command>`。
- **读命令没登录时走匿名**（1.0.1 起）：`show`、`log`、`pull`、`source`、`outdated`、`lineage`、`branch <ref>`（清单）、`collection ls <owner>`／`show <owner>/<名>` 在这台配置家从没登录过时（没有身份文件、没用 `--as`）以匿名请求发——读得到公开面；匿名读不到的 hub 回 404，`code` 照 hub，`hint` 叫人先 `practi login`。裸 `<名>`（＝我自己的实例）要登录，它得先知道我是谁。盘上有身份却解析不出可用的（要 `--as`、凭据已死）不降级，照报 `E_NOT_LOGGED_IN`（2）。写命令（`push`、`branch` 建支／删支、`history`、`collection` 的写动作）不降级：没有身份在请求前就拦（零请求、退出 2）。
- **网络**：一律走 `cli/src/net.ts`（读环境变量与 Windows 系统代理）；回环地址一律直连、不经代理——本机常驻的代理转发 plain-HTTP 时会丢掉 DELETE 的请求体。
- **hub 地址**：practi 只连 practihub.com；`PRACTI_HUB_URL` 只给本地测试用（必须 https origin，本机回环可 http）。
- **字节与文本离机只有三个口**：`push`（文档＋它引用到的附件字节）、`practi api --input` 与 `outcome set`（`--note` 与 `--ref` 的描述是公开文字）。
- **outcome 的本地预检**（零请求，`E_USAGE` 64 带 `usage`）：哈希不是 64 位；`--state` 缺或不在两值（`referencing` 已废除，传了同样拦）；`not_useful` 缺 `--note` 或缺 `--ref`；`--note` 空白或超 200 码点；`--ref` 超 8 条、文法错、role 不在四值、描述超 200 码点（冒号后面没写＝没有描述，请求体里不带 `note`）；`list` 的 `<hash>` 与 `--mine` 同给；`--page` 不是正整数；别的子命令的选项落在本子命令上（`outcome set … --mine` 之类——分发器对整组取并集解析，`runOutcome` 再按子命令拦）。未登录（`set`、`unset`、`list --mine`）在请求前拦（退出 2）。旧 hub（404 且应答解析不出 `code`、或 405）→ `E_HUB_UNSUPPORTED`（1，message 不写版本号）；404 带 `code`（节点查无）照 hub 的码。
- **push 推过渡态文档**（根带 `wip`，POP 3.1.0）：成功后 stderr 补一句「这篇标为未完成，不进检索；做完了跑 practi wip off 再推送」；hub 不认识这个字段回 `E_SCHEMA` 且消息指向 `unknown field "wip"`、推的文档根上真带 `wip` 时，hint 认出「还不支持未完成标记」并给出 `practi wip off` 的出路（`wipRejectedHint`，`cli/src/cli/hub-hints.ts`）。

## 六、测试断言的改法

- 成功路径：`const out = json(r.stdout)`，再断言字段。从输出里取哈希的测试读字段，不正则抠文本。
- 失败路径：断言 `r.code` 与 `json(r.stdout).error.code`（有 `hint`／`usage` 的一起断言）。
- stderr 只在契约说有提示时才断言（质量提示、`next:` 指引、`login --no-open` 的 `authorize_url`、`origin written to`、`moved on the hub`）。
- **不删用例**：每条用例原来测什么场景，改完还测那个场景，只换取值方式。
