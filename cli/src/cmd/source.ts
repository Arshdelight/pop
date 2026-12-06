import { fetchPopSource, HubApiError, normalizeHashRef } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';

export interface SourceOpts {
  dataDir?: string;
  positional: string[];
  json?: boolean;
}

const USAGE =
  'usage: practi source <hash> [--json]   (which practice first registered this content on the hub; full hash — bare 64-hex OK, prefixes are not)';

/**
 * practi source <hash>：按内容哈希查出处登记（GET /api/v1/pop/source/<hash>）。
 * source = 这份内容在 hub 上现存最早的公开（或匿名）登记所在的实践，与观察者无关；
 * null = hub 上没有公开登记。404 = 那份文档在 hub 上读不到。
 */
export async function runSource(opts: SourceOpts): Promise<number> {
  const hash = normalizeHashRef(opts.positional[0] ?? '');
  if (hash === null) {
    console.error(USAGE);
    return 1;
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  let body: { hash: string; source: { ref: string; owner: string; name: string; published_at: string | null } | null };
  try {
    body = await fetchPopSource(dataDir, remote, hash);
  } catch (e) {
    if (e instanceof HubApiError && e.status === 404) {
      console.error('error: document not found or not readable');
      return 1;
    }
    throw e;
  }
  if (opts.json === true) {
    console.log(JSON.stringify(body, null, 2));
    return 0;
  }
  if (body.source === null) {
    console.log('no public registration on the hub');
    return 0;
  }
  const day = body.source.published_at !== null && !Number.isNaN(Date.parse(body.source.published_at))
    ? `  published ${body.source.published_at.slice(0, 10)}`
    : '';
  console.log(`source:  ${body.source.owner}/${body.source.name}  (${body.source.ref})${day}`);
  return 0;
}
