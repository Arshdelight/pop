import { computeStrippedHash } from './hash.js';
import type { PNode, PracticeNode } from './model.js';

/**
 * 记录质量体检 —— **非阻断**提示（W_*）。
 *
 * 与 §6 的 `E_*` 严格分开，这是本模块存在的全部理由：
 *  - `E_*` 是校验不变量，命中即**拒收**：节点落盘但不登记（`practi new` 退出 1）；
 *  - `W_*` 是写作质量提示，**永远不改变结果**：带 W_ 的文档与不带 W_ 的文档在
 *    存储、哈希、登记上完全一样，退出码不变。
 *
 * 规格把 W_* 定为 non-normative（pop-spec §6）：**码表是共享词汇，阈值是实现策略**
 * （与资源上限、blob 大小同级的实现自由度）。它只是把 SKILL.md 里原本只有人类可读
 * 的散文规则，变成机器也能给出的反馈——语料不该在「一句话」和「11 节点长文」之间
 * 随机漂移。
 */

export interface QualityWarning {
  /** `W_` 前缀的提示码（pop-spec §6 的非规范码表） */
  code: string;
  /** 触发提示的节点哈希 */
  hash: string;
  /** 该节点名（给人看） */
  name: string;
  message: string;
}

export interface QualityThresholds {
  /** action 的 content 去空白后短于此值，且没有 attachments → 过薄 */
  minContentChars: number;
  /** content 的**散文**字数超过此值 → 该拆的没拆（代码围栏里的内容不计入） */
  maxContentChars: number;
  /** practice 的子节点多于此值且全是 action → 该分组的没分组（`set` 与时间戳章节不算） */
  maxFlatChildren: number;
  /** 树深超过此值 → 阅读负担 */
  maxDepth: number;
}

/**
 * 阈值是实现策略（pop-spec §6），所以它们是在真实语料上校准过的，不是拍脑袋：
 * 一份 772 节点 / 113 棵扁平 practice 的语料里，扁平树的子节点数是 p50=5、p90=9、max=12。
 * 原来的「> 5」会命中 47% 的实践——那不是信号，是用户会学会无视的噪声；
 * 取 p90 边界（> 8，即 9 步以上才开始读得累）命中约 13%，是真正的离群值。
 */
export const DEFAULT_QUALITY_THRESHOLDS: QualityThresholds = {
  minContentChars: 40,
  maxContentChars: 2000,
  maxFlatChildren: 8,
  maxDepth: 6,
};

/**
 * 视频逐章导看的子节点名里带时间戳区间（`原视频 5:35–6:18`）——这类 practice 本来就
 * 该是扁平的：一集视频一个 practice，章节就是它的子节点。再嵌一层「组」只会把
 * 「第 7 集第 3 章」埋进无意义的中间节点，所以这是 W_FLAT_TREE 的**语义豁免**，
 * 与已存在的 `op === 'set'`（目录视图）豁免同源：判据是「扁平是不是本来正确的形状」，
 * 而不是数字大小。中英文破折号都认。
 */
const TIMESTAMP_CHAPTER_RE = /\d+:\d+\s*[–—-]\s*\d+:\d+/;

/**
 * 易变值启发式（W_METADATA_VOLATILE，POP 3.0.0；从紧——只报明显的，§6）：
 *  - 时间戳样：ISO 8601 日期/时刻字符串；10 位秒级或 13 位毫秒级的整数
 *  - 计数器样：键名本身在说它是个计数（count/total/views/…）且值是整数——裸整数
 *    可能是合法的版本号，不凭值猜，凭键名确认
 *  - 本地绝对路径：盘符开头，或 /home、/Users 这类常见系统目录开头
 * 码是共享词汇、模式是实现策略（pop-spec §6 同款先例），别的实现可以校准得更宽。
 */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const EPOCH_LIKE_RE = /^(?:\d{10}|\d{13})$/;
const LOCAL_PATH_RE = /^(?:[A-Za-z]:[\\/]|[\\/](?:home|Users|root|var|tmp|mnt|media|opt|srv)(?:[\\/]|$))/;
const COUNTER_KEY_RE = /count|counter|total|views|visits|hits|downloads|likes|stars|runs|uses/i;

function volatileMetadataKey(n: PNode): string | undefined {
  const md = n.metadata;
  if (md === undefined) return undefined;
  for (const [k, v] of Object.entries(md)) {
    if (typeof v === 'string' && (ISO_TIMESTAMP_RE.test(v) || LOCAL_PATH_RE.test(v))) return k;
    if (typeof v === 'number' && Number.isInteger(v) && (EPOCH_LIKE_RE.test(String(v)) || COUNTER_KEY_RE.test(k))) return k;
  }
  return undefined;
}

/** 行首的代码围栏（可带语言标注）；行内的 `` `x` `` 不算——它本来就是散文的一部分 */
const CODE_FENCE_RE = /^\s*(?:```|~~~)/;

/**
 * content 的散文字数：剥掉代码围栏内的内容后再去空白。
 *
 * 计入代码会让「贴了完整命令」这种好习惯反被惩罚——一条 2030 字的节点里可能有 1327 字
 * 是结构体定义与函数签名，那是**参考材料**，不是啰嗦。长度提示要拦的是「一个节点里
 * 粘了好几步」，而拆步与删代码是两回事。
 */
export function proseLength(content: string): number {
  const kept: string[] = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (CODE_FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join('\n').trim().length;
}

/** 无信息量的名字：占位词（可带序号），或纯数字/标点 */
const VAGUE_NAME_RE = /^(步骤|第\s*\d+\s*步|step|do|todo|处理|完成|其他|未命名|untitled|unnamed)\s*\d*$/i;
const PLACEHOLDER_ONLY_RE = /^[\d\s.、,，:：;；\-—_/\\|]+$/;

/**
 * content 的散文文本（剥掉代码围栏内的行）。W_SHOPPING_GAP 用：采购动词只认散文——
 * 脚本与命令里的 `purchase()`、`order #123` 不是读者的采购动作（与 proseLength 同一套
 * 剥法，但不做字数统计）。
 */
function proseTextOf(content: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (CODE_FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join('\n');
}

/**
 * 强采购动词（W_SHOPPING_GAP 的词表——码是共享词汇、词表是实现策略，§6 同款先例；从紧）：
 * 中文 下单/购买/订购/采购；英文 buy/purchase/order 的动词形。"in order to" 是连词不是
 * 采购动作，摘掉再匹配。宁漏勿噪：W_ 的误报代价是作者多看一眼，但"作者学会无视"的
 * 噪声会废掉整个码（maxFlatChildren 的前车之鉴）。
 */
const STRONG_PURCHASE_ZH_RE = /下单|购买|订购|采购/;
const STRONG_PURCHASE_EN_RE = /\b(?:buy|buying|purchas(?:e|es|ed|ing)|order|orders|ordering|ordered)\b/i;

function hasPurchaseVerb(text: string): boolean {
  if (STRONG_PURCHASE_ZH_RE.test(text)) return true;
  return STRONG_PURCHASE_EN_RE.test(text.replace(/in order to/gi, ' '));
}

function isVagueName(name: string): boolean {
  const n = name.trim();
  return n === '' || VAGUE_NAME_RE.test(n) || PLACEHOLDER_ONLY_RE.test(n);
}

/** 「这是一集视频的章节表」：过半子节点名带时间戳区间，扁平就是它正确的形状。 */
function isTimestampChapterList(n: PracticeNode, nodes: Map<string, PNode>): boolean {
  let timed = 0;
  for (const c of n.children) {
    const child = nodes.get(c.hash);
    if (child !== undefined && TIMESTAMP_CHAPTER_RE.test(child.name)) timed++;
  }
  return timed * 2 > n.children.length;
}

/**
 * 对若干棵子树做体检，返回全部 W_* 提示（可能为空）。纯函数、只读、确定性：
 * 同一输入两次调用结果完全一致（遍历序由 children 顺序固定，输出按 hash+code 排序）。
 *
 * 去重的粒度刻意分两种：
 *  - **节点级**提示（内容薄/内容长/无产出/名字含糊/扁平/缺描述）是节点自身的属性 →
 *    同一个节点被两棵树引用时只报一次；
 *  - **树级**提示（深度、同名）是「这棵树」的属性 → 每棵树各报各的，不去重。
 * 每次调用的根都是一份将要创建的文档，把两者混在一起会漏报。
 */
export function qualityWarnings(
  roots: readonly string[],
  nodes: Map<string, PNode>,
  overrides: Partial<QualityThresholds> = {},
): QualityWarning[] {
  const t: QualityThresholds = { ...DEFAULT_QUALITY_THRESHOLDS, ...overrides };
  const out: QualityWarning[] = [];
  const nodeSeen = new Set<string>();
  const pushNode = (w: QualityWarning): void => {
    const key = `${w.code}\u0000${w.hash}`;
    if (nodeSeen.has(key)) return;
    nodeSeen.add(key);
    out.push(w);
  };

  for (const root of roots) {
    // 本次子树的完整视图（每棵树都要走全，树级判断依赖它）
    const depth = new Map<string, number>();
    const byName = new Map<string, string[]>();
    const stack: [string, number][] = [[root, 0]];
    while (stack.length > 0) {
      const [h, d] = stack.pop()!;
      if (depth.has(h)) continue;
      depth.set(h, d);
      const n = nodes.get(h);
      if (n === undefined) continue;
      const list = byName.get(n.name) ?? [];
      list.push(h);
      byName.set(n.name, list);
      if (n.type === 'practice') for (const c of n.children) stack.push([c.hash, d + 1]);
    }

    // 树级：深度（报在根上，一次就够——逐节点报会把输出淹掉）
    const rootNode = nodes.get(root);
    let maxDepth = 0;
    for (const d of depth.values()) if (d > maxDepth) maxDepth = d;
    if (rootNode !== undefined && maxDepth > t.maxDepth) {
      out.push({
        code: 'W_DEEP_TREE',
        hash: root,
        name: rootNode.name,
        message: `this tree reaches depth ${maxDepth} (limit ${t.maxDepth}) — a deep tree is a reading burden; group steps into sub-practices`,
      });
    }

    // 树级：同名（同名节点会让 @label 导出退化成哈希 pin，也让阅读与引用都变含糊）
    for (const [name, hashes] of byName) {
      if (hashes.length > 1) {
        out.push({
          code: 'W_DUP_NAME',
          hash: hashes[0],
          name,
          message: `${hashes.length} nodes in this tree are named "${name}" — same-name nodes make "@name" export fall back to hash pins`,
        });
      }
    }

    // 节点级（同一节点被多棵树引用时只报一次 —— 这些是节点自身的属性）
    for (const [h, d] of depth) {
      const n = nodes.get(h);
      if (n === undefined) continue;
      if (n.type === 'action') {
        // 过薄与过长同族：都量 content，只是方向相反；都按散文字数（剥掉代码围栏）算。
        // 过薄把 notice 一并计入（2.2.0）：提醒与做法同是节点的可读内容——「怎么做」一句话、
        // 「别踩这个坑」一句话的步骤并不薄
        const len = n.content.trim().length + (n.notice ?? '').trim().length;
        const prose = proseLength(n.content);
        if (len < t.minContentChars && (n.attachments ?? []).length === 0) {
          pushNode({
            code: 'W_THIN_CONTENT',
            hash: h,
            name: n.name,
            message: `content (+notice) is ${len} char${len === 1 ? '' : 's'} (limit ${t.minContentChars}) and there are no attachments — nobody else can reproduce this from what is written`,
          });
        }
        if (prose > t.maxContentChars) {
          pushNode({
            code: 'W_CONTENT_LONG',
            hash: h,
            name: n.name,
            message: `${prose} chars of prose (limit ${t.maxContentChars}; code blocks excluded) — a step this long is usually several steps sharing one node; split it into child steps rather than trimming it`,
          });
        }
        if ((n.outputs ?? []).length === 0) {
          pushNode({
            code: 'W_NO_VERIFY',
            hash: h,
            name: n.name,
            message: 'no outputs declared — a step with no acceptance criteria cannot be verified',
          });
        }
        // W_SHOPPING_GAP（2026-12-19 圆桌会定案）：买发生了、购物清单为空。步骤让读者去买/
        // 下单，inputs 却没有任何一行是他要去 get 的东西——实物全被内部清单产物挡在购物清单
        // 外（装机方案 10/10 篇的病灶）。纯词汇＋结构检查、零语义判定；散文剥围栏、不含
        // notice（"别急着下单"是在防误操作）。自检是主防线，这里是兜底（SKILL.md 第 8 步）。
        if ((n.inputs ?? []).every((i) => i.from !== undefined) && hasPurchaseVerb(`${n.name}\n${proseTextOf(n.content)}`)) {
          pushNode({
            code: 'W_SHOPPING_GAP',
            hash: h,
            name: n.name,
            message: 'this step has the reader buy, order or sign up, yet none of its inputs is something the reader has to get — name each thing on the step where they first get it; a list an earlier step worked out is that step\'s output, the items it names are the inputs',
          });
        }
      } else {
        // set 是目录视图：一集一个条目本来就该多子节点，不是「该分组的没分组」
        if (n.op !== 'set' && n.children.length > t.maxFlatChildren
          && n.children.every(c => nodes.get(c.hash)?.type === 'action')
          && !isTimestampChapterList(n, nodes)) {
          pushNode({
            code: 'W_FLAT_TREE',
            hash: h,
            name: n.name,
            message: `${n.children.length} child steps, none of them grouped (limit ${t.maxFlatChildren}) — group related steps into sub-practices`,
          });
        }
        if (d === 0 && (n.description === undefined || n.description.trim() === '')) {
          pushNode({
            code: 'W_DESC_MISSING',
            hash: h,
            name: n.name,
            message: 'practice root without a description — the description is what search matches on first, so this is the hardest node to find again',
          });
        }
      }
      if (isVagueName(n.name)) {
        pushNode({
          code: 'W_VAGUE_NAME',
          hash: h,
          name: n.name,
          message: 'this name carries no information — name it after what it actually does',
        });
      }
      // W_ORIGIN_REDUNDANT（POP 3.0.0）：stripped hash 命中 origin 里某个元素——内容未改，
      // 无效声明。原样副本就是父节点本身（同哈希），应去掉 origin 让它「是」那个节点（§1 规则 5）
      if (n.origin !== undefined && n.origin.length > 0) {
        const stripped = computeStrippedHash(n);
        if (n.origin.includes(stripped)) {
          pushNode({
            code: 'W_ORIGIN_REDUNDANT',
            hash: h,
            name: n.name,
            message: 'origin names a node byte-identical to this one (the stripped hash matches an origin element) — a verbatim copy should drop the origin and simply be the parent node',
          });
        }
      }
      // W_METADATA_VOLATILE（POP 3.0.0）：metadata 的每个值都是身份的一部分，易变数据会
      // 每次写入都搅动哈希（§2.1）；启发式从紧，只报明显的（见上方正则的注释）
      const volKey = volatileMetadataKey(n);
      if (volKey !== undefined) {
        pushNode({
          code: 'W_METADATA_VOLATILE',
          hash: h,
          name: n.name,
          message: `metadata["${volKey}"] looks volatile (a timestamp, a counter, or a local path) — every metadata value is part of identity and will churn the hash on each write`,
        });
      }
    }
  }

  // 稳定序：节点分组（hash 升序），组内按码
  out.sort((a, b) =>
    (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
    || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return out;
}
