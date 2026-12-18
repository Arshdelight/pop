/**
 * hub 实例地址的结构性解析（practi 1.0 第 2 步从 cmd/clone.ts 挪来——clone 退役，
 * 地址文法还在被 pull/show/log/push 等命令使用）：
 * `<owner>/<name>[@branch]`（分支段可选，缺省=实例默认支）；
 * 匿名实例只有三段一种写法 `anonymous/<name>/<seq>[@branch]`（序号纯数字）；
 * 只给 `<name>` = 自己名下的实例，owner 留空由登录账号补全（gh repo clone 同惯例）。
 * 带连字符的旧三段拼法已废（hub 404），这里不收。
 */

export interface ParsedCloneRef {
  owner?: string;
  name: string;
  /** 匿名三段地址的序号；实名两段没有 */
  seq?: number;
  branch?: string;
}

/**
 * 查询坐标的结构性解析（2026-12-14 命名放开，与 collection.ts parseHubRef 同口径）：
 * 名字字符集与长度由 hub 把关（查行前归一，查无 404）——这里只看结构。
 * 先拆 `@`：branch 段非空、不含 `/`、空白与 `@`（名字字符集不含 `@`，拆分无歧义）；
 * 余串按 `/` 切：1 段＝own（owner 由登录账号补全）、2 段＝owner/name、3 段且首段
 * anonymous、第三段纯数字＝匿名三段；每段非空、不含空白；其余 null。
 * 不再限字符集、不再限 20/40 长度——查无由 hub 的 404 接住（ADDRESS_GONE_HINT）。
 */
export function parseCloneRef(ref: string): ParsedCloneRef | null {
  const at = ref.indexOf('@');
  const main = at === -1 ? ref : ref.slice(0, at);
  const branch = at === -1 ? undefined : ref.slice(at + 1);
  if (branch !== undefined && (branch === '' || /[\s/@]/.test(branch))) return null;
  const parts = main.split('/');
  if (parts.length === 1) {
    return parts[0] !== '' && !/\s/.test(parts[0]) ? { name: parts[0], branch } : null;
  }
  if (parts.length === 2) {
    const [owner, name] = parts;
    return owner !== '' && name !== '' && !/\s/.test(owner) && !/\s/.test(name)
      ? { owner, name, branch }
      : null;
  }
  if (
    parts.length === 3 &&
    parts[0] === 'anonymous' &&
    parts[1] !== '' &&
    !/\s/.test(parts[1]) &&
    /^\d+$/.test(parts[2]!)
  ) {
    return { owner: 'anonymous', name: parts[1], seq: Number(parts[2]), branch };
  }
  return null;
}

/** 解析结果的显示串（= ref）：匿名 `anonymous/<name>/<seq>`、实名 `<owner>/<name>` */
export function cloneRefString(parsed: ParsedCloneRef): string {
  return parsed.seq !== undefined ? `anonymous/${parsed.name}/${parsed.seq}` : `${parsed.owner}/${parsed.name}`;
}
