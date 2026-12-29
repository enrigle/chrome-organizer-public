import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flatten, placeNames, sweepRoot, undo, journal, fileTools } from '../host/file-tools.mjs';
import { parseGroups } from '../host/names.mjs';

async function tree(spec) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'co-test-')));
  for (const [path, text] of Object.entries(spec)) {
    if (text === null) { await mkdir(join(root, path), { recursive: true }); continue; } // empty dir
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

async function snapshot(dir, prefix = '') {
  const out = [];
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix + e.name;
    if (e.isDirectory()) out.push(rel + '/', ...await snapshot(join(dir, e.name), rel + '/'));
    else out.push(rel);
  }
  return out;
}

async function setup(spec, { pinned = [], names = '' } = {}) {
  const root = await tree(spec);
  const state = await mkdtemp(join(tmpdir(), 'co-state-'));
  const trashDir = await mkdtemp(join(tmpdir(), 'co-trash-'));
  const log = journal(join(state, 'undo.jsonl'));
  const current = { root, pinned: new Set(pinned), groups: parseGroups(names), log, trashDir };
  const tools = fileTools({ current }).tools;
  const ctx = { workspace: root, signal: new AbortController().signal, progress: async () => {},
    sessionId: 's', turnId: 't', callId: 'c' };
  const call = (name, args) => tools[name].execute(args, ctx);
  return { root, current, log, trashDir, call };
}

test('flatten: moves files from unpinned dirs to root, renames clashes, removes empty dirs', async () => {
  const { root, current, log } = await setup({
    'a.txt': 'root', 'x/a.txt': 'nested', 'x/y/b.txt': 'b', 'x/.DS_Store': 'junk',
    'Keep/c.txt': 'c',
  }, { pinned: ['Keep'] });
  await flatten(root, current.pinned, log);
  assert.deepEqual(await snapshot(root), ['a (1).txt', 'a.txt', 'b.txt', 'Keep/', 'Keep/c.txt']);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'root');
});

test('flatten: leaves symlinks, hidden dirs and app bundles intact', async () => {
  const { root, current, log } = await setup({
    'x/.git/HEAD': 'ref', 'x/Tool.app/Contents/info': 'i', 'x/f.txt': 'f',
  });
  await symlink('/etc/hosts', join(root, 'x', 'link'));
  await flatten(root, current.pinned, log);
  const after = await snapshot(root);
  assert.ok(after.includes('f.txt'));
  assert.ok(after.includes('Tool.app/Contents/info'), 'bundle moved as a unit');
  assert.ok(after.includes('x/.git/HEAD'), 'hidden dir untouched');
  assert.ok(after.includes('x/link'), 'symlink untouched');
});

test('placeNames: matching root files go to Names/<Folder>', async () => {
  const { root, current, log } = await setup({ 'recibo Ana María.pdf': 'p', 'other.pdf': 'o' },
    { names: 'Family: Ana Maria' });
  await placeNames(root, current.groups, log);
  assert.deepEqual(await snapshot(root), ['Names/', 'Names/Family/', 'Names/Family/recibo Ana María.pdf', 'other.pdf']);
});

test('sweepRoot: leaves no visible file at the root', async () => {
  const { root, log } = await setup({ 'a.txt': 'a', '.localized': '', 'Docs/b.txt': 'b' });
  await sweepRoot(root, log);
  assert.deepEqual(await snapshot(root), ['.localized', 'Docs/', 'Docs/b.txt', 'Other/', 'Other/a.txt']);
});

test('scoped paths: traversal, absolute and symlink paths rejected', async () => {
  const { root, call } = await setup({ 'a.txt': 'a' });
  await symlink('/etc', join(root, 'etc'));
  for (const path of ['../x', '/etc/hosts', 'a/../../x', 'etc/hosts', ''])
    await assert.rejects(call('read_file', { path }), `rejects ${path}`);
});

test('list_files: hides names matches, Names/, hidden files and symlinks', async () => {
  const { root, call } = await setup({ 'Ana Maria cv.pdf': 'x', 'ok.pdf': 'y', '.hidden': 'h', 'Names/Family/z.pdf': 'z' },
    { names: 'Family: Ana Maria' });
  await symlink('/etc', join(root, 'etc'));
  const listing = await call('list_files', { path: '.', offset: 0 });
  assert.deepEqual(listing.entries.map(e => e.name), ['ok.pdf']);
  assert.equal(listing.next_offset, null);
});

test('read_file: text returned, binary refused with a note', async () => {
  const { root, call } = await setup({ 'n.txt': 'hello' });
  await writeFile(join(root, 'b.pdf'), Buffer.from([0x25, 0x50, 0xff, 0xfe, 0x00]));
  assert.deepEqual(await call('read_file', { path: 'n.txt' }), { text: 'hello' });
  assert.match((await call('read_file', { path: 'b.pdf' })).note, /not UTF-8 text/);
});

test('move_files: never overwrites; pinned sources and Names/ targets refused', async () => {
  const { root, call } = await setup({ 'a.txt': 'new', 'D/a.txt': 'old', 'Keep/k.txt': 'k', 'Names/F/.keep': '' },
    { pinned: ['Keep'] });
  const { results } = await call('move_files', { moves: [
    { from: 'a.txt', to: 'D/a.txt' },
    { from: 'Keep/k.txt', to: 'D/k.txt' },
    { from: 'a.txt', to: 'Names/F/a.txt' },
  ] });
  assert.deepEqual(results.map(r => r.ok), [false, false, false]);
  assert.equal(await readFile(join(root, 'D/a.txt'), 'utf8'), 'old');
  const ok = await call('move_files', { moves: [{ from: 'a.txt', to: 'Keep/a.txt' }] });
  assert.equal(ok.results[0].ok, true, 'adding into a pinned folder is allowed');
});

test('remove_duplicate: only identical content, moved to trash', async () => {
  const { root, trashDir, call } = await setup({ 'a.txt': 'same', 'b.txt': 'same', 'c.txt': 'diff' });
  await assert.rejects(call('remove_duplicate', { path: 'c.txt', duplicate_of: 'a.txt' }));
  await assert.rejects(call('remove_duplicate', { path: 'a.txt', duplicate_of: 'a.txt' }));
  await call('remove_duplicate', { path: 'b.txt', duplicate_of: 'a.txt' });
  assert.deepEqual(await snapshot(root), ['a.txt', 'c.txt']);
  assert.equal((await readdir(trashDir)).length, 1);
});

test('delete_directory: empty only, never pinned or root', async () => {
  const { call } = await setup({ 'E/': null, 'F/x.txt': 'x', 'Keep/': null }, { pinned: ['Keep'] });
  await call('delete_directory', { path: 'E' });
  await assert.rejects(call('delete_directory', { path: 'F' }));
  await assert.rejects(call('delete_directory', { path: 'Keep' }));
  await assert.rejects(call('delete_directory', { path: '.' }));
});

test('undo: a full run restores the original tree', async () => {
  const spec = { 'a.txt': 'a', 'x/a.txt': 'a2', 'x/y/dup.txt': 'a', 'Ana Maria.pdf': 'p', 'Keep/k.txt': 'k' };
  const { root, current, log, call } = await setup(spec, { pinned: ['Keep'], names: 'Family: Ana Maria' });
  const before = await snapshot(root);
  await flatten(root, current.pinned, log);
  await placeNames(root, current.groups, log);
  await call('create_directory', { path: 'Text' });
  await call('move_files', { moves: [{ from: 'a.txt', to: 'Text/a.txt' }] });
  await call('remove_duplicate', { path: 'dup.txt', duplicate_of: 'Text/a.txt' });
  await sweepRoot(root, log);
  assert.notDeepEqual(await snapshot(root), before);
  const report = await undo(log.path);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(await snapshot(root), before);
});

test('case-insensitive volume: another spelling of a pinned folder or Names/ is still refused', async t => {
  const { root, call } = await setup({ 'Keep/k.txt': 'k', 'Names/Family/z.pdf': 'z', 'D/x.txt': 'x' }, { pinned: ['Keep'] });
  const { existsSync } = await import('node:fs');
  if (!existsSync(join(root, 'keep'))) return t.skip('case-sensitive volume: different spellings are different folders');
  const { results } = await call('move_files', { moves: [{ from: 'keep/k.txt', to: 'D/k.txt' }, { from: 'KEEP/k.txt', to: 'D/k2.txt' }] });
  assert.deepEqual(results.map(r => r.ok), [false, false]);
  await assert.rejects(call('delete_directory', { path: 'kEEp' }));
  await assert.rejects(call('list_files', { path: 'names', offset: 0 }), /not available/);
  await assert.rejects(call('list_files', { path: 'NAMES/Family', offset: 0 }), /not available/);
  await assert.rejects(call('read_file', { path: 'names/Family/z.pdf' }), /not available/);
  const moveIn = await call('move_files', { moves: [{ from: 'D/x.txt', to: 'names/x.txt' }] });
  assert.equal(moveIn.results[0].ok, false);
});
