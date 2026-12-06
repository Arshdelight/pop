import { hint, printJson } from '../cli/output.js';
import { hubUrl } from '../cli/hub.js';

/**
 * practi remote（退役存根）：practi 只连 practihub，地址不再可配置——`remote set/remove`
 * 不再改任何东西（practi.json 里的 remote 键读时丢弃）。本地测试用 PRACTI_HUB_URL。
 * 存根不看参数：老脚本 `practi remote set <url>` 软着陆（退出 0），但连哪里不变。
 */
export function runRemote(): number {
  hint('practi only connects to practihub — `remote` no longer configures anything. Local testing uses PRACTI_HUB_URL.');
  printJson({ deprecated: true, command: 'remote', hub: hubUrl(), use: 'PRACTI_HUB_URL' });
  return 0;
}
