import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeUrl, bookmarkTools, readingListTools, placeBookmarkNames, undoChrome } from '../host/bookmarks.mjs';
import { journal } from '../host/file-tools.mjs';
import { parseGroups } from '../host/names.mjs';
import { readFileSync } from 'node:fs';
import { fakeChrome } from './fake-chrome.mjs';

/** Tree shape without ids: [title, url?, children?] for exact before/after comparison. */
const shape = n => n.url ? [n.title, n.url] : [n.title, n.children.map(shape)];

const ROOTS = () => [
  { id: '1', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [
    { id: '10', title: 'Gmail', url: 'https://mail.google.com/' },
    { id: '11', title: 'Work', children: [{ id: '12', title: 'Jira', url: 'https://jira.example.com/' }] } ] },
  { id: '2', title: 'Other bookmarks', folderType: 'other', children: [
    { id: '20', title: 'Docs', url: 'https://docs.example.com/a?utm_source=x#top' },
    { id: '21', title: 'Docs again', url: 'http://docs.example.com/a/' },
    { id: '22', title: 'Ana Maria blog', url: 'https://ana.example.com/' },
    { id: '23', title: 'Keep', children: [{ id: '24', title: 'Pinned link', url: 'https://k.example.com/' }] },
    { id: '25', title: 'Empty', children: [] } ] },
  { id: '3', title: 'Mobile bookmarks', folderType: 'mobile', children: [] },
];

async function setup({ pinned = ['23'], readingList = [] } = {}) {
  const chrome = fakeChrome(ROOTS(), readingList);
  const state = await mkdtemp(join(tmpdir(), 'co-bm-'));
  const log = journal(join(state, 'undo.jsonl'));
  const holder = { current: { pinned: new Set(pinned), groups: parseGroups('Family: Ana Maria'), log, bridge: chrome.bridge } };
  const ctx = { signal: new AbortController().signal, progress: async () => {} };
  const bm = bookmarkTools(holder).tools;
  const rl = readingListTools(holder).tools;
  const call = (tools, name, args) => tools[name].execute(args, ctx);
  return { chrome, log, holder, bm: (n, a) => call(bm, n, a), rl: (n, a) => call(rl, n, a) };
}

test('normalizeUrl: utm, fragment, trailing slash and http/https ignored', () => {
  assert.equal(normalizeUrl('http://Docs.example.com/a/?utm_source=x&b=1#top'), 'https://docs.example.com/a?b=1');
  assert.equal(normalizeUrl('https://docs.example.com/a'), normalizeUrl('http://docs.example.com/a/'));
  assert.notEqual(normalizeUrl('https://x.com/a?b=1'), normalizeUrl('https://x.com/a?b=2'));
  assert.equal(normalizeUrl('not a url'), 'not a url');
});

test('list_folder: roots, hides names matches, marks pinned', async () => {
  const { bm } = await setup();
  const roots = await bm('list_folder', { id: '0', offset: 0 });
  assert.deepEqual(roots.entries.map(e => e.title), ['Bookmarks bar', 'Other bookmarks', 'Mobile bookmarks']);
  const other = await bm('list_folder', { id: '2', offset: 0 });
  assert.deepEqual(other.entries.map(e => e.title), ['Docs', 'Docs again', 'Keep', 'Empty']);
  assert.equal(other.entries.find(e => e.title === 'Keep').pinned, true);
});

test('move: bar items, pinned contents, roots and hidden items refused; bar root not a target', async () => {
  const { bm } = await setup();
  await bm('create_folder', { parentId: '2', title: 'Dev' });
  const { results } = await bm('move', { ids: ['10', '24', '2', '22'], parentId: '25' });
  assert.deepEqual(results.map(r => r.ok), [false, false, false, false]);
  const toBar = await bm('move', { ids: ['20'], parentId: '1' });
  assert.equal(toBar.results[0].ok, false);
  const intoPinned = await bm('move', { ids: ['20'], parentId: '23' });
  assert.equal(intoPinned.results[0].ok, true, 'adding into a pinned folder is allowed');
});

test('remove_duplicate: only same normalized URL, never itself', async () => {
  const { bm, chrome } = await setup();
  await assert.rejects(bm('remove_duplicate', { id: '20', duplicate_of: '24' }));
  await assert.rejects(bm('remove_duplicate', { id: '20', duplicate_of: '20' }));
  await bm('remove_duplicate', { id: '21', duplicate_of: '20' });
  assert.ok(!JSON.stringify(chrome.root).includes('Docs again'));
});

test('remove_empty_folder: empty, unpinned folders only', async () => {
  const { bm } = await setup();
  await assert.rejects(bm('remove_empty_folder', { id: '23' }));
  await assert.rejects(bm('remove_empty_folder', { id: '20' }));
  await bm('remove_empty_folder', { id: '25' });
});

test('placeBookmarkNames: matching titles go to Other bookmarks/Names/<Folder>', async () => {
  const { chrome, holder } = await setup();
  await placeBookmarkNames(holder.current);
  const other = chrome.root.children[1];
  const names = other.children.find(c => c.title === 'Names');
  assert.deepEqual(shape(names), ['Names', [['Family', [['Ana Maria blog', 'https://ana.example.com/']]]]]);
});

test('reading list: duplicates by normalized URL; only read items archived to bookmarks', async () => {
  const { rl, chrome } = await setup({ readingList: [
    { url: 'https://a.example.com/x', title: 'A', hasBeenRead: true },
    { url: 'https://a.example.com/x/?utm_medium=y', title: 'A copy', hasBeenRead: false },
    { url: 'https://b.example.com/', title: 'B', hasBeenRead: false },
    { url: 'https://c.example.com/', title: 'Ana Maria news', hasBeenRead: true } ] });
  const listed = await rl('list_entries', { offset: 0 });
  assert.deepEqual(listed.entries.map(e => e.title), ['A', 'A copy', 'B']);
  await assert.rejects(rl('remove_duplicate', { url: 'https://b.example.com/', duplicate_of: 'https://a.example.com/x' }));
  await rl('remove_duplicate', { url: 'https://a.example.com/x/?utm_medium=y', duplicate_of: 'https://a.example.com/x' });
  await assert.rejects(rl('archive_to_bookmarks', { url: 'https://b.example.com/', folderId: '25' }), /not been read/);
  await rl('archive_to_bookmarks', { url: 'https://a.example.com/x', folderId: '25' });
  assert.deepEqual(chrome.rl.map(e => e.title), ['B', 'Ana Maria news']);
  assert.deepEqual(shape(chrome.root.children[1].children.find(c => c.title === 'Empty')), ['Empty', [['A', 'https://a.example.com/x']]]);
});

test('undoChrome: a full run restores bookmarks and reading list exactly', async () => {
  const rlBefore = [{ url: 'https://a.example.com/x', title: 'A', hasBeenRead: true },
    { url: 'https://a.example.com/x/', title: 'A2', hasBeenRead: true }];
  const { bm, rl, chrome, holder, log } = await setup({ readingList: rlBefore });
  const before = shape(chrome.root);
  await placeBookmarkNames(holder.current);
  const dev = await bm('create_folder', { parentId: '2', title: 'Dev' });
  await bm('move', { ids: ['20', '21'], parentId: dev.id });
  await bm('remove_duplicate', { id: '21', duplicate_of: '20' });
  await bm('remove_empty_folder', { id: '25' });
  await rl('remove_duplicate', { url: 'https://a.example.com/x/', duplicate_of: 'https://a.example.com/x' });
  await rl('archive_to_bookmarks', { url: 'https://a.example.com/x', folderId: dev.id });
  assert.notDeepEqual(shape(chrome.root), before);
  const entries = readFileSync(log.path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const report = await undoChrome(entries, chrome.bridge);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(shape(chrome.root), before);
  assert.deepEqual(chrome.rl.map(e => e.url).sort(), rlBefore.map(e => e.url).sort());
});
