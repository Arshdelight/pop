import fs from 'node:fs';
import { authedRequest, grantedScopes } from '../client.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { UsageError, hubFailure } from '../cli/errors.js';

export interface ApiOpts {
  dataDir?: string;
  positional: string[];
  /** -f/--field 键=值，可多次 */
  field?: string[];
  /** -H/--header 名:值，可多次 */
  header?: string[];
  /** --input <文件|->：请求体从文件或标准输入读，字节原样发 */
  input?: string;
}

const API_USAGE = 'api [GET|POST|PUT|PATCH|DELETE|HEAD] <path> [-f key=value] [-H name:value] [--input <file|->]';

/** 六个允许的方法（不分大小写）——第一个位置参数是其中之一就当方法，否则当路径 */
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

/**
 * Git Bash／Cygwin 会把以 / 开头的参数改写成“安装根 + 原路径”：实测 `/api/v1/x` 到了 practi 手里是
 * `C:/Program Files/Git/api/v1/x`（带 ? 的查询串不改）。形状很明确——盘符开头，中间是安装根（Git 装在
 * 盘符根目录时没有这一段），后面是 hub 的接口前缀——认出来就还原成调用方敲的路径。不叫人设
 * MSYS_NO_PATHCONV：那个会把 `--input /tmp/…` 这种本来被改对的文件参数一并弄坏。不是这个形状返回 null。
 */
function gitBashRewrittenPath(p: string): string | null {
  const m = /^[A-Za-z]:\/(?:.*?\/)?(api\/v\d+\/.+)$/.exec(p);
  return m === null ? null : `/${m[1]}`;
}

/** -f 的值解析：true/false/null 字面量、数字 → 对应类型（超出安全整数的不转，免得丢精度）；
 *  {…} […] "…" 开头按 JSON（解析失败报用法错）——想发一个长得像数字的字符串就写 -f phone="13800000000"；
 *  其余一律当字符串 */
function parseFieldValue(key: string, raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : raw;
  }
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
  if (/^[{["]/.test(raw)) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new UsageError(`--field ${key}=${raw} looks like JSON but does not parse`, API_USAGE);
    }
  }
  return raw;
}

/** 查询串里的值：字符串原样，其余按 JSON 字面量（true→"true"、null→"null"、对象→JSON 文本） */
function queryValue(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** -H 的解析：名:值按第一个冒号拆；authorization 与 host 不许覆盖（令牌只发给 hub） */
function parseHeader(raw: string, into: Record<string, string>): void {
  const i = raw.indexOf(':');
  const name = i === -1 ? '' : raw.slice(0, i).trim();
  const value = i === -1 ? '' : raw.slice(i + 1).trim();
  const lower = name.toLowerCase();
  if (name === '') {
    throw new UsageError(`--header expects "name:value", got "${raw}"`, API_USAGE);
  }
  if (lower === 'authorization' || lower === 'host') {
    throw new UsageError(`--header cannot override ${lower} — the credential is attached by practi`, API_USAGE);
  }
  into[name] = value;
}

/** --input 的请求体：`-` 读标准输入，其余读文件字节原样 */
async function readInputBody(spec: string): Promise<Buffer> {
  if (spec === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
  try {
    return fs.readFileSync(spec);
  } catch (e) {
    throw new UsageError(`--input file cannot be read: ${(e as Error).message}`, API_USAGE);
  }
}

/**
 * practi api：调 hub 的任意接口。2xx 应答体**逐字节**原样输出（输出契约之外唯一的字节
 * 原样出口，空应答体什么都不写）；非 2xx 走全仓统一错误出口（hubFailure）。
 * 身份解析与续签走 authedRequest（PRACTI_TOKEN、--as、当前身份都认）。
 */
export async function runApi(opts: ApiOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const fields = opts.field ?? [];
  const headerArgs = opts.header ?? [];

  // -f 与 --input 互斥：一个攒 JSON，一个字节原样
  if (opts.input !== undefined && fields.length > 0) {
    throw new UsageError('--field/-f and --input are mutually exclusive', API_USAGE);
  }

  // 方法与路径：第一个位置参数是六个方法词之一就当方法（不分大小写），否则当路径
  const [first, second, ...extra] = opts.positional;
  let method = 'GET';
  let requestPath = first;
  if (first !== undefined && METHODS.has(first.toLowerCase())) {
    method = first.toUpperCase();
    requestPath = second;
  }
  if (extra.length > 0) {
    throw new UsageError('too many arguments — one optional method and one path', API_USAGE);
  }
  if (requestPath === undefined || requestPath === '') {
    throw new UsageError('give the hub path to call — it must start with "/"', API_USAGE);
  }
  // 令牌只能发给 hub：完整网址一律拒（避免被引去别的主机）
  if (/^https?:\/\//i.test(requestPath)) {
    throw new UsageError(
      `${requestPath} must start with "/" — practi api only talks to the hub (${hubUrl()}); full URLs are rejected`,
      API_USAGE,
    );
  }
  if (!requestPath.startsWith('/')) {
    const restored = gitBashRewrittenPath(requestPath);
    if (restored === null) {
      throw new UsageError(`${requestPath} must start with "/"`, API_USAGE);
    }
    requestPath = restored;
  }

  // -f：GET/HEAD 进查询串，其余方法进 JSON 请求体
  const query = new URLSearchParams();
  const jsonBody: Record<string, unknown> = {};
  for (const item of fields) {
    const eq = item.indexOf('=');
    const key = eq === -1 ? '' : item.slice(0, eq);
    const raw = eq === -1 ? '' : item.slice(eq + 1);
    if (key === '') {
      throw new UsageError(`--field expects "key=value", got "${item}"`, API_USAGE);
    }
    const value = parseFieldValue(key, raw);
    if (method === 'GET' || method === 'HEAD') query.append(key, queryValue(value));
    else jsonBody[key] = value;
  }
  let path = requestPath;
  if ([...query.keys()].length > 0) {
    path += `${requestPath.includes('?') ? '&' : '?'}${query.toString()}`;
  }

  // -H：原样带上（authorization/host 已在 parseHeader 拦下）
  const headers: Record<string, string> = {};
  for (const h of headerArgs) parseHeader(h, headers);

  // 请求体：--input 字节原样（缺 content-type 按 application/json）；-f 攒出的 JSON
  let body: Uint8Array | undefined;
  if (opts.input !== undefined) {
    body = await readInputBody(opts.input);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  } else if (method !== 'GET' && method !== 'HEAD' && Object.keys(jsonBody).length > 0) {
    body = Buffer.from(JSON.stringify(jsonBody), 'utf8');
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }

  const res = await authedRequest(dataDir, path, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  if (!res.ok) {
    // 非 2xx 统一错误出口：hub 的 code、status、message；401→2、403→3、其余 1
    const text = res.bytes.toString('utf8');
    throw await hubFailure(
      {
        status: res.status,
        json: async () => {
          try {
            return JSON.parse(text) as Record<string, unknown>;
          } catch {
            return {};
          }
        },
      },
      undefined,
      grantedScopes(dataDir),
    );
  }
  // 2xx：应答体逐字节原样（不包壳、不加换行；空体什么都不输出），退出码 0
  process.stdout.write(res.bytes);
  return 0;
}
