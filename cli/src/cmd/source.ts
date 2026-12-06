import { fetchPopSource, normalizeHashRef } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

export interface SourceOpts {
  dataDir?: string;
  positional: string[];
  json?: boolean;
}

const SOURCE_USAGE = 'source <hash> [--json]';

/**
 * practi source <hash>：按内容哈希查出处登记（GET /api/v1/pop/source/<hash>）。
 * source = 这份内容在 hub 上现存最早的公开（或匿名）登记所在的实践，与观察者无关；
 * null = hub 上没有公开登记。404 = 那份文档在 hub 上读不到（统一 hub 错误出口）。
 * 输出 = hub 应答原样（--json 开关留着，传不传都一样）；失败一律 throw。
 */
export async function runSource(opts: SourceOpts): Promise<number> {
  const hash = normalizeHashRef(opts.positional[0] ?? '');
  if (hash === null) {
    throw new UsageError('source takes a full content hash — sha256:-prefixed or bare 64-hex OK, short prefixes are not', SOURCE_USAGE);
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const body = await fetchPopSource(dataDir, remote, hash);
  printJson(body);
  return 0;
}
