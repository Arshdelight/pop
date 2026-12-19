import { runSearchRemote } from './discover.js';

export interface SearchOpts {
  positional: string[]; // 查询词；多词 = AND（见 help），带引号可传整串
  limit: number;
  /** --node：改搜 hub 上公开可读的步骤（节点）行，不并入「我的」（见 runSearchNodes） */
  node?: boolean;
  dataDir?: string;
}

/**
 * practi search <q> [--limit N]／practi search --node <q…> [--limit N]（practi 1.0，
 * 规格 2.8）：只读 hub——不带 --node 搜实践（公开命中加我自己的），带 --node 搜 hub 上
 * 公开可读的步骤行。空查询 = 浏览最近更新的公开实践。输出与提示的实现都在 discover.ts
 * （发现面唯一实现，`practi ls` 的 hub 视角共用）。
 */
export async function runSearch(opts: SearchOpts): Promise<number> {
  return runSearchRemote(opts);
}
