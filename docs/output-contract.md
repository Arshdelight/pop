# practi 输出契约——每个命令输出什么、失败长什么样、退出码是多少

本文件是 practi 输出的**唯一依据**（stdout 形状、退出码、错误码）。改任何命令的输出、错误码或退出码时，同一次改动里更新它（见仓库根 `AGENTS.md`“输出形状以 docs/output-contract.md 为唯一依据”）。实现与它对不上时按 bug 处理：要么改实现回到本文件，要么定案后改本文件——不要两边各改一点。

## 一、总则

1. **stdout 只有一个 JSON 值**：一条命令成功时，stdout 恰好是一个 JSON 值（`printJson`：两空格缩进、末尾换行），没有任何别的字符。数组也是“一个值”（`ls`、`note list`、`collection ls`）。
2. **hub 应答原样**：连 hub 的命令，凡是 hub 的应答体就是这个命令的结果，就把应答的 JSON 值原样输出——不包壳、不改字段名、不挑字段。“原样”指值原样，不是字节原样（字节原样是 `practi api` 的事）。命令另有本地事实要给（`clone` 的目录、`delete --local` 删掉的文件夹、后果提示）时，**在同一个对象上加键**，不动 hub 的键。
3. **已有的 `--json` 形状就是唯一输出**：`log`、`show`、`lint`、`search`、`similar`、`note`、`ls`、`collection ls|show`、`source`、`notifications`、`appeal`、`visibility` 的 `--json` 输出成为默认且唯一的输出；`--json` 开关留着，传不传都一样（兼容，不报错）。
4. **文本模式里的信息一个都不能丢**：改一个命令之前，把它原文本模式 stdout 上的每一行对应到结果对象的键上；对不上的单独提出来定案。
5. **哈希一律全形**：结果对象里的哈希都是 `sha256:` 加 64 位十六进制，不用 12 位短哈希。
6. **后果提示进对象**：后果提示（链与 hub 分叉要 `--force`、工作文件还是改写前的内容、收藏时建的 fork 还在、镜像停了之类）进结果对象的 `warnings` 数组（字符串）；没有就不带这个键。给人看的提示与警告（质量提示、版本检测、“已打开浏览器”、`next:` 指引）走 stderr。
7. **失败不在命令里打印**：命令遇到失败一律 `throw`，由最外层 `reportFatal` 统一在 stdout 印错误对象、设退出码。命令里不再有“`console.error(...)` 然后 `return 1`”。
8. **错误对象自带提示**：`{ error: { code, status?, message, hint?, usage?, details? } }`。`hint` 是“下一步执行什么”（比如完整的重登命令），给 agent 读，所以放在对象里而不是 stderr。失败时 stderr 不打印错误的文本。
9. **四个例外**（stdout 不是 JSON，保持现状）：`--help`／`help`、`spec`、`web` 启动后的那几行、`export` 不带 `-o`（它输出的文档本身就是一个 JSON 值，所以其实也合规）。
10. **一种原因一个码**（2026-12-12 用户定：“只要建不出来，给到agent的报错码一定要把理由写具体，不然agent不知道是具体为什么”）：同一类操作的不同失败原因不能共用一个笼统的码；hub 的原话太短时（“That name is already taken”“Alias limit reached”），CLI 在 `message` 里写清是哪条规则挡的、这次命令有没有留下东西，`hint` 给能照着做的下一步。先按这个口径落实的是别名（理由与提示的表是 `cli/src/cli/hub-hints.ts` 的 `ALIAS_FAILURES`，`--alias` 查无就建与 `practi alias create|rename` 共用）。
11. **名字规则一份**（2026-12-14 起；唯一真相是 SDK 子路径 `@arshdelight/pop-sdk/names`，hub 同源）：账号名与别名名 1–20 个字符、实践名与实践集名 1–40 个字符，都按码点计；可用任何语言的文字与数字，连字符 `-` 与下划线 `_` 只能放在中间，首尾须是文字或数字，组合符号每个名字最多 8 个；发送前归一（去首尾空白→NFKC→小写）——`Alice`、全角与 NFD 变体是同一个名字。CLI 本地预检的位置：`new <名>`、各命令的 `--alias <名>`、`alias create|rename`；不合法 → `E_USAGE`、退出 64、不发请求，`message` 写明是哪一条规则。实践集名、`set --name`、`fork --name`、`account rename` 的新名不做本地预检；保护名、占名、内容审核一律由 hub 判。

## 二、退出码

| 退出码 | 什么时候 |
|---|---|
| 0 | 成功（含 `--help`、`version`、lint 有提示——lint 不是门禁，退出码恒 0；`gc` 不带 `--apply` 的预演） |
| 1 | hub 拒绝（401、403 以外）或出错、hub 应答读不懂、网络不通、本地校验拒绝、找不到对象、未预期的异常 |
| 2 | 未登录、凭据已失效（`PRACTI_TOKEN` 被 hub 拒、OAuth 续签被拒、身份文件的 hub 与 `PRACTI_HUB_URL` 不一致），或用的是已退役的 AK（`prak_…` 令牌、盘上的 AK 身份——不发请求） |
| 3 | 权限不够（hub 回 403；或本地预检发现凭据缺危险范围） |
| 64 | 用法错（未知命令、参数不对、缺必填）；**缺 `--yes` 也算**（`delete`、`collection delete`） |

## 三、错误码

| `error.code` | 退出码 | 什么时候 |
|---|---|---|
| `E_USAGE` | 64 | 用法错；带 `usage`（这条命令的正确写法，`practi ` 开头） |
| `E_RETIRED` | 64 | 退役命令（实例：sub-account 六子命令退役——`hint` 指去 `practi alias` 与 `practi login`） |
| `E_NOT_LOGGED_IN` | 2 | 没有身份；`PRACTI_TOKEN` 被 hub 回 401；OAuth 续签被拒；用了已退役的 AK（`prak_…` 令牌或盘上的 AK 身份——不发请求，`hint` 指向 `practi login`） |
| `E_SCOPE` | 3 | hub 回 403 且 code 是 `E_SCOPE`；或本地预检发现凭据缺 `practice:delete` |
| hub 的 code | 401→2，403→3，其余 1 | hub 回非 2xx 且应答带 `code`（`E_HEAD_MOVED`、`E_DUPLICATE`、`E_INSTANCE_NOT_FOUND`、`E_ANONYMOUS_ADDRESS_TAKEN` …）；`status` 是 HTTP 状态 |
| `E_ALIAS_NOT_FOUND` | 1 | hub 回 400：署名参数里的名字在你的账号下还不是别名。**命令上显式 `--alias <名>` 时不报它——CLI 自动建别名再发一遍**（见下文“`--alias` 查无就建”）；署名来自 `PRACTI_ALIAS` 或 `practi alias use` 的记录时才报：`message` 点名署名来自哪一档，`hint` 给出路。资源路径查无（`alias rename/delete` 的 404）也是它 |
| `E_ALIAS_MISMATCH` | 1 | `collection add --fork\|--mirror` 的显式 `--alias` 与实践集所在的署名空间不一致。**本地拦截、不发任何写请求**（无 `status`）：`message` 是 `--alias <名>: does not match the signature of the collection — a fork collected into <实践集地址> lands under <署名空间>; nothing was collected`（署名空间＝别名名；主名空间时是 `the main account name (<账号名>)`），`hint` 是 `drop --alias to land under <署名空间>; to put a fork under <要的名字>, fork it first (\`practi fork <practice> --alias <名>\`) and collect that fork by reference` |
| `E_ALIAS_FORBIDDEN` | 3 | hub 回 403：这个名字是别的账号的别名（`--alias` 路径上 `message` 写明这一点，`hint` 让换名字） |
| `E_ALIAS_COLLISION` | 1 | hub 回 409：删别名回主名撞名（主命名空间已有同名实践/实践集），整单拒绝 |
| `E_ALIAS_PROTECTED` | 1 | hub 回 400：hub 保留的名字（`message` 写明，`hint` 让换名字） |
| `E_ALIAS_LIMIT` | 3 | hub 回 403：别名数到上限（默认 10；`message` 写明，`hint` 给两条出路） |
| `E_ALIAS_NAME_TAKEN` | 1 | hub 回 409：名字已被占——别人的账号名或别名（`message` 写明，`hint` 让换名字或用已有的别名） |
| `aliasAttemptLimit` | 1 | hub 回 429：当日别名操作次数用完（建、改名、删都计，默认每天 10 次，北京时间零点重置；`hint` 说何时重置、此前怎么署名） |
| `rateLimited` | 1 | hub 回 429：一分钟内请求太多。**只在别名请求上带 `hint`**（等一分钟再跑），别的接口照旧不带 |
| `E_ALIAS_FAILED` | 1 | hub 回 500：hub 自己处理别名请求时出错（`message` 写明这次没留下东西，`hint` 让重跑） |
| `E_ALIAS_NAME_SAME` | 1 | hub 回 400：rename 的新旧名相同 |
| `E_HUB_ERROR` | 1 | hub 回非 2xx 但应答没有 `code`；或 2xx 但应答体不是 JSON；或 hub 回的文档验根不符（`show` 远程模式） |
| `E_HUB_UNREACHABLE` | 1 | 网络、超时、token 端点不可达；建别名途中连不上 hub 也是它 |
| `E_HUB_UNSUPPORTED` | 1 | 旧 hub 没有这个接口（发现面、实践集、别名——`--alias` 查无就建时 hub 没有别名接口，要 practihub v0.2.59 起）；节点检索（`search --remote --node`，要 practihub v0.2.61 起）；批量更新检测（`outdated` 的 lineage check 接口，要 practihub v0.7.0 起——常量 `MIN_HUB_POP3_VERSION`，`cli/src/cli/hub-hints.ts`） |
| `E_UPDATE_FAILED` | 1 | `practi update` 自己的各步失败（npm registry 不通、应答不对、安装器起不来、`npm install` 失败）——它连的是 npm 不是 hub，别借用 hub 的码。查不到最新版时没有 `hint`；安装器起不来、`npm install` 失败这两步的 `hint` 是手动安装的命令 |
| SDK 的 code | 1 | SDK 抛的 `PracticeError`（`E_NOT_FOUND`、`E_PARSE`、`E_SCHEMA`、`E_JSON`、`E_MISSING` …），`code` 原样，`hint` 取它的 `hint` |
| `E_CLONE_INCOMPLETE` | 1 | `clone` 有修订拉不下来；`details` 逐条列拉不下来的哈希与原因 |
| `E_LOCAL` | 1 | 本地状态不满足、又没有更具体的码（比如“已经在那个位置”） |
| `E_WEB_ONLY` | 1 | 只开网页会话的动作（`org transfer`／`dissolve`）：**不调 hub**，本地直接报——`message`/`hint` 带组织设置页地址（`<hub>/o/<org>?tab=settings`），`details` 是 `[{ code, message, web_url }]` |
| `E_INTERNAL` | 1 | 其它没预料到的异常（堆栈打到 stderr） |
| `E_LOGIN_ME_FAILED`、`E_IDENTITY_HUB_MISMATCH` | 1、2 | 登录后读不到账号名；身份文件签发的 hub 与这次要连的不一致 |

`message`：hub 的错误沿用 `hub returned HTTP <status> (<code>) — <detail>` 的形状，`status` 另给。别名类的拒绝例外：换成“具体理由 ＋ hub 短记”的形状（见下文“`--alias` 查无就建”；`alias create|rename` 的失败是 `<理由> (<原形状>)`）。

**`E_SCOPE` 的 `hint`**：完整的重登命令，多行字符串：

```
this credential has no practice:delete — sign in again with:
  practi login --scopes "practice:read practice:write practice:delete notification:read ticket:read ticket:write profile:write org:manage"
```

范围这样取：当前身份的范围（身份文件或旧单文件里的 `scope`，按空白拆）并上缺的那一项（hub 的话里 `Requires scope: X` 或 `Requires scope: X or Y`；本地预检就是 `practice:delete`），按 `KNOWN_SCOPES` 的顺序排。不知道当前范围（`PRACTI_TOKEN`、拿不到身份）就只带默认的非危险范围（`KNOWN_SCOPES` 去掉 `practice:delete`，2026-12-16 起 `org:manage` 在默认里），再并上缺的那一项——危险范围（`practice:delete`）不替人加：知道当前范围时原样保留，不知道时不出现。

### 组织落点 `--org` 的失败码（2026-12-16 组织席位）

带 `--org <组织名>` 的四个创建入口（`push` 首推、`new --file`、`fork`、`collection new`）被 hub 拒绝时，一种原因一个码、hint 写具体（表与取用在 `cli/src/cli/hub-hints.ts` 的 `ORG_HINTS`／`orgLandingHint`）：

- `E_ORG_NOT_FOUND`（404）：组织不存在（组织没有私密态了，查无就是名字不对）——`hint` 让核对名字或请组织管理员加你；组织存在但你不是成员的写操作是 403 `E_FORBIDDEN`（下一条）；
- `E_FORBIDDEN`（403）：**只在带 org 的请求上给**“只有组织成员能往里建内容”的 hint（别的语境的 403 另有含义，不受影响）；
- `E_ORG_ALIAS_UNSUPPORTED`（400）：组织里的内容没有别名署名（CLI 本地已拦 `--org`＋非主名署名，理论上到不了 hub）；
- 老 hub：组织实例列表没有这条路由（404 不带 code）→ `E_HUB_UNSUPPORTED`；创建请求上应答不带 code 的失败，hint 只说“这个 hub 不支持组织”——**不写版本号**（hub 的发版号未定）。`E_SCHEMA` **不**按“不支持”提示：新版 hub 的字段校验错误也是 `E_SCHEMA`，真原因不能被盖掉；
- `collection` 的其它子命令（`set`／`add` 等）带 `--org` → `E_USAGE`、退出 64、不发请求（选项袋各子命令共用，`--org` 只有 `collection new` 认识——静默忽略会让 agent 以为落点生效了）；
- **成功后落点校验（2026-12-16 ⑦b 补）**：老 hub 对请求体里不认识的 `org` 键是**静默忽略**的——带 `--org` 打到老 hub，内容会悄悄建到个人名下。四个创建入口在带 `--org` 且 hub 回**成功**之后校验：应答的 `owner_kind` 必须是 `"org"`（新版 hub 的创建应答恒带），不是（缺键、或 `"profile"`）→ `E_HUB_UNSUPPORTED`、退出 1，`message` 写清已经发生的事与补救：``this hub ignored --org — the practice was created under `"<owner>/<name>"` instead; delete it with `practi delete <owner>/<name> --yes` if that is not what you want``（collection 的措辞换成 the collection 与 `practi collection delete <name> --yes`）。校验在回填本地坐标**之前**——push 的 `chain.json.owner` 保持 null，不会被写成组织名。`push` 首推撞名（409 `E_DUPLICATE`）带 org 时先 `GET /api/v1/instances/<org>/<name>` 确认组织里真有同名实例，才回填 `owner`＝组织名；404 → 同样的 `E_HUB_UNSUPPORTED`（老 hub 把落点当成了个人）。

### 组织与协作命令的失败码 hint（2026-12-16 ⑦b）

`org`／`collaborator`／`transfer` 被 hub 拒绝时的失败码各配专项 hint（一种原因一个码、理由写具体；表在 `cli/src/cli/hub-hints.ts` 的 `MEMBERSHIP_HINTS`，经 `membershipHint` 取用——⑦a 落点表的 `E_ORG_NOT_FOUND` 等一并取到，不重复）：`E_ACCOUNT_NOT_FOUND`、`E_ORG_MEMBER_EXISTS`、`E_ORG_MEMBER_NOT_FOUND`、`E_ORG_MEMBER_QUOTA`、`E_ORG_JOIN_QUOTA`、`E_ORG_CREATE_QUOTA`、`E_LAST_OWNER`、`E_INVITATION_NOT_FOUND`、`E_INVITATION_STATE`、`E_COLLABORATOR_REDUNDANT`、`E_COLLABORATOR_QUOTA`、`E_COLLABORATOR_ANONYMOUS_UNSUPPORTED`、`E_COLLABORATOR_NOT_FOUND`、`E_CONFIRM_MISMATCH`、`E_INSTANCE_ALREADY_IN_ORG`、`E_ORG_GOVERNANCE_COOKIE_ONLY`、`E_FORBIDDEN`、`E_DUPLICATE`、`E_NAME_REJECTED`、`E_ORG_PROTECTED`、`E_ORG_NAME_SAME`、`E_ORG_RENAME_LIMIT`、`E_ORG_RENAME_CONFLICT`、`E_CONTENT_REJECTED`（2026-12-16 ⑦c 补：`org rename`／`org set` 真调 hub 后的四个码），另有发布权限的 `E_ORG_OWNER_ONLY`（2026-12-16：仅组织所有者能改）。`E_SCOPE` 不进表——重登命令由 hubFailure 的既有口径按凭据现有的范围自动生成。

### `--alias` 查无就建（2026-12-12）

用户原话：“我希望CLI 可以在一个别名没被占用的时候，用--alias xxx 就可以快速使用xxx作为别名”。

- **哪些命令**：命令上显式写了非空 `--alias <名>` 的六个入口——`push`（首推创建实例时）、`new --file`、`fork`、`collection new`、`set --alias`、`collection set --alias`。`--alias ""`（主名）永不触发。`collection add --fork|--mirror` 不在列：fork／镜像收藏的落点跟随实践集所在的署名空间，命令上显式 `--alias` 与它不一致是 `E_ALIAS_MISMATCH`（本地拦截、不发请求）。
- **怎么做**：带署名的请求原样发；hub 回 400 `E_ALIAS_NOT_FOUND`（这个账号下还没有这个别名）才 `POST /api/v1/aliases` 建一次，再把原请求原样发一遍。别名已在时**零额外请求**——不带 `profile:write` 的旧凭据照旧能用已有的别名；要新建则凭据需要 `profile:write`（`practi login` 的默认范围里有），缺了回 `E_SCOPE`（3）并带重登命令。
- **只认显式 `--alias`**：署名来自 `PRACTI_ALIAS` 或 `practi alias use` 的记录时不建——那可能是别的机器上改名、删除之后留下的旧值，静默重建会把一个笔名劈成两个。这时报 `E_ALIAS_NOT_FOUND`：`message` 是 `no alias '<名>' under this account — the signature came from <来源>, which may be stale (the alias was renamed or deleted elsewhere); nothing was published (hub: HTTP 400 E_ALIAS_NOT_FOUND — Unknown alias: <名>)`（来源是 `the PRACTI_ALIAS environment variable` 或本机的 `practi alias use` 记录），`hint` 给出路：看清单、`practi alias create <名>`、换署名，或当场用 `--alias '<名>'` 建。
- **建成时**：stderr 一行 `no alias '<名>' under this account yet — created it (\`practi alias list\` to see your aliases)`；stdout 仍是那条命令自己的应答，形状不变。hub 侧同时留审计、给账号主人发 `alias_created` 通知（令牌通道）。
- **建不出来**：一种原因一个码（见第三节），`code`、`status`、退出码照 hub 那次应答；`message` 的形状是 `--alias <名>: no alias with that name under this account, and creating it failed — <理由> — nothing was published (hub: HTTP <状态> <码> — <hub 原话>)`。hub 给了表里没有的码时 `code` 原样、理由写 `the hub rejected it without a known reason`。三种没有 hub 码的：hub 没有别名接口 → `E_HUB_UNSUPPORTED`；建别名途中连不上 hub → `E_HUB_UNREACHABLE`；凭据已失效 → `E_NOT_LOGGED_IN`（2）。这些情况下带署名的那个请求已被 hub 拒绝在先，什么都没发出去。
- **重发后仍可能失败**：别名建成之后，重发的请求因别的原因被拒（比如目标空间撞名 409 `E_DUPLICATE`）——错误照那条命令原有的口径报；别名留着（stderr 那行已说明它建成了），改完再跑。
- **名字用不了，不建**：是别人的别名（403 `E_ALIAS_FORBIDDEN`）或 hub 保留的名字（400 `E_ALIAS_PROTECTED`）时，带署名的请求直接被拒，`message` 是 `--alias <名>: <理由> — nothing was published (hub: …)`，`hint` 让换名字。署名来自 `PRACTI_ALIAS` 或 `practi alias use` 的记录时同一个码，开头换成 `the name '<名>' from <来源>: <理由> — …`（命令上没有 `--alias`，不能让 agent 去命令上找），`hint` 在换名字之后多一句“去来源处改，或者在命令上带 `--alias`”。

## 四、逐命令输出契约

标“现状”的行＝4b 输出统一时从原 `--json` 模式直接转正的形状。`?` 表示没有就不带这个键。

### 账号、内置

| 命令 | 成功时的输出 |
|---|---|
| `version` | `{ "version": "<CLI_VERSION>", "pop_spec": "<POP_SPEC_VERSION>" }` |
| `login` | `{ username, hub, scopes, identity_file }`。`--no-open` 的 `{ "authorize_url": … }` 走 **stderr**（一行 JSON），stdout 仍然只有结果对象 |
| `logout` | `{ "logged_out": <账号名 \| null> }` |
| `me` | `{ version, pop_spec, data_dir, hub, identity: { username, source, kind, scopes?, signature? }, account: <GET /api/auth/me 的应答 \| null> }`。`identity.signature` 只在生效署名是别名时出现（三级选法：`--alias` ＞ `PRACTI_ALIAS` ＞ `practi alias use` 的本机记录），署名是主名时不带该键。身份按旧名归档而 hub 报的是新名（账号改名后没跑过 `practi login` 的机器）时，stderr 一行提示（令牌仍可用，跑 `practi login` 可按新名重新归档），stdout 形状不变 |
| `account rename <新名> [--code <验证码>]` | 不带 `--code` 只发验证码（发到主账户手机）：`{ username, sms_required: true, phone }`，退出 0，stderr 一行提示带 `--code` 的重跑命令。带 `--code`：`{ old_username, username, identity_file, identity_migrated }`——成功后盘上旧名的身份文件迁到新名（记录里的 `username` 更新、当前指针跟随、旧文件不留）；盘上没有旧名的身份文件（`PRACTI_TOKEN`、旧单文件凭据）时省略 `identity_file`、`identity_migrated: false`。本地迁移失败（磁盘错误）→ `E_LOCAL`、退出 1，`message` 写明 hub 已改名、本地没挪成与手工修法——不谎报改名失败。`--code` 不是 6 位数字 → `E_USAGE`、退出 64（不发请求）；hub 的 code 原样透传（`smsCodeInvalid`、`accountNameTaken`、`E_DELETION_SCHEDULED`、`accountNameChangeLimit`、`noVerificationMethod`、`smsSendFailed` …，退出码照 401→2、403→3、其余 1），短信码与改名类错误各带专项 hint（表在 `cli/src/cli/hub-hints.ts`，alias 命令共用） |
| `remote` | 退役存根：`{ "deprecated": true, "command": "remote", "hub", "use": "PRACTI_HUB_URL" }`，退出 0 |
| `account set [--bio <文本>]` | `{ username, bio }`——`username` 是当前身份的账号名（`PRACTI_TOKEN` 身份时是 null），`bio` 取 hub 应答的 `bio`（缺失按 null）。不给 `--bio` → `E_USAGE`、退出 64；bio 超 100 字符 → `E_USAGE`、退出 64，不发请求；空串原样进请求体＝清空。`--display-name` 已退役（2026-12-14 hub 把用户名与昵称统一成账号名一个属性，PATCH /api/auth/profile 带 `username` 键回 `400 nicknameRetired`）。非 2xx 走统一错误出口（hub 的 `bioAttemptLimit`、`bioModerationRejected`、`nicknameRetired` 等原样透传） |
| `account avatar <file>` | `{ username, avatar_url }`——`avatar_url` 是 hub 应答的 `avatarUrl`，应答里没有 → `E_HUB_ERROR`、退出 1。multipart 本地拼（boundary 随机生成，出现在文件字节里就换）。文件读不到／为空／超 5MB／扩展名不是 `.png` `.jpg` `.jpeg` `.webp` `.gif` 之一 → `E_USAGE`、退出 64、不发请求；文件类型真伪由 hub 探测。非 2xx 走统一错误出口（审核拒绝、额度用尽带 hub 原话） |
| `account list` | `{ identities: [{ username, kind, hub, current }] }`——accounts/ 下的身份，按账号名字母序；`kind` 是 `oauth`／`ak`（ak 已退役：旧文件照列，选中即报退役错误退出 2）；恰有一个 `current: true`（无当前指针时全 false）。纯本地、不连 hub，未登录也能跑（退出 0）；读不出来的文件跳过；旧的单文件凭据与 `PRACTI_TOKEN` 不在列表里 |
| `account use <name>` | `{ username, current: true }`，stderr 一行 `run \`practi me\` to confirm`。纯本地（只挪 `accounts/current.json` 指针，不连 hub）；名字不分大小写；不在已存身份里 → `E_USAGE`、退出 64，`message` 列出可用的名字 |

### 本地命令

| 命令 | 成功时的输出 |
|---|---|
| `new` | `{ "practice": "<name>", "path": "<实践文件夹>"（只在本地诞生时带：`--file` 分支不建文件夹，就没有这个键）, "revision": { "seq", "root_hash", "message" } \| null }`。`--base` 建了首版就有 `revision`，否则 `null`。`<name>` 先过本地预检（总则第 11 条，1-40 个字符、按码点计；不合法 → `E_USAGE`、退出 64），`practice` 与本地诞生的文件夹名都是归一后的名字。带 `--file` 时多一个 `"instance": <POST /api/v1/instances 的应答原样>`；`--file` 分支的 `--alias <n>`：创建请求恒带 body `alias`（三级选法的结果，`""`＝主名），显式给的名字还不是你的别名时自动建（见“`--alias` 查无就建”）。不带 `--file` 却给了 `--alias` → `E_USAGE`、退出 64（本地 new 不连 hub，署名无处生效）。`--org <组织名>`（2026-12-16 组织席位，仅 `--file` 分支）：创建请求带 body `org`、不带 `alias` 键，成功输出多 `"owner_kind"`（应答带了才带）；不带 `--file` 却给了 `--org` → `E_USAGE`、退出 64（同 `--alias` 的处理）；`--org` 与别名署名同给 → `E_USAGE`、退出 64、不发请求（见“组织落点 `--org` 的失败码”） |
| `commit` | `{ "practice", "branch", "action": "commit" \| "amend" \| "none", "seq"?, "root_hash", "message"?, "dropped"?, "warnings"? }`。`action: "none"` 是没有可提交的改动：`root_hash` 是当前头、`message` 是“nothing to commit — …”，不带 `seq`。带地址提交且 `--force` 时 `dropped` 是 hub 丢弃的不可达修订数。**自动写 origin（POP 3.0.0，2026-12-18 起；本地与 `commit <owner>/<name> --file` 同规则）**：对本修订与父修订做树 diff（`--amend` 用被替换 head 的父修订），改了的节点写 `origin`（＝旧哈希＋旧节点自己声明的来路，见下），匹配**只认名字且该名字在旧树里恰好只有一个**（同名有多个＝双胞胎，一律不写，不管在不在同一路径；改名不写；没变不写）；**只有接线变了不写**——action 去掉 `inputs[].from` 后两边哈希相同（from 重挂是工具随生产者变化做的机械改挂，不是作者的改写）；复合节点只有自身字段——op/content/notice/description/license/metadata/loop——变了才写；要写时**来路累积**（2026-12-18 起）：`origin`＝[旧节点哈希，旧节点自己声明的来路闭包]——闭包沿本地节点集递归展开，查不到节点的外部来路只收哈希本身，上限 32 跳、带环防护、去重按码点排序；只写直接父的话，作者本地连改几步再推时推上去的只有最后一版，它的直接父（中间版本）在 hub 上不存在，与原始上游的连接就永久断开（`practi outdated` 对这条最常见路径失效）；对不上旧节点（新节点上作者手写的外部来路）→ 原样保留；首修订不写。`--no-origin` 不写。stdout 契约不变；写入时 stderr 一行 `origin written to N node(s)`，工作文件回写成最终树（与 head 保持一致）；直推路径基准文档取不到或解析不了而没写时 stderr 一行 `origin skipped: base document unavailable`，提交照常。应用 origin 后若与支头相同（authored 缺的只是 origin）→ `action: "none"` |
| `export` | 不带 `-o`：文档 JSON。带 `-o`：`{ "hash": "<全哈希>", "file": "<文件路径>" }` |
| `branch`（列表） | `{ "practice", "current": "<当前支>", "branches": [{ "name", "head": "<全哈希>" \| null }] }`，顺序照支表登记顺序 |
| `branch <name> [--from …]` | `{ "practice", "created": "<name>", "head": "<全哈希>" }` |
| `branch <name> --delete` | `{ "practice", "deleted": "<name>", "current": "<删完后的当前支>" }` |
| `switch` | `{ "practice", "branch", "head": "<全哈希>" \| null }`（空支的 `head` 是 `null`） |
| `merge` | `{ "practice", "branch": "<当前支>", "merged": "<被合进来的支>", "action": "up-to-date" \| "fast-forward" \| "merged", "head": "<全哈希>", "warnings"? }` |
| `log` | `{ practice, branch, revisions: [{ seq, root_hash, parent_hash, message, pushed }] }`。`--limit N` 两个模式都认：只输出最新的 N 条，真被截断时多带 `truncated: true` 与 `total`（截断前的条数）。带 `<owner>/<name>` 地址时每条多 `created_at`、`status`（hub 侧） |
| `history reword` | `{ "practice", "branch", "action": "reword", "seq", "root_hash", "message", "warnings"? }` |
| `history squash` | `{ "practice", "branch", "action": "squash", "seq": <留下来的版本号>, "squashed": [<并进去的版本号…>], "root_hash", "warnings"? }` |
| `history drop` | `{ "practice", "branch", "action": "drop", "dropped": <版本号>, "head": "<全哈希>", "warnings"? }` |
| `history reset` | `{ "practice", "branch", "action": "reset", "seq", "head": "<全哈希>", "warnings"? }` |
| `show` | 现状。有缺失的引用时退出 1，`{ error: { code: "E_MISSING", message, details: [{ code: "E_MISSING", message, hash, parent_hash, parent_name }] } }`（`parent_*` 是引用它的那个父节点——agent 才知道去哪修）。`--doc` 输出文档 JSON。**`--choose <node-hash>:<branch-hash>`（POP 3.0.0，可重复；哈希 ≥4 位 hex 前缀，本地对池解析、远程对文档解析产物展开）**：两张派生表只沿所选分支聚合（给了选择就整体只沿所选路径）；路径上有选择未定时 `externalInputs`／`finalOutputs` 键缺省、`choicesNeeded` 数组照 SDK 输出（nodeHash/name/branches），stderr 一行 `N choice(s) still undecided — rerun with --choose <node-hash>:<branch-hash> …`；选择指向不存在的节点或不是该 choice 的分支 → SDK 的 `E_NO_SUCH_BRANCH`（1）。文法不对（缺冒号等）→ `E_USAGE`（64） |
| `lint` | `{ head, practice, branch, nodes, total, byCode: [{ code, count, message }], items: [{ code, hash, name, message }] }`；退出码恒 0 |
| `search` / `similar` | 现状 |
| `note add` / `note edit` | 现状（NoteEntry） |
| `note list` | 现状（NoteEntry 数组） |
| `note delete` | 被删掉的那条 NoteEntry |
| `blob add` | `{ "name", "hash", "mime", "size", "storage": "local" \| "hub" }`。“粘贴到 action 的 attachments 里”那段指引走 stderr |
| `gc` | `{ "orphans": [{ "hash": "<全哈希>", "size": <字节> }], "bytes": <合计字节>, "removed": boolean }`。不带 `--apply` 时 `removed: false`、退出 0 |
| `fix` | `{ "file", "action": "none" \| "dry-run" \| "fixed", "removed_fields": [{ "path": "<路径>.<字段>", "value": <原值> }], "root_hash": "<全哈希>" \| null }` |
| `skill install` / `skill update` | `{ "action": "install" \| "update", "skill": "use-practi", "dir", "status": "up-to-date" \| "changed", "written": ["<相对路径>"…], "unchanged": <条数>, "pruned": ["<相对路径>"…], "migrated_from"?: "<旧目录>" }` |
| `skill uninstall` | `{ "action": "uninstall", "skill": "use-practi", "dir" }` |
| `skill import` | `{ "action": "import", "root_hash": "<全哈希>", "nodes": <节点数>, "source", "warnings": string[] }`。“还不在链上”那句 `next:` 指引走 stderr |
| `skill export` | `{ "action": "export", "root_hash": "<全哈希>", "dir", "files": ["<相对路径>"…] }` |
| `update` | `{ "current", "latest", "status": "up-to-date" \| "updated" \| "installing", "log"?: "<日志路径>" }`。npm 子进程的输出不进 stdout（丢弃或转 stderr） |
| `web` | 启动后那几行走 stdout（例外，见总则 9），不是 JSON |

### hub 命令

| 命令 | 成功时的输出 |
|---|---|
| `push` | `{ "practice": "<owner>/<name>", "branch", "created": boolean, "action": "up-to-date" \| "pushed" \| "forced", "revisions": <这次推上去的条数>, "head": "<全哈希>", "seq", "dropped"?, "blobs_uploaded"?, "warnings"?, "owner_kind"? }`。`seq` 是推上去之后本地的头版本号（`up-to-date` 时就是当前头）；`dropped` 只在 `forced` 时带（可以是 0）；`blobs_uploaded` 只在大于 0 时带；`owner_kind` 是落点种类（`"profile"` \| `"org"`），首推创建应答带了才带（2026-12-16 组织席位）。**推的文档带 origin 且 hub 回 `E_SCHEMA`（消息带 origin）时**（POP 3.0.0 发版窗口的降级路径，2026-12-18 起）：`hint` 是 `this hub is older than v<MIN_HUB_POP3_VERSION> and does not accept POP 3.0 documents (it rejects the origin field): wait for the hub to upgrade, or roll back with \`practi history\` and redo this revision with \`commit --no-origin\``（本地文档不带 origin 的 E_SCHEMA 不冒充这条）；直推 `commit <owner>/<name> --file` 的写失败同 hint。`--alias <n>`（`""`=主名；缺省按 `PRACTI_ALIAS`／`practi alias use` 的记录）：首推创建实例的请求恒带 body `alias`（三级选法的结果；显式给的名字还不是你的别名时自动建，见“`--alias` 查无就建”），实例已存在时 flag 不参与请求（地址携带署名）；首推撞名回退按署名段——409 `E_DUPLICATE` 时链文件记 `owner`＝署名非空 ? 署名 : 登录账号。`--org <组织名>`（2026-12-16 组织席位）：**仅首推**——创建请求带 body `org`、不带 `alias` 键；应答 `owner`（＝组织现用名）回填链文件，409 `E_DUPLICATE` 时链文件记 `org`（请求的目标命名空间）；非首推带 `--org` → `E_USAGE`、退出 64、不发请求（落点在首推时就定了）；`--org` 与别名署名（显式 `--alias` 非空、`PRACTI_ALIAS`、`practi alias use` 的记录）同给 → `E_USAGE`、退出 64、不发请求。组织落点的失败码与 hint 见上文“组织落点 `--org` 的失败码”。改名自愈（2026-12-07）：本地链文件记的 `owner` 与视图应答 `owner.account`（hub 现用账号名；anonymous 不算）不同时，取视图后链文件改记新名并落盘，stderr 一行 `this practice moved on the hub (<旧名> → <新名>); the practice folder now records the new owner`——结果对象的 `practice` 与这次 push 余下的请求路径都用新名；名字只差大小写、视图没给 `owner.account`、账号是 anonymous、本地 `owner` 为空（首推）时不动。改名自愈只对**账号改名**成立：视图 404 `E_INSTANCE_NOT_FOUND`（已推送过的实践在 hub 上解析不到——别处改了署名、所在别名被删、实例被删）时退出 1，错误对象的 `hint` 提示用 `practi ls --remote` 查现坐标后重新 clone（hub 不保留旧署名地址，本地推不出它搬去了哪）；组织名下的实例同走这条 404 路径、原样报错，**不会**被当成“账号改名”改写链文件 |
| `pull` | `{ "practice", "branch", "action": "up-to-date" \| "pulled", "documents": <条数>, "revisions": <条数>, "head": "<全哈希>" \| null, "warnings"? }`。改名自愈同 `push`：取视图后判断，改记新名并落盘（这次没有新修订也生效），stderr 同款提示（`this practice moved on the hub (<旧名> → <新名>); the practice folder now records the new owner`）；结果对象的 `practice` 与后续修订拉取路径都用新名。视图 404 `E_INSTANCE_NOT_FOUND` 时同 `push`：退出 1，`hint` 提示去查现坐标 |
| `clone` | `{ "practice": "<owner>/<name>", "path": "<目录>", "visibility", "branch", "revisions": <条数>, "head": "<全哈希>" \| null, "missing"?: <条数> }`。`practice` 取 hub 视图里的 `ref`（匿名实例是三段 `anonymous/<名>/<序号>`）；空实例的 `head` 是 `null`。有修订拉不下来时抛 `E_CLONE_INCOMPLETE`，`message` 里写明目录与条数。改名自愈（2026-12-07）：命令行写的 owner 与视图应答 `owner.account`（hub 现用账号名）不同时，新链文件直接记现用名（克隆出的提交说明与后续修订拉取也用新名；匿名坐标不动），stderr 一行 `this practice moved on the hub (<旧名> → <新名>); the practice folder now records the new owner` |
| `set` | 最后一次 `PATCH` 的 hub 应答原样。`--alias <name\|"">`（改署名，与“改成匿名”同机制）：未传不带键；`--alias ""` 原样发送 `alias: ""`＝回主名；名字＝迁移到该别名（非空先过本地预检，不合法 → `E_USAGE`、退出 64 不发请求；这个名字还不是你的别名时自动建，见“`--alias` 查无就建”）；目标空间撞名＝hub 409 `E_DUPLICATE`、退出 1。应答可含 `changes.alias { from, to }`（署名**名**，hub 侧新增）。第一步（关镜像）成功、第二步失败时，错误对象的 `hint` 写明“它已经不在镜像了” |
| `fork` | hub 应答原样；`--clone` 时多一个 `"clone": { "path", "branch", "head", "revisions" }`；镜像相关的后果提示进 `"warnings"`。`--alias <n>`：fork 落点的署名，请求恒带 body `alias`（三级选法的结果，`""`＝主名；显式给的名字还不是你的别名时自动建，见“`--alias` 查无就建”）。`--org <组织名>`（2026-12-16 组织席位）：fork 落到组织名下，请求带 body `org`、**不带 `alias` 键**；应答原样输出（`owner`＝组织现用名，`owner_kind` 应答带了就有）；`--org` 与别名署名同给 → `E_USAGE`、退出 64、不发请求（见“组织落点 `--org` 的失败码”） |
| `delete` | hub 应答原样；`--local` 时多一个 `"local_removed": "<目录>"`。没带 `--yes` → `E_USAGE`、退出 64，`message` 是“permanently deletes …”，`usage` 是 `practi delete <owner>/<name> --yes`。`--dry-run` 时 `{ dry_run: true, would_delete: "<owner>/<name>", local_would_be_removed?: "<目录>" }`（不连 hub、退出 0，带不带 `--yes` 都一样） |
| `visibility` / `source` / `notifications` / `appeal submit` / `appeal list` | 现状 |
| `outdated [<owner>/<name>[@branch] \| <hash>] [--choose <node-hash>:<branch-hash>…]` | `{ "practice", "action": "outdated", "checked": <发出的哈希总数（去重后）>, "updates": [ { "leaf_hash", "leaf_name", "direction": "children" \| "siblings", "latest_hash", "latest_name", "source": { "ref", "owner", "owner_kind"?, "name" }, "interface_compatible": true \| false, "choices_needed"?: <SDK 的 choicesNeeded 原样> } ], "has_more": bool }`。无参＝当前实践文件夹的 head；`<hash>` 要全哈希（sha256: 前缀可选，前缀短哈希不接受 → `E_USAGE`、64）。检测输入＝叶子哈希全集＋各叶子 `origin` 的父哈希（去重保序），每批最多 50 个 `POST /api/v1/pop/lineage/check`，多了分批；updates 按叶子从三路收集——自己的 `children`、自己的 `siblings`、各声明父的 `children` 去掉叶子自身（未公开的改写叶子 hub 回空形状，它的更新由其声明父的检测结果报出，方向记 `siblings`）；只报 `upstream === true` 的行；行的哈希属于该叶子来路的传递闭包（叶子 `origin` 按文档节点集递归展开，上限 32 跳、带环防护）时三路都跳过、先于 upstream 筛选与去重（2026-12-18 起）——来路累积之后，叶子自己早先的版本会出现在它祖先的 children 里（同出处主体 ⇒ upstream=true），那是自己的来路、不是上游更新；同一叶子按 `latest_hash` 去重、三路先到先留（`direction` 由所在数组映射：children＝原样引用的叶子有了新版，siblings＝改写叶子的上游对同一父亲又发了新版）；`has_more`＝任一结果的 `children_has_more` 或 `siblings_has_more`。`interface_compatible` 是提示不是硬闸、三态：客户端比旧叶子与新叶子各自的推导集（`externalInputs`／`finalOutputs` 的 (name, spec) 集合）逐字全等 ⇒ `true`、不等 ⇒ `false`；新版含未决选择 ⇒ 键不出现、附 `choices_needed`（`--choose` 与 `show` 同款可重复，前缀在新版文档里展开，不属于某棵子树的选择对它跳过；认得出但不合法 → `E_NO_SUCH_BRANCH`）。无更新 `updates: []`、退出 0；stderr 一行人读摘要（`no upstream updates (checked N hash(es))` / `N leaf(s) have upstream updates …`）。hub 没有检测接口（404/405）→ `E_HUB_UNSUPPORTED`、hint 写最低 hub 版本（`MIN_HUB_POP3_VERSION`，`cli/src/cli/hub-hints.ts`）。已登录凭据走 `practice:read` 通道（与 `source` 同门） |
| `ls` / `search --remote` | `ls --remote`（我的）：`[{ owner, name, ref, visibility, title, description, revisions, fork, forked_from, mirror, updated }]`（hub 的 owner 视角恒给三键；极老 hub 缺键时三键不写）。列的是你名下**全部署名空间**的实践（hub v0.2.59 起；此前只列主名空间）：别名名下的行 `owner`/`ref` 是别名名。`ls --remote <owner>`：`[{ owner, name, title, description, updated, owner_kind: "profile" }]`，hub 给了 `is_fork`（新版）时每行再加 `fork`、`forked_from`（`{ owner, name, ref }` 或 null）、`mirror`（`fork` 为 false 也写；旧版 hub 不返回就不写这三个键）。`ls --shared`：`{ results: [{ ref, owner, name, role, owner_kind }] }`——我协作的实例（GET /api/auth/me 的 `collaborations`，2026-12-16 组织席位；需登录），按 `ref` 排序，不逐个再取详情；`role`/`owner_kind` 照 hub、缺了给 null；与 `--remote` 同给 → `E_USAGE`、退出 64。组织（2026-12-16 组织席位）：`ls --remote <owner>` 账号查无且**已登录**时改打 `GET /api/v1/orgs/<owner>/instances`，行与“我的”同一形状（`owner`＝组织名、`owner_kind: "org"`、`title`＝`head_name ?? name`、`description`＝`head_content ?? description ?? null`、`revisions`＝`revision_count`（应答没有就不出该键）、`fork`/`forked_from`/`mirror` 有就带）；查无（组织不存在，hub 回 404 `E_ORG_NOT_FOUND`；组织对所有人可见，没有私密态）→ 两条都查无才报 `E_NOT_FOUND`（`message` 用 `no account or organization named …`）；账号查无且**未登录** → 同一个 `E_NOT_FOUND`，`hint` 点明“如果它是组织，登录后才能列出”；老 hub 没有组织接口 → `E_HUB_UNSUPPORTED`、退出 1（不写版本号）。`search --remote`：`{ query, mode, results, public_total }`；mine 行＝`ls --remote` 行加 `mine: true`，公开行＝`ls --remote <owner>` 行加 `mine: false`；每行 hub 应答带了 `owner_kind`（`"profile"` \| `"org"`）就原样带出。`search --remote --node <词…>`：`{ query, mode: "nodes", results: [], public_total: 0, node_results, total }`——`results` 恒为空数组、`public_total` 恒为 0（与另两种模式同一组键，不带词／带词两种模式的行形状不动）；`node_results` 按服务端顺序原样透传（客户端不重排），每行 `{ node_hash, type, name, description, review_result, ref_count, author_ref_count, origin_count, root_hash, source: { owner, name, ref, published_at } \| null, created }`——`author_ref_count`（POP 3.0.0：被多少**独立推送人**原样引用过，改写衍生不计）与 `origin_count`（声明的父亲数）hub 没给按 0；`total` 是命中数（多词＝AND，取交集之后）。匿名请求。不带查询词 → `E_USAGE`、退出 64、不发请求；`--node` 没带 `--remote` → `E_USAGE`、退出 64。 |
| `collection ls` / `collection show` | `collection ls`（我的）：`[{ owner?, alias?, name, visibility, description, items, updated }]`。列的是你名下全部署名空间的实践集（hub v0.2.59 起每行带署名段）：`owner`＝这份实践集所在空间的对外名字（主名空间＝账号名，别名空间＝别名名），操作它的坐标是 `<owner>/<name>`——两个空间可以同名；别名署名的行再带 `alias`（＝别名名）。旧版 hub 不给这两个键时不写。`collection ls <owner>`：`[{ owner, name, visibility, description, items, updated }]`。`collection show`：现状 |
| `collection new` / `set` / `add` / `remove` | hub 应答原样；`add`、`remove` 的后果提示进同一对象上的 `warnings`。`new` 的 `--alias <n>`：创建请求恒带 body `alias`（三级选法的结果，`""`＝主名；显式给的名字还不是你的别名时自动建，见“`--alias` 查无就建”）。`new` 的 `--org <组织名>`（2026-12-16 组织席位）：实践集建到组织名下，请求带 body `org`、**不带 `alias` 键**；应答原样输出（`owner`＝组织现用名，`owner_kind` 应答带了就有）；`--org` 与别名署名同给 → `E_USAGE`、退出 64、不发请求（见“组织落点 `--org` 的失败码”）。`add` 的 `--alias <n>` 只配 `--fork\|--mirror`（2026-12-12 起）：fork／镜像收藏的落点**跟随实践集所在的署名空间**——先读实践集全视图，`owner.account`＝当前账号名（不分大小写）→ 主名空间、body `alias` 发空串；否则＝别名名、发别名名；`PRACTI_ALIAS` 与 `practi alias use` 的本机记录不参与落点。显式 `--alias` 先过本地格式预检（不合法 → `E_USAGE`、退出 64），归一后与实践集的署名空间一致才照发；不一致 → `E_ALIAS_MISMATCH`、退出 1，本地拦截不发任何写请求（表见第三节）。这个判定只对自己的实践集做（全视图的 `mine` 为真）；往别人的实践集做 fork 收藏不做判定，请求照旧发出，由 hub 回 404 `E_COLLECTION_NOT_FOUND`。普通收藏不产生新内容：不多发请求，请求体照旧带三级选法的 `alias`。`set` 的 `--alias <name\|"">`：改署名同 `set` 行（未传不带键、`""`＝回主名、非空先过本地预检、撞名 409 `E_DUPLICATE`、查无就建——见“`--alias` 查无就建”） |
| `collection move` | hub 应答原样；已经在目标位置（不连 hub、退出 0）时 `{ "position": <位置>, "moved": false }` |
| `collection delete` | hub 应答原样；`--dry-run` 时 `{ dry_run: true, would_delete: "<命令行里的地址>", practices_stay: true }`（不连 hub、退出 0）。没带 `--yes` → `E_USAGE`、退出 64 |
| `org ls` | `{ results: [{ org, role }] }`——我参加的组织（GET /api/auth/me 的 `memberships`），按组织名排序；旧版 hub 没有这个键 → `{ results: [] }` |
| `org show <org>` / `org instances <org>` | hub 应答原样 |
| `org create <name> [--bio <text>]` | hub 应答原样（201）。组织名先过本地名字预检（总则第 11 条，1-20 个字符；不合法 → `E_USAGE`、退出 64、不发请求），发送前归一 |
| `org members <org>` | `{ results: [...] }`——hub 给的成员数组包一层 |
| `org invite <org> <account> [--role member\|admin]` | hub 应答原样；stderr 一行提示“对方需自行接受”——`practi org invitations` → `practi org accept <id>`。缺省 role 是 member；`--role` 不是 member/admin、账号名不合规 → `E_USAGE`、退出 64、不发请求 |
| `org withdraw <org> <id> --yes` / `org role <org> <account> <member\|admin>` / `org remove <org> <account> --yes` / `org leave <org> --yes` | hub 应答原样。`--yes` 缺失、role 取值不合法、账号名不合规 → `E_USAGE`、退出 64、不发请求（`--yes` 的 message 说清后果、usage 给重跑命令）；组织名与账号名发请求前先过本地名字预检。路径的 `<org>`／`<account>`／`<id>` 段逐段 encodeURIComponent |
| `org invitations [<org>]` | hub 应答原样（`{ results: [...] }`）。不带参数＝发给本人的待处理邀请（GET /api/v1/orgs/invitations）；带 `<org>`＝本组织发出的待接受邀请（owner/admin 可读） |
| `org accept <id>` / `org reject <id>` | hub 应答原样（POST /api/v1/orgs/invitations/`<id>`/accept\|reject） |
| `org transfer <org>` / `org dissolve <org>` | **不调 hub**（连 hub 也是 403 `E_ORG_GOVERNANCE_COOKIE_ONLY`），本地 `E_WEB_ONLY`、退出 1：`message`/`hint` 是 `organization transfer is web-only — open <hub>/o/<org>?tab=settings in a browser (an API token cannot do it)`（两个子命令各按动作措辞），`details` 是 `[{ code: "E_WEB_ONLY", message, web_url: "<hub>/o/<org>?tab=settings" }]` |
| `org rename <org> <new-name>` | hub 应答原样（200：`{ ok: true, name: "<现用名>", changes: { name: { from, to } } }`）；stderr 一行 `the old address /o/<旧名> now redirects to /o/<新名>`。请求 `PATCH /api/v1/orgs/<org>`（org:manage），体 `{ name }`。新名先过本地名字预检（不合规 → `E_USAGE`、退出 64、不发请求）；与旧名归一后相同 → `E_USAGE`、退出 64、不发请求（名字没变）。经旧名调用也可以（hub 解析旧名，应答的 `name` 是现名）。失败原码透传带专项 hint：撞名 409 `E_DUPLICATE`、机审没过 `E_NAME_REJECTED`、保留名 `E_ORG_PROTECTED`、当日次数用完 429 `E_ORG_RENAME_LIMIT`、并发改名 409 `E_ORG_RENAME_CONFLICT`、新旧同名 400 `E_ORG_NAME_SAME` |
| `org set <org> [--bio <text>] [--permissions public,anonymous\|none]` | hub 应答原样（200：`{ ok: true, name, changes }`，改了哪个键 `changes` 里就有：`bio: true`／`permissions: true`）。请求 `PATCH /api/v1/orgs/<org>`（org:manage），体只带给了的字段；`--permissions` 归一成 `{ public, anonymous }` 两布尔**整组替换**发送（取值校验与 `alias set` 共用 `cli/src/cli/permissions.ts`），`--bio ""` 原样发送＝清空简介（≤200 字）。两个选项至少给一个（都不给 → `E_USAGE`、退出 64、不发请求）；`--permissions` 取值不认（空串、`private`、别的词） → `E_USAGE`、退出 64、不发请求。改了发布权限时 stderr 一行列出允许的类：`this organization now publishes: public, anonymous`（全关时 `this organization now publishes nothing — its content stays private`）。失败原码透传带专项 hint：简介机审没过 400 `E_CONTENT_REJECTED`、member 改资料 403 `E_FORBIDDEN`、查无组织 404 `E_ORG_NOT_FOUND`（组织没有私密态了，不存在就是名字不对）、**改发布权限非所有者 403 `E_ORG_OWNER_ONLY`**（hint 指去找所有者或网页设置页） |
| `collaborator list <owner>/<name>` | `{ results: [...] }`——hub 给的协作者数组包一层 |
| `collaborator invite <owner>/<name> <account> [--role viewer\|editor]` | hub 应答原样；stderr 一行提示“对方需自行接受”——`practi collaborator invitations` → `practi collaborator accept <id>`。缺省 viewer；`--role` 不是 viewer/editor、账号名不合规 → `E_USAGE`、退出 64、不发请求 |
| `collaborator role <owner>/<name> <account> <viewer\|editor>` / `collaborator remove <owner>/<name> <account> --yes` | hub 应答原样。role 取值不合法、账号名不合规、remove 缺 `--yes` → `E_USAGE`、退出 64、不发请求 |
| `collaborator invitations` | hub 应答原样（`{ results: [...] }`，发给本人的实例邀请） |
| `collaborator accept <id>` / `collaborator reject <id>` | hub 应答原样（POST /api/v1/instances/invitations/`<id>`/accept\|reject） |
| `transfer [<owner>/<name>] --to <org> --yes` | hub 应答原样＋同一对象上追加 `"local_owner_updated": true \| false`。坐标：显式 `<owner>/<name>`；不带坐标时用当前目录的本地实践（owner 为 null → `E_USAGE`“先 push 再转属”；不是实践又不带坐标 → `E_USAGE`；`owner`/`name` 都不本地预检，查无由 hub 的 404 接）。本地预检：`--to <org>` 必给，组织名先过本地名字预检（不合规 → `E_USAGE`、64）；`--yes` 缺失 → `E_USAGE`、64、零请求（message 是“地址变成 <org>/<name>，原地址不再可用”）；`practice:delete` 危险档预检照 `delete`（没有身份 → `E_NOT_LOGGED_IN`、2；范围已知且缺 → `E_SCOPE`、3、带重登命令）。请求体 `{ org, confirm: "<owner>/<name>" }`（hub 比对的是现用全址；账号在别处改过名的旧副本回 400 `E_CONFIRM_MISMATCH`——原码透传，hint 让用实践的现用地址再试）。成功后当前目录的本地实践就是被转的那个（chain.json 的 `owner`/`name` 与坐标一致，不分大小写）→ `chain.json.owner` 改成应答的组织现用名并落盘、`local_owner_updated: true`；否则 `false` 并在 stderr 提示“没有找到对应的本地副本，别的机器上的副本要把 chain.json 的 owner 改成组织名”。hub 404（地址已不解析）原样报错，不进改名自愈那条路 |

### 通用接口与别名

| 命令 | 成功时的输出 |
|---|---|
| `api [方法] <路径> [-f 键=值] [-H 头:值] [--input <文件\|->]` | 2xx 的应答体**字节原样**（是 JSON 就原样是 JSON，不是就原样不是；空体什么都不输出），退出 0。方法省略是 `GET`；`-f` 在 `GET`／`HEAD` 进查询串、其余方法进 JSON 体；值像数字、`true`／`false`／`null`、`{…}`／`[…]`／`"…"` 的按字面量解析（**超出安全整数的不转、加引号强制成字符串**：`-f phone="13800000000"`）；完整网址、覆盖 `authorization`／`host`、`-f` 与 `--input` 同用 → `E_USAGE`。非 2xx 走统一错误出口 |
| `alias list` | hub 应答原样（`{ aliases: [{ name, createdAt, instanceCount, collectionCount }] }`） |
| `alias create <名字>` | 201 应答原样（`{ name, createdAt }`）。名字本地预检（总则第 11 条的名字规则，1-20 个字符；不合法 → `E_USAGE`、退出 64 不发请求），发送前归一；保护名、占名、上限由 hub 判（`E_ALIAS_PROTECTED`、`E_ALIAS_NAME_TAKEN`、`E_ALIAS_LIMIT`，退出码照 HTTP 映射）。失败时 `message` 是 `<具体理由> (hub returned HTTP <status> (<code>) — <detail>)`，`hint` 给下一步（`alias create|rename` 与 `--alias` 查无就建共用 `ALIAS_FAILURES` 表） |
| `alias rename <old> <new>` | 200 应答原样（`{ name, previousName }`）。两个位置参数都本地预检；同名 → hub 的 `E_ALIAS_NAME_SAME` 透传（退出 1）；改名保地址（旧别名地址 307 到现用别名），无 warnings |
| `alias set <名字> [--permissions <逗号列表\|none>] [--bio <文本>]` | 200 应答原样（只给 permissions 时 hub 回显 `{ name, permissions }`；只给 bio 时 `{ name, bio: string \| null }`，两个都给则两键都有）。请求 `PATCH /api/v1/aliases/<名>`（profile:write），**体只带给出的键**——`--permissions` 与 `--bio` 至少给一个（都不给 → `E_USAGE`、退出 64、不发请求），同给时发同一个 PATCH。`--permissions` 取值校验与 `org set` 共用 `cli/src/cli/permissions.ts` 的 `parsePublishPermissions`：逗号列表只认 `public`、`anonymous`（大小写不敏感、去空白、去重），`none`＝两位全关（只留私密内容）；空串、`private` 或别的词 → `E_USAGE`、退出 64、不发请求。`--bio`（2026-12-17 别名自己的简介）：≤100 字符（与 hub 的 zod 同口径，超长本地就拦 → `E_USAGE`、退出 64、不发请求，照 `account set` 的 `BIO_MAX`），`--bio ""` 原样发送＝清除（回落主账号的简介，hub 回 `bio: null`）。名字本地预检同 rename。改了发布权限时 stderr 一行列出允许的类：`this alias now publishes: public, anonymous`（全关时 `this alias now publishes nothing — its content stays private`；只改 bio 不冒这行，照 `org set --bio`）。查无此名 → hub 404 `E_ALIAS_NOT_FOUND` 透传；限流照 `ALIAS_FAILURES` 旧表（`aliasAttemptLimit`／`rateLimited` 带专项 hint）；简介的失败码 hub 原样透传——机审没过 400 `bioModerationRejected`、当天次数用完 429 `bioAttemptLimit`、简介服务不可用 503 `bioModerationUnavailable` |
| `alias avatar <名字> <文件>` / `alias avatar <名字> --remove` | hub 应答原样（POST → `{ avatar_url }`；DELETE → `{ avatar_url: null }`，幂等）。2026-12-17 别名自己的头像，与账号头像同一条流水线：照 `account avatar` 的做法，扩展名不对／读不到／空文件／超 5MB 本地就拦（`E_USAGE`、退出 64、不发请求），multipart/form-data 字段 `file` POST `/api/v1/aliases/<名>/avatar`；`--remove` 不带文件走 DELETE 同一地址。两个形态互斥、都不给 → `E_USAGE`、退出 64、不发请求；`--remove` 时查无此名 → hub 404 `E_ALIAS_NOT_FOUND` 透传（hint 指 `alias list`）。其余失败走统一错误出口（别名错误码的专项 hint 照 `ALIAS_FAILURES`/`HUB_HINTS` 表） |
| `alias delete <名字> [--code <码>] [--delete-content]` | 两步（2026-12-17 敏感操作验短信码，照 `account rename`）：**不带 `--code`** 只发码（`POST /api/v1/aliases/<名>/delete-code`，不删）——stdout 恰为 `{ name, codeRequested: true, phone }`（`phone`＝掩码手机号），stderr 一行 `a verification code was sent to <phone> — rerun with: practi alias delete <名> --code <code>`（带了 `--delete-content` 提示里也带上）；账号没绑手机号 → hub 403 `noVerificationMethod`、`hint` 给明确理由。**带 `--code`** 才发 `DELETE`（体 `{ code, content? }`；码不是 6 位数字 → `E_USAGE`、退出 64 不发请求）——200 应答原样＋**同一个对象上追加** `warnings` 数组一条：缺省（`content: "move"`）是 `content under '<名>/…' now lives in the main account namespace — update published references from '<名>/<practice>' to '<主名>/<practice>'; old /u/<名>/… addresses no longer resolve`（`<主名>`＝当前身份的账号名；无名身份——`PRACTI_TOKEN` 或旧单文件——拿不到主名，这句缩短成不带主名的 `content under '<名>/…' now lives in the main account namespace; old /u/<名>/… addresses no longer resolve`）；带 `--delete-content`（`content: "delete"`，应答键是 `purged` 不是 `reverted`）是 `content under '<名>/…' was deleted along with the alias; old /u/<名>/… addresses no longer resolve`。错码/过期 → hub 400 `smsCodeInvalid`、退出 1，`hint` 指回不带 `--code` 重发；撞名（只在 `move`）→ hub 409 `E_ALIAS_COLLISION`、退出 1，`hint` 指 `practi set`／`practi collection set` 先改一边的名字再带同一个 `--code` 重跑，或改用 `--delete-content`（撞名的 409 不消费验证码，码在 5 分钟有效期内仍可用） |
| `alias use <名字>` | `{ "account": "<当前身份账号名>", "signature": "<别名名 \| null>" }`，stderr 一行 `run \`practi me\` to confirm`。纯本地（写署名存储 `accounts/signature.json`，不连 hub）；名字与当前身份账号名不分大小写相等＝清空该账号的署名记录（`signature` 为 `null`，回主名），否则小写归一后存；不做存在性校验：记录下的名字不是你的别名时，下次带署名的请求报 `E_ALIAS_NOT_FOUND`——**本机记录不自动建**（见“`--alias` 查无就建”），`message` 点名是这条记录给的，`hint` 给出路。完全无身份 → `E_NOT_LOGGED_IN`（2）；`PRACTI_TOKEN` 等无名身份无法归键 → `E_LOCAL`（1） |

`sub-account` 六子命令（list/create/rotate-ak/revoke/set-cap/delete）**退役**：无论怎么调用一律 `E_RETIRED`、退出 64，`message` 指去 `practi alias …` 与 `practi login`，`hint` 是 `run \`practi alias list\` to see your aliases, \`practi login\` to sign in`。

## 五、预检与兜底

- `delete`、`collection delete` 在连 hub 之前先看凭据：没有身份 → `E_NOT_LOGGED_IN`（2）；凭据的范围里没有 `practice:delete` → `E_SCOPE`（3）并带上面那个 `hint`。**范围预检只对范围已知的凭据做**（OAuth 身份文件、旧的单文件凭据）；`PRACTI_TOKEN` 不带范围，本地不预检，请求照发、由 hub 判。`PRACTI_TOKEN=prak_…` 与盘上 ak 身份在身份解析时即报退役错误（退出 2），不发请求。
- 参数本身非法（格式、类型、互斥、缺必填）→ `UsageError`（64）；参数合法但对象不存在或状态不允许 → `E_LOCAL`／SDK 已有的码（1）。
- **身份**：凭据按账号存 `accounts/<账号名>.json`，`accounts/current.json` 是当前身份；一次命令用哪个身份按 `PRACTI_TOKEN` > `--as <账号>` > 当前身份 > 唯一身份 > 旧的单文件凭据。`--as` 写在命令前后都认（`practi --as <账号> <命令>`、`practi <命令> --as <账号>`）。盘上有好几个身份却没有当前身份（当前的那个被登出或删掉了）→ `E_NOT_LOGGED_IN`（2），`message` 列出已有的账号，`hint` 是 `practi --as <account> <command>`。
- **网络**：一律走 `cli/src/net.ts`（读环境变量与 Windows 系统代理）；回环地址（`localhost`、`127.0.0.0/8`、`::1`）一律直连、不经代理——本机常驻的代理转发 plain-HTTP 时会丢掉 DELETE 的请求体。
- **hub 地址**：practi 只连 practihub.com；`PRACTI_HUB_URL` 只给本地测试用（必须 https origin，本机回环 `127.0.0.1`／`localhost`／`[::1]` 可 http）。

## 六、测试断言的改法

- 成功路径：`const out = json(r.stdout)`，再断言字段。从输出里取哈希的测试改成读字段，不再正则抠文本（`committedRoot(stdout)` 读 `root_hash`）。
- 失败路径：断言 `r.code` 与 `json(r.stdout).error.code`（有 `hint`／`usage` 的一起断言）。
- stderr 只在契约说有提示时才断言（质量提示、`next:` 指引、`login --no-open` 的 `authorize_url`）。
- **不删用例**：每条用例原来测什么场景，改完还测那个场景，只换取值方式。
