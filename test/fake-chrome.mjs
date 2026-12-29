// Test helper (not a test file): in-memory chrome.bookmarks + chrome.readingList.
/** In-memory stand-in for chrome.bookmarks + chrome.readingList, same op names as the panel. */
export function fakeChrome(roots, readingList = []) {
  let next = 100;
  const root = { id: '0', title: '', children: [] };
  const byId = new Map([['0', root]]);
  const add = (parent, spec) => {
    const node = { id: spec.id ?? String(next++), parentId: parent.id, title: spec.title, ...(spec.url ? { url: spec.url } : { children: [] }) };
    if (spec.folderType) node.folderType = spec.folderType;
    byId.set(node.id, node);
    parent.children.push(node);
    for (const c of spec.children ?? []) add(node, c);
    return node;
  };
  for (const r of roots) add(root, r);
  const reindex = n => n.children?.forEach((c, i) => { c.index = i; });
  const detach = node => { const p = byId.get(node.parentId); p.children.splice(p.children.indexOf(node), 1); reindex(p); };
  const rl = readingList.map(e => ({ ...e }));
  const ops = {
    getTree: () => { [...byId.values()].forEach(reindex); return structuredClone([root]); },
    create: ({ parentId, index, title, url }) => {
      const parent = byId.get(parentId);
      const node = add(parent, { title, url });
      if (index != null) { parent.children.pop(); parent.children.splice(index, 0, node); }
      reindex(parent);
      return structuredClone(node);
    },
    move: ({ id, parentId, index }) => {
      const node = byId.get(id); detach(node);
      const parent = byId.get(parentId); node.parentId = parentId;
      parent.children.splice(index ?? parent.children.length, 0, node); reindex(parent);
      return structuredClone(node);
    },
    remove: ({ id }) => {
      const node = byId.get(id);
      if (node.children?.length) throw Error("Can't remove non-empty folder");
      detach(node); byId.delete(id);
    },
    rlQuery: () => structuredClone(rl),
    rlAdd: e => { if (rl.some(x => x.url === e.url)) throw Error('Duplicate URL'); rl.push({ ...e }); },
    rlRemove: ({ url }) => { const i = rl.findIndex(x => x.url === url); if (i < 0) throw Error('No entry'); rl.splice(i, 1); },
  };
  return { bridge: { call: async (op, args) => ops[op](args) }, root, rl };
}

