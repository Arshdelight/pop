import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { authedFetch, grantedScopes, normalizeHashRef, readFetch, readFailure } from '../client.js';
import { CliError, EXIT, UsageError, hubFailure } from '../cli/errors.js';
import { printJson } from '../cli/output.js';

/**
 * practi outcome（照做结果，2026-12-25 定案改名）：set / unset / list。数据真相在
 * hub（/api/v1/pop/{hash}/outcomes… 四条路由），CLI 只把应答体原样搬到 stdout（契约第 3 节的
 * 形状，不改字段名、不挑字段）；用法问题在本地拦下（零请求、E_USAGE 64、带 usage），
 * 非 2xx 走统一出口——旧 hub（404 且应答解析不出 code、或 405）按 E_HUB_UNSUPPORTED 报。
 * `<hash>` 是完整节点哈希：sha256: 前缀可省；发给 hub 时一律补上小写前缀——hub 端点只认全形
 * （路径与 refs[].hash 同此，`normalizeHashRef`），应答里的 `hash` 也是全形。
 * `list <hash>` 匿名可发（readFetch），set / unset / list --mine 要登录（未登录零请求、退出 2）。
 */

export type OutcomeAction = 'set' | 'unset' | 'list';

export interface OutcomeOpts {
  dataDir?: string;
  action: OutcomeAction;
  /** 位置参数：set / unset 是 <hash>，list 是可选的 <hash>（与 --mine 互斥） */
  positional: string[];
  /** set：--state useful|not_useful（referencing 已废除，传了按非法取值拦下） */
  state?: string;
  /** set：--note（给作者的一句话，≤200 码点） */
  note?: string;
  /** set：--ref <hash>:<role>[:"<text>"]（可重复，≤8） */
  refs?: string[];
  /** list：--page <n>（正整数；缺省不发这个参数） */
  page?: string;
  /** list：--mine（列出自己的照做结果，要登录） */
  mine?: boolean;
}

const SET_USAGE = 'outcome set <hash> --state useful|not_useful [--note "<text>"] [--ref <hash>:<role>[:"<text>"]]…';
const UNSET_USAGE = 'outcome unset <hash>';
const LIST_USAGE = 'outcome list <hash> [--page <n>]   |   outcome list --mine [--page <n>]';

const USAGES: Record<OutcomeAction, string> = { set: SET_USAGE, unset: UNSET_USAGE, list: LIST_USAGE };

const OUTCOME_STATES = ['useful', 'not_useful'] as const;
const OUTCOME_ROLES = ['replacement', 'blocker', 'source', 'context'] as const;

/** 旧 hub（没有照做结果路由）的统一口径。不写版本号：CLI 发到 npm 后改不了，hub 何时部署未定 */
const UNSUPPORTED_MESSAGE = 'this hub does not have outcomes yet — nothing was reported; wait for the hub to upgrade';

/** 根带 wip 的实践（作者标明未完成）收不到照做结果（hub 409 E_OUTCOME_WIP）：把事实与出路说清 */
const WIP_HINT = '这篇实践标为未完成，做完之前不能报告照做结果';

/** 完整节点哈希：sha256: 前缀可省，收成带前缀的小写全形（hub 端点只认这个）；不是 → null */
function fullHash(raw: string): string | null {
  return normalizeHashRef(raw);
}

/** 路径段：哈希带冒号，照其余直连端点的写法做 URL 编码 */
const inPath = (hash: string): string => encodeURIComponent(hash);

/** 引用一条（契约第 6 节的切法）：去掉可选的 sha256:，第一个冒号前是哈希（须 64 位），
 *  其后到第二个冒号是 role，其余是描述（可含冒号）。哈希不是 64 位或 role 不在四值都算文法错。
 *  描述的规矩同 --note：冒号后面没写就是没有描述；超 200 码点本地拦下。 */
function parseRef(raw: string, usage: string): { hash: string; role: string; note?: string } {
  const head = raw.replace(/^sha256:/i, '');
  const first = head.indexOf(':');
  if (first <= 0) {
    throw new UsageError(`--ref expects <hash>:<role>[:<text>] — got "${raw}"`, usage);
  }
  const hash = normalizeHashRef(head.slice(0, first));
  const rest = head.slice(first + 1);
  const second = rest.indexOf(':');
  const role = second === -1 ? rest : rest.slice(0, second);
  if (hash === null || !(OUTCOME_ROLES as readonly string[]).includes(role)) {
    throw new UsageError(`--ref expects <hash>:<role>[:<text>] — got "${raw}"`, usage);
  }
  if (second === -1) return { hash, role };
  const text = rest.slice(second + 1);
  const points = [...text].length;
  if (points > 200) {
    throw new UsageError(`--ref description is limited to 200 characters — got ${points}`, usage);
  }
  return text.trim() === '' ? { hash, role } : { hash, role, note: text };
}

/** 别的子命令的选项（分发器对整组取并集解析，会原样收下）：落在本子命令里没有意义，本地拦下 */
function strayOption(opts: OutcomeOpts): string | null {
  const given: [string, boolean][] = [
    ['--state', opts.state !== undefined],
    ['--note', opts.note !== undefined],
    ['--ref', (opts.refs?.length ?? 0) > 0],
    ['--page', opts.page !== undefined],
    ['--mine', opts.mine === true],
  ];
  const own = opts.action === 'set' ? ['--state', '--note', '--ref'] : opts.action === 'list' ? ['--page', '--mine'] : [];
  return given.find(([name, is]) => is && !own.includes(name))?.[0] ?? null;
}

/** 旧 hub 识别 + 统一出口（带凭据的 PUT / DELETE / GET outcomes/mine 共用）：405、或 404 且
 *  应答解析不出 code → E_HUB_UNSUPPORTED（退出 1，零写入）；E_OUTCOME_WIP 带过渡态那句；
 *  其余非 2xx 照 hubFailure（401→2、403→3、其余 1；E_SCOPE 的重登 hint 照旧生成，
 *  E_OUTCOME_SELF 不给提示）。 */
async function authedOrFail(
  dataDir: string,
  res: Awaited<ReturnType<typeof authedFetch>>
): Promise<Record<string, unknown>> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const code = typeof body.code === 'string' && body.code !== '' ? body.code : null;
    if (res.status === 405 || (res.status === 404 && code === null)) {
      throw new CliError('E_HUB_UNSUPPORTED', UNSUPPORTED_MESSAGE, EXIT.FAILED, undefined, res.status);
    }
    throw await hubFailure(res, code === 'E_OUTCOME_WIP' ? WIP_HINT : undefined, grantedScopes(dataDir));
  }
  return res.json().catch(() => ({}));
}

/** list <hash>（readFetch）的同一出口；404 带 code 时交给 readFailure（匿名读到的 404 带“先登录”提示） */
function readOrFail(dataDir: string, res: Awaited<ReturnType<typeof readFetch>>, body: Record<string, unknown>): void {
  const code = typeof body.code === 'string' && body.code !== '' ? body.code : null;
  if (res.status === 405 || (res.status === 404 && code === null)) {
    throw new CliError('E_HUB_UNSUPPORTED', UNSUPPORTED_MESSAGE, EXIT.FAILED, undefined, res.status);
  }
  throw readFailure(res, body, grantedScopes(dataDir));
}

/** list 的 --page 预检：正整数（两个 list 形态共用）；缺省不发这个参数 */
function takePage(raw: string | undefined, usage: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`--page expects a positive integer — got "${raw}"`, usage);
  }
  return n;
}

export async function runOutcome(opts: OutcomeOpts): Promise<number> {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const usage = USAGES[opts.action];
  const stray = strayOption(opts);
  if (stray !== null) {
    throw new UsageError(`${stray} does not belong to outcome ${opts.action}`, usage);
  }

  if (opts.action === 'list') {
    const page = takePage(opts.page, usage);
    const qs = page !== undefined ? `?page=${page}` : '';
    if (opts.mine === true) {
      if (opts.positional.length > 0) {
        throw new UsageError('outcome list takes a node hash or --mine, not both', usage);
      }
      const res = await authedFetch(dataDir, `/api/v1/pop/outcomes/mine${qs}`);
      printJson(await authedOrFail(dataDir, res));
      return 0;
    }
    const hash = fullHash(opts.positional[0] ?? '');
    if (hash === null) {
      throw new UsageError(`outcome list takes a full node hash (sha256: + 64 hex) — got "${opts.positional[0] ?? ''}"`, usage);
    }
    const res = await readFetch(dataDir, hubUrl(), `/api/v1/pop/${inPath(hash)}/outcomes${qs}`);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) readOrFail(dataDir, res, body);
    printJson(body);
    return 0;
  }

  // set / unset：位置参数是一个完整节点哈希（个数由命令表的 positionals 拦）
  const hash = fullHash(opts.positional[0] ?? '');
  if (hash === null) {
    throw new UsageError(`outcome ${opts.action} takes a full node hash (sha256: + 64 hex) — got "${opts.positional[0] ?? ''}"`, usage);
  }

  if (opts.action === 'unset') {
    const res = await authedFetch(dataDir, `/api/v1/pop/${inPath(hash)}/outcomes/mine`, { method: 'DELETE' });
    printJson(await authedOrFail(dataDir, res));
    return 0;
  }

  // set 的本地预检（契约第 6 节；零请求）
  const state = opts.state;
  if (state === undefined || !(OUTCOME_STATES as readonly string[]).includes(state)) {
    throw new UsageError(
      state === 'referencing'
        ? '--state expects useful or not_useful — "referencing" was removed; those two are all that is left'
        : `--state expects useful or not_useful — got "${state ?? ''}"`,
      usage,
    );
  }
  let note: string | undefined;
  if (opts.note !== undefined) {
    if (opts.note.trim() === '') {
      throw new UsageError('--note must not be empty', usage);
    }
    const points = [...opts.note].length;
    if (points > 200) {
      throw new UsageError(`--note is limited to 200 characters — got ${points}`, usage);
    }
    note = opts.note;
  }
  const refs = (opts.refs ?? []).map((raw) => parseRef(raw, usage));
  if (refs.length > 8) {
    throw new UsageError(`--ref is limited to 8 — got ${refs.length}`, usage);
  }
  if (state === 'not_useful' && (note === undefined || refs.length === 0)) {
    throw new UsageError('not_useful needs a reason and at least one --ref: --note "<why it did not help>" --ref <hash>:<role>', usage);
  }
  // 没给的 note、refs 不进请求体（整体覆盖是 hub 的事）
  const body: Record<string, unknown> = {
    state,
    ...(note !== undefined ? { note } : {}),
    ...(refs.length > 0 ? { refs } : {}),
  };
  const res = await authedFetch(dataDir, `/api/v1/pop/${inPath(hash)}/outcomes/mine`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  printJson(await authedOrFail(dataDir, res));
  return 0;
}
