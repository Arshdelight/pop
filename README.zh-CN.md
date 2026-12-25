# POP——实践协议（Protocol of Practice）

<a href="README.md">English</a> | <b>中文</b>

一套把实践知识——"怎么做一件事"——定义为开放数据的协议：可发布、可链接、可验证、可组合。

**兼容 skill 生态**：每份 POP 文档都读作一个 skill——action 是原子技能，practice 是组合技能（组合技能的技能）。skill 可**无损映射为**文档（`name`/`description`/正文 → `name`/`description`/`content`，文件 → `attachments`），换来可验证的身份、链接与组合能力。反方向是**投影**：文档的数据流接线与 op 组合在 skill 侧没有序列化形式——把文档读作 skill 得到的是它的一个视图，而非无损编码。该映射是身份定义、不是导入通道：工具只回放导出物，外来 skill 靠重新撰写进入 POP。

**协议本体：[`pop-spec.md`](pop-spec.md)**——唯一规范性定义，版本 3.1.0。spec 只管协议本身；其余一切都在本仓库。

## 图解 POP

一份 POP 就是一个 JSON 树。叶子是**动作**——原子步骤；其余是**实践**——组合节点。两类节点的全部字段：

<img src="figures/node-model.zh.svg" width="560" alt="POP 节点模型：动作节点与实践节点的全部字段">

组合是子节点上的算子——`op` ∈ {`seq`, `par`, `choice`, `loop`, `set`}。"泡茶"就是三个动作的 `seq`：

<img src="figures/tea-tree.zh.svg" width="520" alt="一个实践组合三个动作">

实践可以嵌套实践——"泡奶茶"把"泡茶"整个当作其中一步：

<img src="figures/tea-nested.zh.svg" width="620" alt="实践嵌套实践，嵌套的实践带着自己的步骤">

节点没有 id：节点唯一的地址是它的内容哈希，根哈希是整棵树的 Merkle 根——哈希相同即内容相同，后代也包括在内（spec §3）：

<img src="figures/merkle.zh.svg" width="520" alt="每个节点按内容哈希寻址，根哈希覆盖整棵树">

## 快速开始

```bash
npm install -g @arshdelight/practi
practi new make-tea --from tea.json   # 用上面的树（存成 tea.json）起一份工作稿
practi lint make-tea                   # 上传前自检
practi push make-tea                   # 发到 practihub 成一篇新实践——不公开，直到你发布它
```

Agent-first：把 [use-practi skill](skills/use-practi/SKILL.md) 交给你的 AI agent——`practi skill install` 会把它装到 agent 能看到的地方（默认 `~/.agents/skills`），之后的每一次记录 / 检索 / 复盘都由 skill 引导完成。

## 仓库内容

```
pop-spec.md              协议规范
sdk/                     @arshdelight/pop-sdk——官方 SDK + 一致性测试套件
cli/                     practi——`practi` 命令行：practihub 客户端 + POP 编辑器（基于 SDK）
skills/                  可安装的 agent skill（use-practi）
examples/                种子文档
```

**协议只是一套约定**：写实践不需要任何代码——实践就是一份 JSON 文档，起步零哈希。官方 SDK 实现 spec；任何其它实现方——hub、桌面应用、第三方工具——可以基于 SDK，也可以只依 spec 构建。spec 是唯一规范性定义。

## sdk/ — @arshdelight/pop-sdk

解析、哈希、校验与聚合（文档导入、内容寻址存储、聚合视图）的 spec 验证实现。其测试套件兼任一致性 harness：

1. 逐字节复验 Appendix A 测试向量（哈希硬编码在套件中，由 `sdk/scripts/vectors.ts` 再生成）
2. 验证 spec 自洽：导出/导入往返、校验不变式、聚合语义

一方工具（`cli/`）依赖它；正确性由 spec 与向量测试锁死——spec 保持规范地位，不被实现漂移架空。

```bash
npm run build -w @arshdelight/pop-sdk   # dist/——以 @arshdelight/pop-sdk 可导入
npm test -w @arshdelight/pop-sdk        # vitest（含 Appendix A 向量复验）
```

## cli/ — practi（`practi` 命令）

**practihub 的客户端，也是 POP 的编辑器。** 实践只住在 hub 上的 `<owner>/<name>`——版本、分支、附件都在那里。practi 在本机只留**工作稿**：一份明文 JSON 文档，起稿或拉下来、用什么都行地改、自检、推回去（放在配置家 `~/.practi/drafts/`，不进你的项目目录）。

```bash
npm install -g @arshdelight/practi

practi lint tea.json          # 手写的文档？先单独检这个文件——只读，不建稿
practi new tea               # 起一份工作稿——不出本机
practi pull liz/tea          # 或把 hub 上的一份 POP 拉成工作稿：支头、某一版（--rev v3）、任意节点的哈希
… 改这个文件 …               # 任何编辑器；agent 直接写它拿到的那个文件
practi lint tea              # 上传前自检：E_ 挡、W_ 提示、两张派生清单
practi push tea              # 新实践（私有），或给拉来改的那篇追一版
```

每条命令在 stdout 上恰好输出**一个 JSON 值**——失败也是，形如 `{ "error": { "code", "status"?, "message", "hint"?, … } }`，`hint` 是下一条该执行的命令（hub 自己给了提示的原样带出）。退出码是 0 / 1 / 2 / 3 / 64。逐命令的输出形状、退出码与错误码以 [`docs/output-contract.md`](docs/output-contract.md) 为准。

从源码运行：

```bash
npm run build -w @arshdelight/practi
npm link -w @arshdelight/practi   # 全局安装 `practi` 命令
```

两个包同仓为 npm workspace（根目录 `npm install` 即本地互链）。完整命令参考见 [cli/README.md](cli/README.md)；面向 agent 的操作指引见 [use-practi skill](skills/use-practi/SKILL.md)。

## 仓库语义（面向托管 hub）

协议只定义文档；若存在托管 hub，由它决定谁拥有文档、存活多久。spec §9.1 记录了 hub 应实现的仓库层契约：实践实例=单 owner 仓库，演进是一条提交链（`{ seq, root_hash, parent_hash?, message?, created_at }`）、分支是指向链的指针；一个哈希一份（内容寻址去重）；`{ hash }` ChildRef 在存储时解析（绝不存第二份）；`refines` 边是实例元数据并带反向索引；留存按链可达性——删除实例回收仅它引用的内容，与其它实例共享的内容幸存。

## 演进

自 1.0.0 起语义化版本：演进尽量只加可选字段（既有身份永不漂移）；破坏性变更升主版本。每次变更遵循：**更新 spec（附新测试向量）→ 一致性通过 → 同步实现方**。

## 版本历史

- **3.1.0**（2026-12-25）——§2.3：文档**根**上新增可选 `wip` 字段，作者用它声明这篇实践是还没写完的**半成品**。只允许字面量 `true`——没有 `false`：缺省即「就所写内容而言已完成」，其余任何值都是 `E_SCHEMA`（§6），工具不可能把它写掉还分叉哈希。action 上或非根 practice 上带 `wip` 是 `E_SCHEMA`（§2.3）——它描述的是整篇实践，已写下的步骤都是真实步骤。字段参与哈希（§3.2）——写完即新版本，去掉标记再推一版。hub 照常存储与伺服带 `wip` 的文档（§9.1），但应让它避开检索、订阅流、推荐这些读者找实践来跟做的发现面。从不带 `wip` 的文档哈希与从前完全一致；带了的文档会被 3.0.0 及更早的实现拒收（`E_SCHEMA`，§8），等它们升级。
- **3.0.0**（2026-12-18）——§1 规则 5 改写：文档仍不带历史，但节点可以带 **origin**（`origin`，§2.1/§2.3）——本内容改写自哪些节点的哈希。`origin` 是 `string[]`（≥1），参与哈希（§3.2，元素排序——集合语义），只做格式校验、从不做存在性校验（§6），传输层也从不把它当引用（§9）。节点的原样副本就是那个节点（同哈希），不写 origin；origin 只属于改写过的内容（§2.1）。§3.2 定义带 origin 节点的 **stripped hash**（去 origin 重算的哈希）；§9.1 建议 hub 索引谱系边、按双哈希寻址带 origin 的节点，并新增信任层声明（签名与时间戳永不进文档）。§7：两张派生表「外部输入／最终产出」改为**相对选择**（规范性）——读根之下有选择节点时，两张表只沿被选分支计算，路径上有选择未定就不呈现；另加一条非规范的接口兼容判定（同一份选择下推导集相等 ⇒ 可替换）。从不带 `origin` 的文档哈希与从前完全一致；带了的文档会被 2.2.0 及更早的实现拒收（`E_SCHEMA`，§8），等它们升级。
- **2.2.0**（2026-11-24）——§2：每个节点（action 与 practice）新增可选的 `notice` 字段，承载注意事项与踩坑，与操作说明分开。参与哈希；纯空白 ≡ 缺省（附录 A9）。§7：实践的「外部输入」与「最终输出」由声明的流与 flow 边派生——渲染方作为「需要准备 / 你会得到」两个列表呈现，作者无需在正文里复述。勘误：附录 A 里印出的 A8 哈希有一位数字写错（`…d6f4e…` 应为 `…d6f6e…`），测试套件里一直是对的。从未带 `notice` 的文档哈希不变；带了的文档需要 2.2.0 及以后的实现（更早的实现按 §8 拒收未知字段）。
- **2.1.0**（2026-10-19）——§9 传输契约按实例模型重写。认领时代的端点（`POST /pop`、`GET /pop/mine`、submit/unpublish/DELETE 及认领制搜索 scope）替换为实例/分支写契约：写入门 `POST /instances/:owner/:name/branches/:branch/revisions`（幂等存储+快进追加提交，一次调用）、分支链读取、绑头快进。§9.1 更名「仓库语义」：实例=单 owner 仓库独占一条提交链，留存按链可达性（取代声明表引用计数），§1 的「referencing is claiming」相应改写——留存是仓库层策略，与文档无关。无文档格式变更：哈希、§1–§8 与附录 A 不受影响。
- **2.0.0**（2026-10-19）——**破坏性**：`revisions` 字段（全部节点）与 `refines` 字段（practice）从文档模型移除。文档自此是纯内容快照；历史归仓库层（§9.1）：实例的提交链 `{ seq, root_hash, parent_hash?, message?, created_at }`，refines（改进关系）变为实例元数据——fork 边指向被改进实践的根哈希。携带被删字段的文档按 §8 拒绝（`E_SCHEMA`）——用 `practi fix` 剥除。从未带过这两个字段的文档在 v1/v2 下哈希一致；剥除后产生新哈希（旧哈希仍是旧内容的有效地址）。测试向量（附录 A）不变——没有任何向量用到被删字段。
- **1.1.0**（2026-09-03）——§5.1：行内媒体引用只对节点的附件列表解析；`![caption](https://…)` 外部 URL 目标不再是合法语法（`E_MEDIA_REF`）。外部字节可变、不可审计——审过的链接不会一直是审过的状态。`content` 里的普通 markdown 链接与附件指针可选的 `url` 抓取提示（§5）不变。从未用过外部媒体引用的文档不受影响；哈希不变。
- **1.0.2**（2026-08-27）——§9 不再点名具体认证机制：认证方式及其 scope 一律是 hub 策略。§6 澄清资源守卫（嵌套深度、载荷大小）是实现策略——以 `E_SCHEMA` 拒绝，绝不静默丢弃内容。无格式变更；哈希不受影响。
- **1.0.1**（2026-08-25）——校验澄清（§5.1）：行内代码块是代码，永不扫描其中的媒体语法（围栏代码块此前已是）。无格式变更；哈希不受影响。
- **1.0.0**（2026-08-22）——首发。节点不携带 id：内容哈希是唯一地址，根哈希是整棵树的 Merkle 根（同哈希 ⇒ 同内容，含全部后代）。子节点可内联，也可用 `{ hash }` 引用——身份上可互换。附件是内容寻址 blob，可带外部 url。
