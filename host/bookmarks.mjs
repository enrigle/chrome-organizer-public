// Bookmark and Reading List tools. All rules live here (testable in Node); the side panel only
// executes primitive Chrome calls sent through `bridge.call(op, args)`:
//   getTree · create · move · remove · rlQuery · rlAdd · rlRemove
import { folderFor } from './names.mjs';

const PAGE = 200;
const MAX_MOVES = 50;
export const NAMES = 'Names';
export const DEAD = 'Dead links'; // Other bookmarks/Dead links: suspected dead pages, for the owner to review
const ROOT_KINDS = ['bookmarks-bar', 'other', 'mobile']; // fallback when folderType is absent

/** Same page for duplicate checks: https, no fragment, no utm_*, no trailing slash. */
export function normalizeUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return raw; }
  if (url.protocol === 'http:') url.protocol = 'https:';
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase().startsWith('utm_')) url.searchParams.delete(key);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '').replace(/\/\?/, '?');
}

/** id -> { node, parentId, kind, top } from a getTree() result. `top` = the folder directly
 *  under a root that contains the node (the unit of pinning); roots have top null. */
export function indexTree([root]) {
  const index = new Map([['0', { node: root, parentId: null, kind: null, top: null }]]);
  root.children.forEach((r, i) => {
    const kind = r.folderType ?? ROOT_KINDS[i] ?? 'other';
    const walk = (node, parentId, top) => {
      index.set(node.id, { node, parentId, kind, top });
      for (const c of node.children ?? []) walk(c, node.id, top ?? c.id);
    };
    index.set(r.id, { node: r, parentId: '0', kind, top: null });
    for (const c of r.children ?? []) walk(c, r.id, c.id);
  });
  return index;
}

const isRoot = e => e.parentId === '0' || e.parentId === null;

function ancestry(index, id) {
  const chain = [];
  for (let e = index.get(id); e && !isRoot(e); e = index.get(e.parentId)) chain.push(e);
  return chain;
}

/** Hidden from the agent: a names.txt match anywhere in its path, or inside Other/Names. */
function hidden(index, id, groups) {
  return ancestry(index, id).some(e => folderFor(e.node.title, groups) ||
    (e.node.title === NAMES && !e.node.url && index.get(e.parentId)?.kind === 'other' && isRoot(index.get(e.parentId))));
}

function entry(index, id) {
  const e = index.get(String(id));
  if (!e) throw Error(`No bookmark with id ${id}`);
  return e;
}

/** May this node be moved or removed? */
function assertMovable(index, id, run) {
  const e = entry(index, id);
  if (isRoot(e)) throw Error('Roots cannot change');
  if (index.get(e.parentId).kind === 'bookmarks-bar' && isRoot(index.get(e.parentId)))
    throw Error('Bookmarks bar items stay where they are');
  if (run.pinned.has(e.top)) throw Error('Pinned folders keep their contents');
  if (hidden(index, id, run.groups)) throw Error('Not available');
  return e;
}

/** May things be created in or moved into this folder? Pinned folders accept additions. */
function assertTarget(index, id, run) {
  const e = entry(index, id);
  if (e.node.url) throw Error('Target is a bookmark, not a folder');
  if (e.parentId === null) throw Error('Pick a folder, not the top level');
  if (isRoot(e) && e.kind === 'bookmarks-bar') throw Error('Do not add to the Bookmarks bar itself');
  if (hidden(index, id, run.groups)) throw Error('Not available');
  return e;
}

const schema = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: 'string' };
const offset = { type: 'integer', minimum: 0 };

function tool(holder, description, inputSchema, execute) {
  return { description, inputSchema, async execute(args, context) {
    context.signal.throwIfAborted();
    const run = holder.current;
    if (!run) throw Error('No organize run is active');
    return execute(args, run);
  } };
}

const snapshot = async run => indexTree(await run.bridge.call('getTree'));

async function removeNode(run, e) {
  await run.bridge.call('remove', { id: e.node.id });
  run.log.add({ op: 'bm.remove', id: e.node.id, parentId: e.parentId, index: e.node.index,
    title: e.node.title, ...(e.node.url ? { url: e.node.url } : {}) });
}

async function createNode(run, spec) {
  const node = await run.bridge.call('create', spec);
  run.log.add({ op: 'bm.create', id: node.id });
  return node;
}

/** Registration for the 'bookmarks' namespace. holder.current = { pinned:Set<id>, groups, log, bridge }. */
export function bookmarkTools(holder) {
  const t = (...a) => tool(holder, ...a);
  return { namespace: 'bookmarks', tools: {
    list_folder: t(`List a bookmark folder's children, ${PAGE} per page. id "0" lists the roots.`,
      schema({ id: string, offset }), async ({ id, offset: from }, run) => {
        const index = await snapshot(run);
        const e = entry(index, id);
        if (e.node.url) throw Error('Not a folder');
        if (hidden(index, id, run.groups)) throw Error('Not available');
        const visible = e.node.children.filter(c => !hidden(index, c.id, run.groups));
        const page = visible.slice(from, from + PAGE).map(c => ({ id: c.id, title: c.title,
          ...(c.url ? { url: c.url } : { folder: true, items: c.children.length }),
          ...(run.pinned.has(c.id) ? { pinned: true } : {}) }));
        return { entries: page, next_offset: from + PAGE < visible.length ? from + PAGE : null };
      }),
    create_folder: t('Create a folder inside parentId.', schema({ parentId: string, title: string }),
      async ({ parentId, title }, run) => {
        const index = await snapshot(run);
        assertTarget(index, parentId, run);
        if (!title.trim() || folderFor(title, run.groups)) throw Error('Pick another folder name');
        const node = await createNode(run, { parentId, title });
        return { id: node.id, title };
      }),
    move: t(`Move up to ${MAX_MOVES} bookmarks or folders into parentId. Bookmarks bar items and pinned folders' contents stay.`,
      schema({ ids: { type: 'array', items: string, minItems: 1, maxItems: MAX_MOVES }, parentId: string }),
      async ({ ids, parentId }, run) => {
        const results = [];
        for (const id of ids) {
          try {
            const index = await snapshot(run); // fresh per item: earlier moves shift indexes
            assertTarget(index, parentId, run);
            const e = assertMovable(index, id, run);
            if (ancestry(index, parentId).some(a => a.node.id === e.node.id)) throw Error('Cannot move a folder into itself');
            await run.bridge.call('move', { id: e.node.id, parentId });
            run.log.add({ op: 'bm.move', id: e.node.id, fromParent: e.parentId, fromIndex: e.node.index });
            results.push({ id, ok: true });
          } catch (error) {
            results.push({ id, ok: false, error: error.message });
          }
        }
        return { results };
      }),
    remove_duplicate: t('Remove bookmark id if its URL is the same page as duplicate_of (ignoring utm_*, #fragment, trailing /, http/https).',
      schema({ id: string, duplicate_of: string }), async ({ id, duplicate_of }, run) => {
        const index = await snapshot(run);
        const e = assertMovable(index, id, run);
        const keep = entry(index, duplicate_of);
        if (hidden(index, duplicate_of, run.groups)) throw Error('Not available');
        if (e.node.id === keep.node.id) throw Error('A bookmark is not a duplicate of itself');
        if (!e.node.url || !keep.node.url || normalizeUrl(e.node.url) !== normalizeUrl(keep.node.url))
          throw Error('Different pages: not a duplicate');
        await removeNode(run, e);
        return { removed: id };
      }),
    remove_empty_folder: t('Remove an empty, unpinned folder.', schema({ id: string }), async ({ id }, run) => {
      const index = await snapshot(run);
      const e = assertMovable(index, id, run);
      if (e.node.url || e.node.children.length) throw Error('Only empty folders can be removed');
      await removeNode(run, e);
      return { removed: id };
    }),
  } };
}

/** Registration for the 'readinglist' namespace (shares holder.current with bookmarks). */
export function readingListTools(holder) {
  const t = (...a) => tool(holder, ...a);
  const find = async (run, url) => {
    const e = (await run.bridge.call('rlQuery')).find(x => x.url === url);
    if (!e || folderFor(e.title, run.groups)) throw Error('No such Reading List entry');
    return e;
  };
  const removeEntry = async (run, e) => {
    await run.bridge.call('rlRemove', { url: e.url });
    run.log.add({ op: 'rl.remove', url: e.url, title: e.title, hasBeenRead: e.hasBeenRead });
  };
  return { namespace: 'readinglist', tools: {
    list_entries: t(`List Reading List entries, ${PAGE} per page.`, schema({ offset }), async ({ offset: from }, run) => {
      const visible = (await run.bridge.call('rlQuery')).filter(e => !folderFor(e.title, run.groups));
      return { entries: visible.slice(from, from + PAGE).map(e => ({ url: e.url, title: e.title, read: e.hasBeenRead })),
        next_offset: from + PAGE < visible.length ? from + PAGE : null };
    }),
    remove_duplicate: t('Remove entry url if it is the same page as duplicate_of.',
      schema({ url: string, duplicate_of: string }), async ({ url, duplicate_of }, run) => {
        const e = await find(run, url);
        const keep = await find(run, duplicate_of);
        if (e.url === keep.url || normalizeUrl(e.url) !== normalizeUrl(keep.url)) throw Error('Different pages: not a duplicate');
        await removeEntry(run, e);
        return { removed: url };
      }),
    archive_to_bookmarks: t('Move a READ entry into bookmark folder folderId, then remove it from the Reading List.',
      schema({ url: string, folderId: string }), async ({ url, folderId }, run) => {
        const e = await find(run, url);
        if (!e.hasBeenRead) throw Error('Entry has not been read: it stays in the Reading List');
        assertTarget(await snapshot(run), folderId, run);
        await createNode(run, { parentId: folderId, title: e.title, url: e.url });
        await removeEntry(run, e);
        return { archived: url, folderId };
      }),
  } };
}

/** Bookmarks whose title names a names.txt person go to Other bookmarks/Names/<Folder>,
 *  without the model. Bar items and pinned folders stay. Titles are never emitted. */
export async function placeBookmarkNames(run, emit = () => {}) {
  let index = await snapshot(run);
  const other = [...index.values()].find(e => isRoot(e) && e.kind === 'other' && e.parentId === '0');
  if (!other) throw Error('No "Other bookmarks" folder found');
  const folderIn = async (parentId, title) => {
    const found = index.get(parentId).node.children.find(c => !c.url && c.title === title);
    return found ? found.id : (await createNode(run, { parentId, title })).id;
  };
  const matches = [...index.values()].filter(e => e.node.url && !isRoot(e) && folderFor(e.node.title, run.groups) &&
    !run.pinned.has(e.top) && !(index.get(e.parentId).kind === 'bookmarks-bar' && isRoot(index.get(e.parentId))) &&
    !ancestry(index, e.node.id).some(a => a.node.title === NAMES && a.parentId === other.node.id));
  for (const e of matches) {
    const label = folderFor(e.node.title, run.groups);
    const namesId = await folderIn(other.node.id, NAMES);
    index = await snapshot(run);
    const labelId = await folderIn(namesId, label);
    index = await snapshot(run);
    const current = index.get(e.node.id);
    await run.bridge.call('move', { id: e.node.id, parentId: labelId });
    run.log.add({ op: 'bm.move', id: e.node.id, fromParent: current.parentId, fromIndex: current.node.index });
    emit({ tool: 'names.move', args: { to: `Other bookmarks/${NAMES}/${label}/` } });
    index = await snapshot(run);
  }
}

/** Replay bookmark/Reading List journal entries in reverse. Recreated nodes get new ids, so
 *  later (earlier-in-time) entries are remapped. Keeps going past failures and reports them. */
export async function undoChrome(entries, bridge) {
  const remap = new Map();
  const id = x => remap.get(x) ?? x;
  const failed = [];
  let undone = 0;
  for (const e of [...entries].reverse()) {
    try {
      if (e.op === 'bm.create') await bridge.call('remove', { id: id(e.id) });
      else if (e.op === 'bm.move') await bridge.call('move', { id: id(e.id), parentId: id(e.fromParent), index: e.fromIndex });
      else if (e.op === 'bm.remove') {
        const node = await bridge.call('create', { parentId: id(e.parentId), index: e.index, title: e.title, ...(e.url ? { url: e.url } : {}) });
        remap.set(e.id, node.id);
      } else if (e.op === 'rl.remove') await bridge.call('rlAdd', { url: e.url, title: e.title, hasBeenRead: e.hasBeenRead });
      else throw Error(`Unknown op ${e.op}`);
      undone++;
    } catch (error) {
      failed.push({ entry: e, error: error.message });
    }
  }
  return { undone, failed };
}

// --- Plan A: code steps around one model plan (no agent loop) ------------------------------

const isBarChild = (index, e) => { const p = index.get(e.parentId); return !!p && isRoot(p) && p.kind === 'bookmarks-bar'; };
const visibleBookmarks = (index, run) => [...index.values()]
  .filter(e => e.node.url && !isRoot(e) && !hidden(index, e.node.id, run.groups));
const otherRoot = index => {
  const other = [...index.values()].find(e => isRoot(e) && e.kind === 'other' && e.parentId === '0');
  if (!other) throw Error('No "Other bookmarks" folder found');
  return other;
};

export const readTree = run => snapshot(run);

/** Inside Other bookmarks/Dead links: left alone by the plan and by later link checks. */
const inDeadFolder = (index, e) => ancestry(index, e.node.id)
  .some(a => a.node.title === DEAD && !a.node.url && isRoot(index.get(a.parentId)) && index.get(a.parentId).kind === 'other');

/** A folder with this title directly in parentId, created if missing (journaled). */
async function folderIn(run, index, parentId, title) {
  const found = index.get(parentId).node.children.find(c => !c.url && c.title === title);
  return found ? found.id : (await createNode(run, { parentId, title })).id;
}

async function removeById(run, id) {
  const e = (await snapshot(run)).get(id); // fresh: earlier removals shift indexes (undo restores them)
  if (e) await removeNode(run, e);
}

/** Remove same-page copies everywhere (pins included). Kept copy: a Bookmarks-bar child, else one
 *  in a pinned folder, else the oldest. Bar children and hidden bookmarks are never removed. */
export async function dedupe(run, emit = () => {}) {
  const index = await snapshot(run);
  const groups = new Map();
  for (const e of visibleBookmarks(index, run)) {
    const key = normalizeUrl(e.node.url);
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const rank = e => isBarChild(index, e) ? 0 : run.pinned.has(e.top) ? 1 : 2;
  const extra = [];
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    const [keep, ...rest] = copies.sort((a, b) => rank(a) - rank(b) || (a.node.dateAdded ?? 0) - (b.node.dateAdded ?? 0));
    for (const e of rest) if (!isBarChild(index, e)) extra.push({ id: e.node.id, duplicate_of: keep.node.id });
  }
  for (const args of extra) {
    await removeById(run, args.id);
    emit({ tool: 'dedupe.remove', args });
  }
  return extra.length;
}

/** http(s) bookmarks to link-check: not hidden, not a Bookmarks-bar child. Those already in
 *  Dead links are checked again (inDead) so they can leave it. */
export const deadCandidates = (index, run) => visibleBookmarks(index, run)
  .filter(e => !isBarChild(index, e) && /^https?:/i.test(e.node.url))
  .map(e => ({ id: e.node.id, url: e.node.url, inDead: inDeadFolder(index, e) }));

export async function removeIds(run, ids, tool, emit = () => {}) {
  for (const id of ids) {
    await removeById(run, id);
    emit({ tool, args: { id } });
  }
}

/** Move links that need the owner's login to Other bookmarks/Dead links, for review. */
export async function moveToDead(run, ids, emit = () => {}) {
  if (!ids.length) return;
  let index = await snapshot(run);
  const deadId = await folderIn(run, index, otherRoot(index).node.id, DEAD);
  for (const id of ids) {
    index = await snapshot(run); // fresh: earlier moves shift indexes (undo restores them)
    const e = index.get(id);
    if (!e) continue;
    await run.bridge.call('move', { id, parentId: deadId });
    run.log.add({ op: 'bm.move', id, fromParent: e.parentId, fromIndex: e.node.index });
    emit({ tool: 'review.move', args: { id } });
  }
}

/** Bookmarks the plan may move: visible, outside pinned folders, not a Bookmarks-bar child
 *  (bar folders stay; their contents may move), not in Dead links unless `revived` there. */
export const planCandidates = (index, run, revived = new Set()) => visibleBookmarks(index, run)
  .filter(e => !isBarChild(index, e) && !run.pinned.has(e.top) && (!inDeadFolder(index, e) || revived.has(e.node.id)))
  .map(e => ({ id: e.node.id, title: e.node.title, url: e.node.url, folder: folderHint(index, e, run) }));

/** "Work/NLP": folder titles above a bookmark, without the root. */
const folderPath = (index, e) => ancestry(index, e.node.id).slice(1).reverse().map(a => a.node.title).join('/');
/** The current folder as the model may see it: empty when the whole path spells a names.txt name. */
const folderHint = (index, e, run) => {
  const path = folderPath(index, e);
  return inDeadFolder(index, e) || folderFor(path, run.groups) ? '' : path;
};

/** Existing top-level folders the model may add to: pinned folders and Bookmarks-bar folders. */
export const targetFolders = (index, run) => {
  const bar = [...index.values()].filter(e => !e.node.url && isBarChild(index, e)).map(e => e.node);
  const pinned = [...run.pinned].map(id => index.get(id)?.node).filter(n => n && !n.url);
  return [...new Set([...pinned, ...bar])].filter(n => !hidden(index, n.id, run.groups)).map(n => n.title);
};

/** Apply a validated plan (Map id → "Top" | "Top/Sub"). "Top" resolves to a pinned folder with
 *  that title, else a Bookmarks-bar folder, else a folder in Other bookmarks, else a new one
 *  there. Then empty, unpinned folders are removed (bar children and Dead links stay).
 *  Every change is journaled. Returns the number of moves. */
export async function applyPlan(run, plan, emit = () => {}) {
  let index = await snapshot(run);
  const otherId = otherRoot(index).node.id;
  const cache = new Map();
  const usable = title => title !== NAMES && title !== DEAD && !folderFor(title, run.groups);
  const child = (parentId, title) => index.get(parentId).node.children.find(c => !c.url && c.title === title);
  const ensure = async (parentId, title) => {
    const found = child(parentId, title);
    if (found) return found.id;
    const node = await createNode(run, { parentId, title });
    index = await snapshot(run);
    emit({ tool: 'apply.create_folder', args: { title } });
    return node.id;
  };
  const resolve = async path => {
    if (!cache.has(path)) {
      const [top, sub] = path.split('/');
      const named = e => e && !e.node.url && e.node.title === top;
      const existing = [...run.pinned].find(id => named(index.get(id))) ??
        [...index.values()].find(e => named(e) && isBarChild(index, e))?.node.id;
      const topId = existing ?? await ensure(otherId, top);
      cache.set(path, sub ? await ensure(topId, sub) : topId);
    }
    return cache.get(path);
  };

  let moved = 0;
  for (const [id, path] of plan) {
    if (!path.split('/').every(usable)) continue;
    const target = await resolve(path);
    const e = index.get(id);
    if (!e || e.parentId === target || hidden(index, target, run.groups)) continue;
    await run.bridge.call('move', { id, parentId: target });
    run.log.add({ op: 'bm.move', id, fromParent: e.parentId, fromIndex: e.node.index });
    // Mirror the move locally instead of re-reading the whole tree per bookmark.
    const from = index.get(e.parentId).node.children;
    from.splice(e.node.index, 1);
    from.forEach((c, i) => { c.index = i; });
    const to = index.get(target).node.children;
    e.node.index = to.push(e.node) - 1;
    e.parentId = target;
    moved++;
    emit({ tool: 'apply.move', args: { id, to: path } });
  }

  for (;;) {
    index = await snapshot(run);
    const empty = [...index.values()].find(e => !e.node.url && !isRoot(e) && !e.node.children.length &&
      !run.pinned.has(e.top) && !isBarChild(index, e) && !hidden(index, e.node.id, run.groups));
    if (!empty) break;
    await removeNode(run, empty);
    emit({ tool: 'apply.remove_empty_folder', args: { id: empty.node.id } });
  }
  return moved;
}
