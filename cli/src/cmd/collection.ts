import {
  authedFetch,
  CollectionUnsupportedError,
  fetchAccountCollections,
  fetchCollection,
  fetchMyCollections,
  fetchMyUsername,
  hubRefPath,
  HubApiError,
  hubErrorMessage,
  parseAnonymousRef,
  type CollectionItem,
  type CollectionListItem,
  type CollectionView,
} from '../client.js';
import { hasIdentity, resolveIdentity } from '../cli/identity.js';
import { defaultDataDir } from '../state.js';
import { hubUrl } from '../cli/hub.js';

/**
 * practi collection：实践集（hub v0.2.32 起）的 CLI 面。实践集是登录者自建的有序清单，
 * 把自己的或他人的实践收藏进去（reference 直接指向原实践；fork/mirror 会先在收藏者名下
 * 建一份再指向那一份）。读走 GET（show 与 remove/move 的条目定位都要先读全视图），
 * 写走统一出口（非 2xx 按 E_ 码换成能照着做的提示）。地址 `[owner/]name`（匿名实践集与
 * 匿名实践另有三段形 `anonymous/<名>/<序号>`）：只写名字 = 自己的，
 * owner 段经 /api/auth/me 补全；路径一律走 hubRefPath 拼接（实践集名可中文）。
 */

export type CollectionAction = 'ls' | 'new' | 'show' | 'set' | 'delete' | 'add' | 'remove' | 'move';

export interface CollectionOpts {
  dataDir?: string;
  action: CollectionAction;
  positional: string[];
  json?: boolean;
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
  /** add：--fork */
  fork?: boolean;
  /** add：--mirror */
  mirror?: boolean;
  /** move：--to */
  to?: string;
}

export const COLLECTION_USAGE = `usage: practi collection ls [<owner>] [--json]   (your collections on the hub, or another account's public ones)
       practi collection new <name> [--description <text>] [--public]
       practi collection show <[owner/]name> [--json]
       practi collection set <[owner/]name> [--name <n>] [--description <text>] [--public|--private|--anonymous]
       practi collection delete <[owner/]name> --yes
       practi collection add <[owner/]collection> <[owner/]practice> [--fork|--mirror]
       practi collection remove <[owner/]collection> <[owner/]practice|#N>
       practi collection move <[owner/]collection> <[owner/]practice|#N> --to <N>
       (a bare name is one of your own; #N = the item's number in \`practi collection show\`)`;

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

function text(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function day(iso: string | null): string {
  return iso === null || Number.isNaN(Date.parse(iso)) ? '-' : iso.slice(0, 10);
}

/** 实践集地址（owner 补全后的全形）：address = ref（匿名 `anonymous/<名>/<序号>`、实名
 *  `owner/name`），请求路径与提示共用 */
interface CollectionAddress {
  owner: string;
  name: string;
  seq?: number;
  address: string;
}

async function collectionAddress(dataDir: string, remote: string, ref: string): Promise<CollectionAddress | null> {
  const parsed = parseHubRef(ref);
  if (parsed === null) {
    console.error('error: not a collection address — `practi collection <sub> <[owner/]name>`');
    return null;
  }
  const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
  return { owner, name: parsed.name, seq: parsed.seq, address: hubRefString({ ...parsed, owner }) };
}

interface LoadedCollection extends CollectionAddress {
  view: CollectionView;
}

/** 读一个实践集的全视图（show 与 remove/move 的条目定位都要先读）。三类错误换成能照着做
 *  的提示；网络类错误原样上抛，交给 runCollection 的统一出口 */
async function loadCollection(dataDir: string, remote: string, ref: string): Promise<LoadedCollection | null> {
  const addr = await collectionAddress(dataDir, remote, ref);
  if (addr === null) return null;
  try {
    const view = await fetchCollection(dataDir, remote, addr.owner, addr.name, addr.seq);
    return { ...addr, view };
  } catch (e) {
    if (e instanceof CollectionUnsupportedError) {
      console.error('error: this hub cannot read collections yet — it needs practihub v0.2.33 or later');
      return null;
    }
    if (e instanceof HubApiError) {
      console.error(
        e.code === 'E_COLLECTION_NOT_FOUND'
          ? `error: collection not found — ${addr.address} does not exist or is not visible to you`
          : `error: ${e.message}`
      );
      return null;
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
}

/** hub 的 E_ 码 → 提示（不带 error: 前缀）；没有对应码回落 hub 原话 */
function writeErrorDetail(status: number, body: Record<string, unknown>, ctx: WriteContext): string {
  const code = typeof body.code === 'string' ? body.code : '';
  switch (code) {
    case 'E_COLLECTION_DUPLICATE':
      return `you already have a collection named "${ctx.name ?? ''}"`;
    case 'E_COLLECTION_QUOTA':
      return 'collection limit reached — an account can have at most 50';
    case 'E_COLLECTION_NAME':
      return `"${ctx.name ?? ''}" is not a valid collection name — 1-40 characters of Chinese, lowercase letters, digits or hyphens, not starting or ending with a hyphen`;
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
      return hubErrorMessage(status, body);
  }
}

/** 写请求的统一出口：发 authedFetch，成功回应答体；非 2xx 按码换成提示、返回失败。
 *  stdout 只在成功时写——失败提示统一在这里打 stderr */
async function writeCollection(
  dataDir: string,
  remote: string,
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body: Record<string, unknown> | undefined,
  ctx: WriteContext
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  const res = await authedFetch(dataDir, path, {
    method,
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const resBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    console.error(`error: ${writeErrorDetail(res.status, resBody, ctx)}`);
    return { ok: false };
  }
  return { ok: true, body: resBody };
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

function printNoItem(arg: string, collectionArg: string, loaded: LoadedCollection): void {
  const unavailable = loaded.view.items.some((it) => it.instance === null);
  console.error(
    `error: no item ${arg} in ${loaded.address} — see \`practi collection show ${collectionArg}\`${unavailable ? '; unavailable items can only be picked by number (#N)' : ''}`
  );
}

/** show --json 的条目摊平：不可用的条目 owner/name/ref/visibility/head 为 null、fork/mirror false */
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
  const dataDir = opts.dataDir ?? defaultDataDir();
  const remote = hubUrl();
  const positional = opts.positional;
  try {
    switch (opts.action) {
      case 'ls': {
        if (positional.length > 1) {
          console.error(COLLECTION_USAGE);
          return 1;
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
              console.error("error: this hub cannot list another account's collections yet — it needs practihub v0.2.34 or later");
              return 1;
            }
            throw e;
          }
          if (rows === null) {
            console.error(`error: no account named "${owner}" on the hub`);
            return 1;
          }
          list = rows;
        }
        if (opts.json === true) {
          console.log(
            JSON.stringify(
              list.map((r) => ({
                ...(owner !== undefined ? { owner } : {}),
                name: r.name,
                visibility: r.visibility,
                description: r.description,
                items: r.items,
                updated: r.updated,
              })),
              null,
              2
            )
          );
          return 0;
        }
        if (list.length === 0) {
          console.log(
            owner === undefined
              ? 'no collections on the hub yet — create one with `practi collection new <name>`'
              : `${owner} has no public collections on the hub`
          );
          return 0;
        }
        const nameW = Math.min(Math.max(...list.map((r) => r.name.length), 4), 40);
        if (owner !== undefined) console.log(`public collections of ${owner}`);
        console.log(`${'name'.padEnd(nameW)}  visibility  items  updated     description`);
        for (const r of list) {
          console.log(
            `${r.name.padEnd(nameW)}  ${r.visibility.toLowerCase().padEnd(10)}  ${String(r.items).padStart(4)}  ${day(r.updated)}  ${clip(r.description ?? '', 80)}`
          );
        }
        console.log(
          owner === undefined
            ? `\n${list.length} collection(s) on the hub — add to one with \`practi collection add <collection> <owner>/<name>\``
            : `\n${list.length} collection(s) — open one with \`practi collection show ${owner}/<name>\``
        );
        return 0;
      }
      case 'new': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        const name = positional[0];
        if (name.includes('/')) {
          console.error('error: a new collection is created under your account — give just the name');
          return 1;
        }
        const body: Record<string, unknown> = { name };
        if (opts.description !== undefined) body.description = opts.description;
        if (opts.public === true) body.visibility = 'PUBLIC';
        const res = await writeCollection(dataDir, remote, 'POST', '/api/v1/collections', body, { name });
        if (!res.ok) return 1;
        const createdName = text(res.body.name) ?? name;
        const createdOwner = text(res.body.owner) ?? '';
        const createdVis = (text(res.body.visibility) ?? 'PRIVATE').toLowerCase();
        console.log(`created: ${createdOwner}/${createdName}  (${createdVis})`);
        console.log(`next:    add practices with \`practi collection add ${createdName} <owner>/<name>\``);
        return 0;
      }
      case 'show': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        const loaded = await loadCollection(dataDir, remote, positional[0]);
        if (loaded === null) return 1;
        const { view, address } = loaded;
        if (opts.json === true) {
          console.log(
            JSON.stringify(
              {
                owner: view.owner,
                name: view.name,
                ref: view.ref,
                visibility: view.visibility,
                description: view.description,
                mine: view.mine,
                created: view.created,
                updated: view.updated,
                items: view.items.map(jsonItem),
              },
              null,
              2
            )
          );
          return 0;
        }
        console.log(`${address}  ${view.visibility.toLowerCase()}  ${view.items.length} item(s)  updated ${day(view.updated)}`);
        if (view.description !== null) {
          console.log('');
          console.log(`description: ${view.description}`);
        }
        console.log('');
        console.log('items:');
        if (view.items.length === 0) {
          console.log('  (none)');
          return 0;
        }
        for (const it of view.items) {
          if (it.instance === null) {
            console.log(`  ${it.position}  (unavailable)`);
            continue;
          }
          // 条目标记：private → mirror → fork（fork 且 mirror 只标 mirror）；没有标记一个字符都不加
          const tags: string[] = [];
          if (it.instance.visibility === 'PRIVATE') tags.push('private');
          if (it.instance.mirror) tags.push('mirror');
          if (it.instance.isFork && !it.instance.mirror) tags.push('fork');
          const tagStr = tags.length > 0 ? `  ${tags.join(', ')}` : '';
          console.log(`  ${it.position}  ${it.instance.ref}${tagStr}`);
        }
        return 0;
      }
      case 'set': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        if (opts.name === undefined && opts.description === undefined && opts.public !== true && opts.private !== true && opts.anonymous !== true) {
          console.error('error: nothing to set — give at least one of --name/--description/--public/--private/--anonymous');
          return 1;
        }
        if (
          (opts.public === true && opts.private === true) ||
          (opts.public === true && opts.anonymous === true) ||
          (opts.private === true && opts.anonymous === true)
        ) {
          console.error('error: --public, --private and --anonymous are mutually exclusive');
          return 1;
        }
        const addr = await collectionAddress(dataDir, remote, positional[0]);
        if (addr === null) return 1;
        const body: Record<string, unknown> = {};
        if (opts.name !== undefined) body.name = opts.name;
        if (opts.description !== undefined) body.description = opts.description;
        if (opts.public === true) body.visibility = 'PUBLIC';
        if (opts.private === true) body.visibility = 'PRIVATE';
        if (opts.anonymous === true) body.visibility = 'ANONYMOUS';
        const res = await writeCollection(
          dataDir,
          remote,
          'PATCH',
          `/api/v1/collections/${hubRefPath(addr.owner, addr.name, addr.seq)}`,
          body,
          { name: opts.name }
        );
        if (!res.ok) return 1;
        console.log(`updated ${addr.address}`);
        if (body.name !== undefined) console.log(`  name → ${body.name as string}`);
        if (body.description !== undefined) {
          console.log(body.description === '' ? '  description cleared' : `  description → ${body.description as string}`);
        }
        if (body.visibility !== undefined) console.log(`  visibility → ${(body.visibility as string).toLowerCase()}`);
        if (body.visibility === 'ANONYMOUS') {
          const anon = parseAnonymousRef(res.body.ref);
          if (anon !== null) {
            console.log(`anonymous address: anonymous/${anon.name}/${anon.seq}  (${remote}/u/anonymous/collections/${anon.name}/${anon.seq})`);
          }
        }
        if (body.name !== undefined) console.log(`new address: ${addr.owner}/${body.name as string}`);
        return 0;
      }
      case 'delete': {
        if (positional.length !== 1 || positional[0] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        // 本地预检照 practi delete：登录态与 practice:delete scope 在任何联网之前把关
        const parsed = parseHubRef(positional[0]);
        if (parsed === null) {
          console.error('error: not a collection address — `practi collection <sub> <[owner/]name>`');
          return 1;
        }
        if (!hasIdentity(dataDir)) {
          console.error('error: not logged in — run `practi login` first');
          return 1;
        }
        const who = resolveIdentity(dataDir);
        const grantedScope =
          (who.identity && who.identity.kind === 'oauth' ? who.identity.scope : who.legacy?.scope) ?? '';
        if (!grantedScope.split(/\s+/).includes('practice:delete')) {
          console.error("error: this login has no `practice:delete` scope — run `practi login --reauth` and tick the delete scope");
          return 1;
        }
        const owner = parsed.owner ?? (await fetchMyUsername(dataDir, remote));
        const address = hubRefString({ ...parsed, owner });
        if (opts.yes !== true) {
          console.log(`this permanently deletes the collection ${address} (the practices in it stay, including forks it created).`);
          console.log('re-run with --yes to confirm.');
          return 1;
        }
        const res = await writeCollection(
          dataDir,
          remote,
          'DELETE',
          `/api/v1/collections/${hubRefPath(owner, parsed.name, parsed.seq)}`,
          undefined,
          { address }
        );
        if (!res.ok) return 1;
        console.log(`deleted: ${address} — the collection is gone; the practices it held are untouched`);
        return 0;
      }
      case 'add': {
        if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        const [colRef, practiceArg] = positional;
        if (/^#\d+$/.test(practiceArg)) {
          console.error('error: add takes a practice address, not an item number');
          return 1;
        }
        if (opts.fork === true && opts.mirror === true) {
          console.error('error: --fork and --mirror are mutually exclusive');
          return 1;
        }
        const practiceRef = parseHubRef(practiceArg);
        if (practiceRef === null) {
          console.error('error: not a practice address — `practi collection add <[owner/]collection> <[owner/]practice>`');
          return 1;
        }
        const addr = await collectionAddress(dataDir, remote, colRef);
        if (addr === null) return 1;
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
        const res = await writeCollection(
          dataDir,
          remote,
          'POST',
          `/api/v1/collections/${hubRefPath(addr.owner, addr.name, addr.seq)}/items`,
          body,
          { practice: practiceArg, practiceRef, address: addr.address }
        );
        if (!res.ok) return 1;
        const inst =
          typeof res.body.instance === 'object' && res.body.instance !== null
            ? (res.body.instance as Record<string, unknown>)
            : null;
        const instOwner = inst !== null ? (text(inst.owner) ?? '') : '';
        const instName = inst !== null ? (text(inst.name) ?? '') : '';
        const asNote =
          opts.fork === true
            ? `  (as a fork: ${instOwner}/${instName})`
            : opts.mirror === true
              ? `  (as a mirror: ${instOwner}/${instName})`
              : '';
        console.log(`added:   ${practiceArg} → ${addr.address}${asNote}`);
        return 0;
      }
      case 'remove': {
        if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        const [colRef, itemArg] = positional;
        const loaded = await loadCollection(dataDir, remote, colRef);
        if (loaded === null) return 1;
        const found = locateItem(loaded.view, itemArg);
        if (found === null) {
          printNoItem(itemArg, colRef, loaded);
          return 1;
        }
        const res = await writeCollection(
          dataDir,
          remote,
          'DELETE',
          `/api/v1/collections/${hubRefPath(loaded.owner, loaded.name, loaded.seq)}/items/${encodeURIComponent(found.item.id)}`,
          undefined,
          { address: loaded.address }
        );
        if (!res.ok) return 1;
        console.log(`removed: ${found.label} from ${loaded.address}`);
        // fork／镜像收藏在收藏者名下建了一份实践——移除条目不动它，指个删除的门。
        // 普通收藏进来的别人的 fork 不算（那是人家名下的实践，不在这句话里）
        if (
          found.item.instance !== null &&
          found.item.instance.isFork &&
          found.item.instance.owner === loaded.view.owner
        ) {
          const forked = found.item.instance.ref;
          console.log(`note: ${forked} stays under your account — delete it with \`practi delete ${forked} --yes\` if you no longer want it`);
        }
        return 0;
      }
      case 'move': {
        if (positional.length !== 2 || positional[0] === undefined || positional[1] === undefined) {
          console.error(COLLECTION_USAGE);
          return 1;
        }
        const [colRef, itemArg] = positional;
        const to = opts.to;
        if (to === undefined || !/^\d+$/.test(to) || Number(to) < 1) {
          console.error('error: move needs a target position — --to <N>');
          return 1;
        }
        const target = Number(to);
        const loaded = await loadCollection(dataDir, remote, colRef);
        if (loaded === null) return 1;
        const found = locateItem(loaded.view, itemArg);
        if (found === null) {
          printNoItem(itemArg, colRef, loaded);
          return 1;
        }
        const count = loaded.view.items.length;
        if (found.item.position === target) {
          console.log(`already at position ${target}`);
          return 0;
        }
        if (target > count) {
          console.error(`error: ${loaded.address} has only ${count} item(s) — --to must be 1..${count}`);
          return 1;
        }
        // 全量排列回传（PUT { ids }）：该条目从现序列抽出、插到目标位置
        const ids = loaded.view.items.map((it) => it.id).filter((id) => id !== found.item.id);
        ids.splice(target - 1, 0, found.item.id);
        const res = await writeCollection(
          dataDir,
          remote,
          'PUT',
          `/api/v1/collections/${hubRefPath(loaded.owner, loaded.name, loaded.seq)}/items`,
          { ids },
          { address: loaded.address }
        );
        if (!res.ok) return 1;
        console.log(`moved:   ${found.label} → position ${target} in ${loaded.address}`);
        return 0;
      }
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 1;
  }
}
