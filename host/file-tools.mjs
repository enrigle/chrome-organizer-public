// Scoped filesystem tools for the files agent, plus the deterministic steps around it
// (flatten, names placement, sweep) and a journal that undo replays in reverse.
// Path guard and non-overwriting move adapted from the openworker-harness-builder skill
// (assets/local-script/file-tools.mjs). Application-level scope, not OS isolation.
import { lstat, realpath, readdir, readFile, mkdir, rmdir, link, unlink, rename } from 'node:fs/promises';
import { appendFileSync, mkdirSync, readFileSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { folderFor } from './names.mjs';

const PAGE = 200;
const MAX_MOVES = 50;
const MAX_READ = 64 * 1024;
const NAMES = 'Names';
// ponytail: fixed list of macOS bundle extensions; extend if another bundle type gets split.
const PACKAGE = /\.(app|bundle|framework|pkg|mpkg|rtfd|photoslibrary|xcodeproj|key|pages|numbers)$/i;

export const isPackage = name => PACKAGE.test(name);
const hidden = name => name.startsWith('.');

// --- journal / undo ---------------------------------------------------------------------

/** Append-only JSONL of absolute-path operations. Sync writes keep the order exact. */
export function journal(path) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, ''); // exists from the start: undo works even if nothing changed yet
  return { path, add: entry => appendFileSync(path, JSON.stringify(entry) + '\n') };
}

/** Replay a journal in reverse. Keeps going past failures and reports each one. */
export async function undo(path) {
  const entries = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).reverse();
  const failed = [];
  let undone = 0;
  for (const e of entries) {
    try {
      if (e.op === 'move' || e.op === 'trash') await moveExclusive(e.to, e.from);
      else if (e.op === 'mkdir') await rmdir(e.path);
      else if (e.op === 'rmdir') await mkdir(e.path);
      else throw Error(`Unknown op ${e.op}`);
      undone++;
    } catch (error) {
      failed.push({ entry: e, error: error.message });
    }
  }
  return { undone, failed };
}

// --- primitives -------------------------------------------------------------------------

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** "a.txt" -> "a (1).txt", "a (2).txt"... first name not taken in dir. */
export async function freeName(dir, name) {
  const ext = isPackage(name) || hidden(name) ? '' : extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (let n = 1; await exists(join(dir, candidate)); n++) candidate = `${base} (${n})${ext}`;
  return candidate;
}

/** Move a file (exclusive hard link, then unlink) or a bundle dir (rename). Never overwrites. */
export async function moveExclusive(from, to) {
  const stat = await lstat(from);
  if (stat.isFile()) {
    await link(from, to); // EEXIST if the destination exists
    try { await unlink(from); }
    catch (error) { throw Error(`Copied to ${to} but could not remove ${from}: ${error.message}. Inspect both.`); }
  } else if (stat.isDirectory() && isPackage(basename(from))) {
    if (await exists(to)) throw Error(`Destination exists: ${to}`);
    await rename(from, to); // ponytail: check-then-rename race; fine for a single-user folder
  } else {
    throw Error(`Not a regular file or bundle: ${from}`);
  }
}

async function move(from, to, log) {
  await moveExclusive(from, to);
  log.add({ op: 'move', from, to });
}

/** mkdir -p that journals each level it creates, so undo removes exactly those. */
async function ensureDir(path, log) {
  if (await exists(path)) return;
  await ensureDir(dirname(path), log);
  await mkdir(path);
  log.add({ op: 'mkdir', path });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Visible, movable root-level items: regular files and bundles, no hidden or symlinks. */
async function looseItems(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter(e => !hidden(e.name) &&
    (e.isFile() || (e.isDirectory() && isPackage(e.name)))).map(e => e.name);
}

// --- deterministic steps ----------------------------------------------------------------

/** Move every file under unpinned top-level dirs to the root, then remove emptied dirs.
 *  Symlinks, hidden dirs/files stay; .DS_Store is deleted; bundles move as a unit. */
export async function flatten(root, pinned, log, emit = () => {}) {
  const kept = [];
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.name === '.DS_Store' && e.isFile()) { await unlink(path); continue; }
      if (hidden(e.name)) continue;
      if (e.isDirectory() && !isPackage(e.name)) { await walk(path); continue; }
      if (!e.isFile() && !e.isDirectory()) continue;
      const to = join(root, await freeName(root, e.name));
      await move(path, to, log);
      emit({ tool: 'flatten.move', args: { from: relative(root, path), to: relative(root, to) } });
    }
    try {
      await rmdir(dir);
      log.add({ op: 'rmdir', path: dir });
      emit({ tool: 'flatten.remove_dir', args: { path: relative(root, dir) } });
    } catch (error) {
      if (error.code !== 'ENOTEMPTY') throw error;
      kept.push(relative(root, dir)); // left-over hidden files or symlinks
    }
  }
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (e.isDirectory() && !hidden(e.name) && !isPackage(e.name) && e.name !== NAMES && !pinned.has(e.name))
      await walk(join(root, e.name));
  }
  return { kept };
}

/** Root files whose name contains a names.txt person go to Names/<Folder>, offline. */
export async function placeNames(root, groups, log, emit = () => {}) {
  for (const name of await looseItems(root)) {
    const label = folderFor(name, groups);
    if (!label) continue;
    const dir = join(root, NAMES, label);
    await ensureDir(dir, log);
    await move(join(root, name), join(dir, await freeName(dir, name)), log);
    emit({ tool: 'names.move', args: { to: `${NAMES}/${label}/` } }); // file name withheld
  }
}

/** Anything still loose at the root goes to Other/, so every file ends in a subfolder. */
export async function sweepRoot(root, log, emit = () => {}) {
  const dir = join(root, 'Other');
  for (const name of await looseItems(root)) {
    await ensureDir(dir, log);
    const to = join(dir, await freeName(dir, name));
    await move(join(root, name), to, log);
    emit({ tool: 'sweep.move', args: { from: name, to: relative(root, to) } });
  }
}

// --- agent tools ------------------------------------------------------------------------

/** Resolve a model-supplied relative path inside root; reject traversal and symlinks. */
async function scoped(root, value, { missingLeaf = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\0') || isAbsolute(value) ||
      value.includes('\\') || value.split('/').some(part => part === '..' || part === ''))
    throw Error('Use a relative path inside the selected folder');
  const path = resolve(root, value);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Outside the selected folder');
  const parts = rel ? rel.split(sep) : [];
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw Error('Symlinks are not allowed');
      if (i < parts.length - 1 && !stat.isDirectory()) throw Error('Parent is not a directory');
    } catch (error) {
      if (error.code === 'ENOENT' && missingLeaf && i === parts.length - 1) return { path, parts };
      throw error;
    }
  }
  return { path, parts };
}

/** Is the root entry `part` (as the model typed it) the same entry on disk as `name`?
 *  Compares identity, not spelling: macOS volumes ignore case and Unicode normalization,
 *  so "names" opens Names/ and "keep" opens a pinned Keep/. */
async function sameEntry(root, part, name) {
  if (part === name) return true;
  try {
    const [a, b] = await Promise.all([lstat(join(root, part)), lstat(join(root, name))]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false; // one of them does not exist: not the same entry
  }
}

/** Hidden from the agent: dotfiles, Names/, and anything naming a names.txt person. */
async function assertVisible(parts, run) {
  if (parts.some(p => hidden(p) || folderFor(p, run.groups)) || (parts.length && await sameEntry(run.root, parts[0], NAMES)))
    throw Error('Path not available');
}
async function assertUnpinned(parts, run) {
  if (!parts.length) return;
  for (const pin of run.pinned)
    if (await sameEntry(run.root, parts[0], pin)) throw Error(`${pin} is pinned: its contents stay`);
}

/** Registration for harness.registerTools. `holder.current` is the active run:
 *  { root, pinned:Set, groups, log, trashDir }; tools refuse when none is active. */
export function fileTools(holder) {
  const schema = (properties, required = Object.keys(properties)) =>
    ({ type: 'object', properties, required, additionalProperties: false });
  const string = { type: 'string' };
  const tool = (description, inputSchema, execute) => ({ description, inputSchema,
    async execute(args, context) {
      context.signal.throwIfAborted();
      const run = holder.current;
      if (!run) throw Error('No organize run is active');
      if (await realpath(context.workspace) !== run.root) throw Error('Wrong workspace');
      return execute(args, run);
    } });
  return { namespace: 'files', tools: {
    list_files: tool(`List one folder (. = root), ${PAGE} entries per page, sorted by name.`,
      schema({ path: string, offset: { type: 'integer', minimum: 0 } }), async ({ path, offset }, run) => {
        const { path: dir, parts } = await scoped(run.root, path);
        if (parts.length) await assertVisible(parts, run);
        const entries = (await readdir(dir, { withFileTypes: true }))
          .filter(e => !e.isSymbolicLink() && !hidden(e.name) && !folderFor(e.name, run.groups) &&
            !(parts.length === 0 && e.name === NAMES))
          .sort((a, b) => a.name.localeCompare(b.name));
        const page = await Promise.all(entries.slice(offset, offset + PAGE).map(async e => {
          const stat = await lstat(join(dir, e.name));
          const type = e.isDirectory() ? (isPackage(e.name) ? 'package' : 'dir') : 'file';
          return { name: e.name, type, size: stat.size, modified: stat.mtime.toISOString().slice(0, 10),
            ...(parts.length === 0 && run.pinned.has(e.name) ? { pinned: true } : {}) };
        }));
        return { entries: page, next_offset: offset + PAGE < entries.length ? offset + PAGE : null };
      }),
    read_file: tool('Read a UTF-8 text file up to 64 KiB. PDFs and binaries: decide from name and metadata.',
      schema({ path: string }), async ({ path }, run) => {
        const { path: file, parts } = await scoped(run.root, path);
        await assertVisible(parts, run);
        const stat = await lstat(file);
        if (!stat.isFile()) throw Error('Not a regular file');
        if (stat.size > MAX_READ) return { note: 'Larger than 64 KiB; decide from name and metadata' };
        const bytes = await readFile(file);
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          if (text.includes('\0')) throw Error('NUL byte');
          return { text };
        } catch {
          return { note: 'File is not UTF-8 text; decide from name and metadata' };
        }
      }),
    create_directory: tool('Create one folder; its parent must exist.',
      schema({ path: string }), async ({ path }, run) => {
        const { path: dir, parts } = await scoped(run.root, path, { missingLeaf: true });
        await assertVisible(parts, run);
        await mkdir(dir);
        run.log.add({ op: 'mkdir', path: dir });
        return { created: path };
      }),
    delete_directory: tool('Remove an EMPTY folder. Pinned folders cannot be removed.',
      schema({ path: string }), async ({ path }, run) => {
        const { path: dir, parts } = await scoped(run.root, path);
        if (!parts.length) throw Error('Cannot remove the selected folder itself');
        await assertVisible(parts, run);
        await assertUnpinned(parts, run);
        await rmdir(dir);
        run.log.add({ op: 'rmdir', path: dir });
        return { removed: path };
      }),
    move_files: tool(`Move up to ${MAX_MOVES} files or bundles. "to" is the full new path; its folder must exist. Never overwrites. Files inside pinned folders stay; adding into them is fine.`,
      schema({ moves: { type: 'array', maxItems: MAX_MOVES, minItems: 1,
        items: schema({ from: string, to: string }) } }), async ({ moves }, run) => {
        const results = [];
        for (const { from, to } of moves) {
          try {
            const src = await scoped(run.root, from);
            const dst = await scoped(run.root, to, { missingLeaf: true });
            await assertVisible(src.parts, run);
            await assertVisible(dst.parts, run);
            await assertUnpinned(src.parts, run);
            await move(src.path, dst.path, run.log);
            results.push({ from, to, ok: true });
          } catch (error) {
            results.push({ from, to, ok: false, error: error.message });
          }
        }
        return { results };
      }),
    remove_duplicate: tool('Send "path" to the Trash if its content is byte-identical to "duplicate_of".',
      schema({ path: string, duplicate_of: string }), async ({ path, duplicate_of }, run) => {
        const dup = await scoped(run.root, path);
        const keep = await scoped(run.root, duplicate_of);
        await assertVisible(dup.parts, run);
        await assertVisible(keep.parts, run);
        await assertUnpinned(dup.parts, run);
        if (dup.path === keep.path) throw Error('A file is not a duplicate of itself');
        const [a, b] = await Promise.all([lstat(dup.path), lstat(keep.path)]);
        if (!a.isFile() || !b.isFile()) throw Error('Both must be regular files');
        if (a.size !== b.size || await sha256(dup.path) !== await sha256(keep.path))
          throw Error('Contents differ: not a duplicate');
        const to = join(run.trashDir, await freeName(run.trashDir, basename(dup.path)));
        await moveExclusive(dup.path, to); // EXDEV if the Trash is on another volume
        run.log.add({ op: 'trash', from: dup.path, to });
        return { trashed: path };
      }),
  } };
}
