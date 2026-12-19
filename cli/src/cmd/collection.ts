import {
  authedFetch,
  authedFetchSigned,
  type ApiReply,
  CollectionUnsupportedError,
  fetchAccountCollections,
  fetchCollection,
  fetchMyCollections,
  fetchMyUsername,
  grantedScopes,
  hubRefPath,
  HubApiError,
  requireIdentity,
  type CollectionItem,
  type CollectionListItem,
  type CollectionView,
} from '../client.js';
import { hasIdentity } from '../cli/identity.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';
import { CliError, EXIT, NotLoggedInError, UsageError, hubFailure, scopeHint } from '../cli/errors.js';
import { orgLandingHint } from '../cli/hub-hints.js';
import { hint, printJson } from '../cli/output.js';
import { resolveSigning, type Signing } from '../signature.js';
import { assertOrgLanding, resolveOrgLanding } from '../org.js';
// 改署名的本地预检用 SDK 的名字规则（与 alias 命令同源：@arshdelight/pop-sdk/names）
import { ACCOUNT_NAME_MAX, validateNameInput } from '@arshdelight/pop-sdk/names';

/**
 * practi collection：实践集（hub v0.2.32 起）的 CLI 面。实践集是登录者自建的有序清单，
 * 把自己的或他人的实践收藏进去（reference 直接指向原实践；fork/mirror 会先在收藏者名下
 * 建一份再指向那一份）。读走 GET（show 与 remove/move 的条目定位都要先读全视图），
 * 写走统一出口 writeCollection（非 2xx 按码换成 hint 抛 hubFailure）。地址 `[owner/]name`
 * （匿名实践集与匿名实践另有三段形 `anonymous/<名>/<序号>`）：只写名字 = 自己的，
 * owner 段经 /api/auth/me 补全；路径一律走 hubRefPath 拼接（实践集名可中文）。
 * 输出契约（4b-4）：成功时 stdout 恰一个 JSON 值——ls/show 是各自的映射形状，其余子命令
 * 是 hub 应答原样；remove 的后果提示进同一对象上的 warnings；失败一律 throw（统一错误
 * 出口），stderr 只留空态提示这类给人看的行。
 */

export type CollectionAction = 'ls' | 'new' | 'show' | 'set' | 'delete' | 'add' | 'remove' | 'move';

export interface CollectionOpts {
  dataDir?: string;
  action: CollectionAction;
  positional: string[];
  /** set：--name */
  name?: string;
  /** new / set：--description */
  description?: string;
  /** new / set：--public */
  public?: boolean;
  /** set：--private */
  private?: boolean;
  /** set：--anonymous */
  anonymous?: boolean;
  /** delete：--yes */
  yes?: boolean;
  /** delete：--dry-run（不连 hub，打印会删什么） */
  dryRun?: boolean;
  /** add：--fork */
  fork?: boolean;
  /** add：--mirror */
  mirror?: boolean;
  /** move：--to */
  to?: string;
  /** new / set / add：--alias（署名；new=创建落点，add=fork/镜像的落点须与实践集的
   *  署名一致，set=改署名，""＝回主名） */
  alias?: string;
  /** new：--org <组织名>（实践集建到组织名下，2026-12-16 组织席位）；与别名署名互斥——
   *  带 org 时请求不带 alias 键。其余子命令不认识这个旗标（解析袋共用，随 --alias 一致忽略） */
  org?: string;
}

const LS_USAGE = 'collection ls [<owner>] [--json]';
const NEW_USAGE = 'collection new <name> [--description <text>] [--public] [--alias <n>] [--org <org>]';
const SHOW_USAGE = 'collection show <[owner/]name> [--json]';
const SET_USAGE = 'collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous] [--alias <name|"">]';
const DELETE_USAGE = 'collection delete <[owner/]name> --yes';
const ADD_USAGE = 'collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror] [--alias <n>]';
const REMOVE_USAGE = 'collection remove <[owner/]collection> <[owner/]practice|#N>';
const MOVE_USAGE = 'collection move <[owner/]collection> <[owner/]practice|#N> --to <N>';

/** 改署名（collection set --alias）的非空值本地预检：与 alias 命令同源（SDK names，
 *  1-20 码点）；空串合法＝回主名。不合法 → UsageError 64 不发请求 */
function checkAliasValue(raw: string, usage: string): string {
  if (raw === '') return '';
  const v = validateNameInput(raw, { maxLength: ACCOUNT_NAME_MAX });
  if (!v.ok) {
    throw new UsageError(
      `--alias expects an alias name (Unicode letters, digits and combining marks, hyphens or underscores inside, up to ${ACCOUNT_NAME_MAX}) or "" for the main account name`,
      usage,
    );
  }
  return v.value;
}

/** fork/镜像收藏的显式 --alias 与实践集所在的署名空间不一致：本地拦下，不发任何写请求
 *  （E_ALIAS_MISMATCH、退出 1、无 status）。两条出路都给到：去掉 --alias 落进实践集的
 *  空间，或先把实践 fork 到想要的空间、再按引用收藏那份 fork */
function aliasMismatchError(given: string, address: string, spaceAlias: string, username: string): CliError {
  const shown = given === '' ? '""' : given;
  const spaceShown = spaceAlias === '' ? `the main account name (${username})` : spaceAlias;
  const spaceShort = spaceAlias === '' ? 'the main account name' : spaceAlias;
  const givenShort = given === '' ? 'the main account name' : given;
  return new CliError(
    'E_ALIAS_MISMATCH',
    `--alias ${shown}: does not match the signature of the collection — a fork collected into ${address} lands under ${spaceShown}; nothing was collected`,
    EXIT.FAILED,
    undefined,
    undefined,
    `drop --alias to land under ${spaceShort}; to put a fork under ${givenShort}, fork it first (\`practi fork <practice> --alias ${shown}\`) and collect that fork by reference`,
  );
}

/** 实践集与实践共用的地址：`<owner>/<name>`、匿名三段 `anonymous/<name>/<seq>`（序号纯数字），
 *  或只写 `<name>`（= 自己的）。实践集名可以是中文，字符规则由 hub 把关——这里只看结构 */
export function parseHubRef(ref: string): { owner?: string; name: string; seq?: number } | null {
  const parts = ref.split('/');
  if (parts.length === 1) return parts[0] !== '' ? { name: parts[0] } : null;
  if (parts.length === 2) {
    return parts[0] !== '' && parts[1] !== '' ? { owner: parts[0], name: parts[1] } : null;
  }
  if (parts.length === 3 && parts[0] === 'anonymous' && parts[1] !== '' && /^\d+$/.test(parts[2]!)) {
    return { owner: 'anonymous', name: parts[1], seq: Number(parts[2]) };
  }
  return null;
}

/** 解析结果的显示串（= ref）：匿名 `anonymous/<name>/<seq>`、实名 `<owner>/<name>` */
function hubRefString(parsed: { owner?: string; name: string; seq?: number }): string {
  return parsed.seq !== undefined ? `anonymous/${parsed.name}/${parsed.seq}` : `${parsed.owner}/${parsed.name}`;
}

/** 实践集地址（owner 补全后的全形）：address = ref（匿名 `anonymous/<名>/<序号>`、实名
 *  `owner/name`），请求路径与提示共用 */
interface CollectionAddress {
  owner: string;
  name: string;
  seq?: number;
  address: string;
}

/** 地址格式不对抛 UsageError（usage 指回所在子命令）；owner 段缺省经 /api/auth/me 补全 */
async function collectionAddress(dataDir: string, remote: string, ref: string, usage: string): Promise<CollectionAddress> {
  const parsed = parseHubRef(ref);
  if (parsed === null) {
    throw new UsageError('not a collection address — `practi collection <sub> <[owner/]name>`', usage);
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  return { owner, name: parsed.name, seq: parsed.seq, address: hubRefString({ ...parsed, owner }) };
}

interface LoadedCollection extends CollectionAddress {
  view: CollectionView;
}

/** 读一个实践集的全视图（show 与 remove/move 的条目定位都要先读）。旧 hub 没有这个接口
 *  的提示换成专文（仍是 E_HUB_UNSUPPORTED）；hub 的 404（别人的私密与不存在同一码）把能
 *  照着做的提示带上（hint），message 保持 hub 的口径；其余错误原样上抛，交给统一错误出口 */
async function loadCollection(dataDir: string, remote: string, ref: string, usage: string): Promise<LoadedCollection> {
  const addr = await collectionAddress(dataDir, remote, ref, usage);
  try {
    const view = await fetchCollection(dataDir, remote, addr.owner, addr.name, addr.seq);
    return { ...addr, view };
  } catch (e) {
    if (e instanceof CollectionUnsupportedError) {
      throw new CliError(e.code, 'this hub cannot read collections yet — it needs practihub v0.2.33 or later', e.exitCode);
    }
    if (e instanceof HubApiError && e.code === 'E_COLLECTION_NOT_FOUND') {
      throw new CliError(
        e.code,
        e.message,
        e.exitCode,
        undefined,
        e.status,
        `collection not found — ${addr.address} does not exist or is not visible to you`,
      );
    }
    throw e;
  }
}

/** 写请求的上下文：各错误码的提示里要引用的名字（都来自命令行原样） */
interface WriteContext {
  /** new/set：要建／改成的实践集名 */
  name?: string;
  /** add：命令里给的实践原样与其解析结果（E_INSTANCE_NOT_FOUND 的两种提示要用） */
  practice?: string;
  practiceRef?: { owner?: string; name: string };
  /** 实践集地址 owner/name */
  address?: string;
  /** new：带 --org 的创建请求（组织语境的失败码给专项 hint） */
  org?: string;
}

/** hub 的 E_ 码 → 能照着做的提示（进 error.hint）；没有专项提示的返回 null，交给
 *  hubFailure 按契约给 message（403 E_SCOPE 时再补重登命令） */
function writeErrorHint(status: number, body: Record<string, unknown>, ctx: WriteContext): string | null {
  const code = typeof body.code === 'string' ? body.code : '';
  switch (code) {
    case 'E_COLLECTION_DUPLICATE':
      return `you already have a collection named "${ctx.name ?? ''}"`;
    case 'E_COLLECTION_QUOTA':
      return 'collection limit reached — an account can have at most 50';
    case 'E_COLLECTION_NAME':
      return `"${ctx.name ?? ''}" is not a valid collection name — 1-40 characters of any language's letters or digits, combining marks, hyphens or underscores (none of -_ at the ends)`;
    case 'E_NAME_REJECTED':
      return 'the name did not pass content review — try another one';
    case 'E_CONTENT_REJECTED':
      return 'the description did not pass content review — revise it and retry';
    case 'E_COLLECTION_DUPLICATE_ITEM':
      return `${ctx.practice ?? ''} is already in ${ctx.address ?? ''}`;
    case 'E_COLLECTION_ITEM_QUOTA':
      return `${ctx.address ?? ''} is full — a collection holds at most 200 items`;
    case 'E_FORK_SELF':
      return "--fork and --mirror take someone else's practice — your own go in as they are";
    case 'E_COLLECTION_ITEMS_CHANGED':
      return `${ctx.address ?? ''} changed while it was being read — run the command again`;
    case 'E_NOT_FOUND':
      return `that item is no longer in ${ctx.address ?? ''} — run the command again`;
    case 'E_ANONYMOUS_ADDRESS_TAKEN':
      return 'that anonymous address is taken — run the command again (the hub assigns the next free number)';
    case 'E_HEAD_NOT_PUBLIC':
      return 'the head version has not passed review yet — a practice needs an approved head version to go anonymous; make it public and let the head through review first';
    case 'E_INSTANCE_NOT_FOUND': {
      const ref = ctx.practiceRef;
      if (ref !== undefined && ref.owner !== undefined) {
        return `${ref.owner}/${ref.name} not found on the hub (another account's practice has to be public to collect)`;
      }
      return `you have no practice named "${ref?.name ?? ctx.practice ?? ''}" on the hub`;
    }
    default:
      // 带 --org 的创建请求：组织语境的失败码给专项 hint（E_ORG_NOT_FOUND / E_FORBIDDEN /
      // E_ORG_ALIAS_UNSUPPORTED；E_SCHEMA＝老 hub 拒收 org 键，按“不支持组织”提示）。
      // 不带 org 维持原状（null，交给 hubFailure 的通用口径——发布闸 E_PUBLISH_NOT_ALLOWED
      // 的动态 hint 由 hubFailure 统一带出）
      return ctx.org !== undefined ? orgLandingHint(code || null, true) ?? null : null;
  }
}

/** 写请求的统一出口：发 authedFetch，成功回 hub 应答体（原样输出）；非 2xx 抛
 *  hubFailure——专项提示当 hint，第三参带上当前身份已有的范围（E_SCOPE 的重登命令
 *  才不会弄丢人已有的范围）。命令里不再打失败提示，统一走错误出口。
 *  signing（署名请求传）：body.alias 非空时走 authedFetchSigned——显式 --alias 查无就建别名，
 *  别的来源查无报具体理由 */
async function writeCollection(
  dataDir: string,
  remote: string,
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body: Record<string, unknown> | undefined,
  ctx: WriteContext,
  signing?: Signing
): Promise<Record<string, unknown>> {
  const send = (): Promise<ApiReply> =>
    authedFetch(dataDir, path, {
      method,
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
  const res =
    signing !== undefined && typeof body?.alias === 'string' && body.alias !== ''
      ? await authedFetchSigned(dataDir, signing, send)
      : await send();
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // 应答体已在内存（ApiReply 的 json() 可重读），原样交给 hubFailure 提码与 message
    throw await hubFailure(res, writeErrorHint(res.status, resBody, ctx) ?? undefined, grantedScopes(dataDir));
  }
  return resBody;
}

/** remove/move 的条目定位：`#N` 按序号（1 起，超出条目数算找不到）；其余按实践地址——
 *  条目的 instance 可见且 ref 相同（hub 没给 ref 的旧行回落 owner/name，与两段地址同形）。
 *  label 是成功输出里称呼这个条目的方式（按序号给的 = #N，按地址给的 = 该条目的 ref） */
function locateItem(view: CollectionView, arg: string): { item: CollectionItem; label: string } | null {
  const byNumber = /^#(\d+)$/.exec(arg);
  if (byNumber !== null) {
    const idx = Number(byNumber[1]) - 1;
    const item = idx >= 0 && idx < view.items.length ? view.items[idx] : undefined;
    return item !== undefined ? { item, label: `#${byNumber[1]}` } : null;
  }
  const parsed = parseHubRef(arg);
  if (parsed === null) return null;
  const ref = hubRefString(parsed);
  const item = view.items.find((it) => it.instance !== null && it.instance.ref === ref);
  return item !== undefined && item.instance !== null
    ? { item, label: item.instance.ref }
    : null;
}

/** remove/move 找不到条目的错误话术（E_LOCAL 的 message）；有不可用条目时补 #N 提醒 */
function noItemMessage(arg: string, collectionArg: string, loaded: LoadedCollection): string {
  const unavailable = loaded.view.items.some((it) => it.instance === null);
  return `no item ${arg} in ${loaded.address} — see \`practi collection show ${collectionArg}\`${unavailable ? '; unavailable items can only be picked by number (#N)' : ''}`;
}

/** show 的条目摊平：不可用的条目 owner/name/ref/visibility/head 为 null、fork/mirror false */
function jsonItem(it: CollectionItem): Record<string, unknown> {
  return {
    position: it.position,
    owner: it.instance?.owner ?? null,
    name: it.instance?.name ?? null,
    ref: it.instance?.ref ?? null,
    visibility: it.instance?.visibility ?? null,
    fork: it.instance?.isFork ?? false,
    mirror: it.instance?.mirror ?? false,
    head: it.instance?.head ?? null,
    added: it.added,
  };
}

export async function runCollection(opts: CollectionOpts): Promise<number> {
  // 选项袋各子命令共用：--org 只有 new 认识，别处带了是传错地方——静默忽略会让 agent 以为落点生效了
  if (opts.org !== undefined && opts.action !== 'new') {
    throw new UsageError(
      '--org only applies to collection new — other subcommands address the collection by its owner/name',
      NEW_USAGE,
    );
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  // ls 与 show 是读（没登录读公开面）；其余都写——写命令先验登录（零请求、退出码 2），别让读视图的
  // 匿名降级把自己的私密实践集读成 404
  if (opts.action !== 'ls' && opts.action !== 'show') {
    requireIdentity(dataDir);
  }
  const positional = opts.positional;
  switch (opts.action) {
    case 'ls': {
      if (positional.length > 1) {
        throw new UsageError('ls takes at most one positional: the owner', LS_USAGE);
      }
      const owner = positional[0];
      let list: CollectionListItem[];
      if (owner === undefined) {
        list = await fetchMyCollections(dataDir, remote);
      } else {
        // 带账号 = 那个人公开的实践集（匿名请求，不需要登录）
        let rows: CollectionListItem[] | null;
        try {
          rows = await fetchAccountCollections(remote, owner);
        } catch (e) {
          if (e instanceof CollectionUnsupportedError) {
            throw new CliError(
              e.code,
              "this hub cannot list another account's collections yet — it needs practihub v0.2.34 or later",
              e.exitCode,
            );
          }
          throw e;
        }
        if (rows === null) {
          throw new CliError('E_NOT_FOUND', `no account named "${owner}" on the hub`, EXIT.FAILED);
        }
        list = rows;
      }
      // 空态提示给人看，走 stderr；stdout 恰一个 JSON 值（空是 []）
      if (list.length === 0) {
        hint(
          owner === undefined
            ? 'no collections on the hub yet — create one with `practi collection new <name>`'
            : `${owner} has no public collections on the hub`
        );
      }
      // 自己的清单（不带 owner）：hub 给了署名段就每行带上——主名空间与别名空间可以同名，光看名字
      // 分不清是哪一份，操作它的坐标是 `<owner>/<name>`；别名署名的行再带 alias。
      // 旧版 hub 不给这两个键，输出保持原来的形状。带 owner 的分支输出请求里的账号
      const rowOf = (r: CollectionListItem) =>
        owner !== undefined
          ? { owner, name: r.name, visibility: r.visibility, description: r.description, items: r.items, updated: r.updated }
          : {
              ...(r.owner !== null ? { owner: r.owner } : {}),
              ...(r.owner !== null && r.alias ? { alias: r.alias } : {}),
              name: r.name,
              visibility: r.visibility,
              description: r.description,
              items: r.items,
              updated: r.updated,
            };
      printJson(list.map(rowOf));
      return 0;
    }
    case 'new': {
      if (positional.length !== 1 || positional[0] === undefined) {
        throw new UsageError('give the collection name', NEW_USAGE);
      }
      const name = positional[0];
      if (name.includes('/')) {
        throw new UsageError('a new collection is created under your account — give just the name (to create under an organization, use --org)', NEW_USAGE);
      }
      // 组织落点的互斥预检（--org 与别名署名同给是 E_USAGE，本地拦下不发请求）
      const org = resolveOrgLanding(dataDir, opts.org, opts.alias, NEW_USAGE);
      const signing = resolveSigning(dataDir, opts.alias);
      // 带 org＝组织落点（请求不带 alias 键）；否则恒带 body.alias＝三级选法的结果
      const body: Record<string, unknown> = org !== undefined ? { name, org } : { name, alias: signing.name };
      if (opts.description !== undefined) body.description = opts.description;
      if (opts.public === true) body.visibility = 'PUBLIC';
      const created = await writeCollection(dataDir, remote, 'POST', '/api/v1/collections', body, { name, org }, signing);
      // 带组织落点时校验落点真的进了组织（老 hub 静默忽略 org 键——实践集会悄悄建到个人名下）。
      // 落点主人从应答的 owner 读（hub 的创建应答 owner 恒是字符串；读不到给 null）
      const replyOwner = typeof created.owner === 'string' && created.owner !== '' ? created.owner : null;
      assertOrgLanding(created, org, { noun: 'collection', owner: replyOwner, name });
      printJson(created);
      return 0;
    }
    case 'show': {
      if (positional.length !== 1 || positional[0] === undefined) {
        throw new UsageError('give the collection address <[owner/]name>', SHOW_USAGE);
      }
      const loaded = await loadCollection(dataDir, remote, positional[0], SHOW_USAGE);
      printJson({
        owner: loaded.view.owner,
        name: loaded.view.name,
        ref: loaded.view.ref,
        visibility: loaded.view.visibility,
        description: loaded.view.description,
        mine: loaded.view.mine,
        created: loaded.view.created,
        updated: loaded.view.updated,
        items: loaded.view.items.map(jsonItem),
      });
      return 0;
    }
    case 'set': {
      if (positional.length !== 1 || positional[0] === undefined) {
        throw new UsageError('give the collection address <[owner/]name>', SET_USAGE);
      }
      if (
        (opts.public === true && opts.private === true) ||
        (opts.public === true && opts.anonymous === true) ||
        (opts.private === true && opts.anonymous === true)
      ) {
        throw new UsageError('--public, --private and --anonymous are mutually exclusive', SET_USAGE);
      }
      if (
        opts.name === undefined &&
        opts.description === undefined &&
        opts.public !== true &&
        opts.private !== true &&
        opts.anonymous !== true &&
        opts.alias === undefined
      ) {
        // 缺必填的改动项：是用法错，与实例级 practi set 同口径
        throw new UsageError('nothing to set — give at least one of --name/--description/--public/--private/--anonymous/--alias', SET_USAGE);
      }
      // 改署名：未传不带键；空串原样发送＝回主名；非空先过本地预检。显式 --alias 查无时建别名
      const alias = opts.alias !== undefined ? checkAliasValue(opts.alias, SET_USAGE) : undefined;
      const signing = opts.alias !== undefined ? resolveSigning(dataDir, opts.alias) : undefined;
      const addr = await collectionAddress(dataDir, remote, positional[0], SET_USAGE);
      const body: Record<string, unknown> = {};
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.description !== undefined) body.description = opts.description;
      if (opts.public === true) body.visibility = 'PUBLIC';
      if (opts.private === true) body.visibility = 'PRIVATE';
      if (opts.anonymous === true) body.visibility = 'ANONYMOUS';
      if (alias !== undefined) body.alias = alias;
      printJson(
        await writeCollection(
          dataDir,
          remote,
          'PATCH',
          `/api/v1/collections/${hubRefPath(addr.owner, addr.name, addr.seq)}`,
          body,
          { name: opts.name },
          signing
        )
      );
      return 0;
    }
    case 'delete': {
      if (positional.length !== 1 || positional[0] === undefined) {
        throw new UsageError('give the collection address <[owner/]name>', DELETE_USAGE);
      }
      const raw = positional[0];
      const parsed = parseHubRef(raw);
      if (parsed === null) {
        throw new UsageError('not a collection address — `practi collection <sub> <[owner/]name>`', DELETE_USAGE);
      }
      // --dry-run：地址解析出来就够了——不查 --yes、不查凭据、不连 hub
      if (opts.dryRun === true) {
        printJson({ dry_run: true, would_delete: raw, practices_stay: true });
        return 0;
      }
      if (opts.yes !== true) {
        throw new UsageError(
          `this permanently deletes the collection ${raw} (the practices in it stay, including forks it created).\nre-run with --yes to confirm.`,
          DELETE_USAGE
        );
      }
      // 危险范围本地预检照 practi delete：没有身份不发请求。范围预检只对范围已知的凭据做
      // ——AK 与 PRACTI_TOKEN 不带范围，本地判不了，请求照发、由 hub 判
      if (!hasIdentity(dataDir)) {
        throw new NotLoggedInError('not logged in — run `practi login` first');
      }
      const grantedScope = grantedScopes(dataDir);
      if (grantedScope !== null && !grantedScope.split(/\s+/).includes('practice:delete')) {
        throw new CliError(
          'E_SCOPE',
          'this credential has no practice:delete scope',
          EXIT.FORBIDDEN,
          undefined,
          undefined,
          scopeHint(grantedScope, ['practice:delete'])
        );
      }
      const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
      printJson(
        await writeCollection(
          dataDir,
          remote,
          'DELETE',
          `/api/v1/collections/${hubRefPath(owner, parsed.name, parsed.seq)}`,
          undefined,
          { address: hubRefString({ ...parsed, owner }) }
        )
      );
      return 0;
    }
    case 'add': {
      if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
        throw new UsageError('give the collection and the practice to collect', ADD_USAGE);
      }
      const [colRef, practiceArg] = positional;
      if (/^#\d+$/.test(practiceArg)) {
        throw new UsageError('add takes a practice address, not an item number', ADD_USAGE);
      }
      if (opts.fork === true && opts.mirror === true) {
        throw new UsageError('--fork and --mirror are mutually exclusive', ADD_USAGE);
      }
      const practiceRef = parseHubRef(practiceArg);
      if (practiceRef === null) {
        throw new UsageError('not a practice address — `practi collection add <[owner/]collection> <[owner/]practice>`', ADD_USAGE);
      }
      // fork/镜像收藏的落点跟随实践集所在的署名空间（2026-12-12，与网页收藏一致）：先读
      // 全视图定空间；普通收藏不产生新内容，不多发请求、请求体照旧
      const forkOrMirror = opts.fork === true || opts.mirror === true;
      // 显式 --alias 先过本地格式预检（与 collection set 同源；不合法 → UsageError 64 不发请求）
      const aliasGiven =
        forkOrMirror && opts.alias !== undefined ? checkAliasValue(opts.alias, ADD_USAGE) : undefined;
      const loaded = forkOrMirror ? await loadCollection(dataDir, remote, colRef, ADD_USAGE) : null;
      const addr: CollectionAddress = loaded ?? (await collectionAddress(dataDir, remote, colRef, ADD_USAGE));
      // body：只带命令里给了的字段。匿名实践只有三段 ref 一种写法——发 `ref`（hub 侧
      // ref 优先于旧的 owner/name）；实名两段沿用 owner/name（owner 省略 = 自己的实践）。
      // mode 缺省 reference（不发）
      const body: Record<string, unknown> =
        practiceRef.seq !== undefined
          ? { ref: hubRefString(practiceRef) }
          : { name: practiceRef.name };
      if (practiceRef.seq === undefined && practiceRef.owner !== undefined) body.owner = practiceRef.owner;
      if (opts.fork === true) body.mode = 'fork';
      if (opts.mirror === true) body.mode = 'mirror';
      if (loaded !== null && loaded.view.mine === true) {
        // 自己的实践集：落点跟随它所在的署名空间（2026-12-12，与网页收藏一致）——
        // owner.account＝当前账号名（不分大小写）→ 主名（''），否则＝别名名。
        // PRACTI_ALIAS 与本机记录不参与落点；显式 --alias 与空间不一致 → E_ALIAS_MISMATCH
        // 本地拦下，不发任何写请求
        const username = await fetchMyUsername(dataDir, remote);
        const spaceAlias = loaded.view.owner.toLowerCase() === username.toLowerCase() ? '' : loaded.view.owner;
        if (aliasGiven !== undefined && aliasGiven !== spaceAlias.toLowerCase()) {
          throw aliasMismatchError(aliasGiven, addr.address, spaceAlias, username);
        }
        body.alias = aliasGiven ?? spaceAlias;
      } else {
        // 普通收藏、或往别人的实践集做 fork/镜像（fork 收藏只进自己的实践集，hub 会以
        // 404 E_COLLECTION_NOT_FOUND 拒收）：请求照改动前的形状发（body.alias＝署名三级
        // 选法），不把读出来的别人的名字填进 alias——那会把 hub 的 404 带偏成别名类的
        // 400/403，误导“这不是你的实践集”
        body.alias = resolveSigning(dataDir, opts.alias).name;
      }
      // 实践集的署名必然已存在——add 没有“查无就建”这回事，不带 signing（留给 new/set）
      printJson(
        await writeCollection(
          dataDir,
          remote,
          'POST',
          `/api/v1/collections/${hubRefPath(addr.owner, addr.name, addr.seq)}/items`,
          body,
          { practice: practiceArg, practiceRef, address: addr.address }
        )
      );
      return 0;
    }
    case 'remove': {
      if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
        throw new UsageError('give the collection and the item to remove', REMOVE_USAGE);
      }
      const [colRef, itemArg] = positional;
      const loaded = await loadCollection(dataDir, remote, colRef, REMOVE_USAGE);
      const found = locateItem(loaded.view, itemArg);
      if (found === null) {
        throw new CliError('E_LOCAL', noItemMessage(itemArg, colRef, loaded), EXIT.FAILED);
      }
      const res = await writeCollection(
        dataDir,
        remote,
        'DELETE',
        `/api/v1/collections/${hubRefPath(loaded.owner, loaded.name, loaded.seq)}/items/${encodeURIComponent(found.item.id)}`,
        undefined,
        { address: loaded.address }
      );
      // fork／镜像收藏在收藏者名下建了一份实践——移除条目不动它，指个删除的门（契约：
      // 后果提示进同一对象上的 warnings，不动 hub 的键）。普通收藏进来的别人的 fork
      // 不算（那是人家名下的实践，不在这句话里）
      const forked = found.item.instance;
      const warnings =
        forked !== null && forked.isFork && forked.owner === loaded.view.owner
          ? [`${forked.ref} stays under your account — delete it with \`practi delete ${forked.ref} --yes\` if you no longer want it`]
          : [];
      printJson(warnings.length > 0 ? { ...res, warnings } : res);
      return 0;
    }
    case 'move': {
      if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
        throw new UsageError('give the collection, the item and the target position', MOVE_USAGE);
      }
      const [colRef, itemArg] = positional;
      const to = opts.to;
      if (to === undefined || !/^\d+$/.test(to)) {
        throw new UsageError('move needs a target position — --to <N>', MOVE_USAGE);
      }
      const target = Number(to);
      const loaded = await loadCollection(dataDir, remote, colRef, MOVE_USAGE);
      const found = locateItem(loaded.view, itemArg);
      if (found === null) {
        throw new CliError('E_LOCAL', noItemMessage(itemArg, colRef, loaded), EXIT.FAILED);
      }
      const count = loaded.view.items.length;
      if (found.item.position === target) {
        // 已经在目标位置：不连 hub 写（同一个排列 hub 会拒），契约给 { position, moved: false }
        printJson({ position: target, moved: false });
        return 0;
      }
      if (target < 1 || target > count) {
        throw new CliError('E_LOCAL', `${loaded.address} has only ${count} item(s) — --to must be 1..${count}`, EXIT.FAILED);
      }
      // 全量排列回传（PUT { ids }）：该条目从现序列抽出、插到目标位置
      const ids = loaded.view.items.map((it) => it.id).filter((id) => id !== found.item.id);
      ids.splice(target - 1, 0, found.item.id);
      printJson(
        await writeCollection(
          dataDir,
          remote,
          'PUT',
          `/api/v1/collections/${hubRefPath(loaded.owner, loaded.name, loaded.seq)}/items`,
          { ids },
          { address: loaded.address }
        )
      );
      return 0;
    }
  }
}
