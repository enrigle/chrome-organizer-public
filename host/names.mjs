// Port of the names.txt rule in downloads-sorter/sorter.py. Names never reach the model.
import { readFile } from 'node:fs/promises';

/** Lowercase, accent-free word and number tokens: "OMAÑA_2023" -> ["omana", "2023"]. */
export function tokens(text) {
  const plain = text.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase();
  return plain.match(/[a-z]+|\d+/g) ?? [];
}

const safeLabel = label => label && label !== '.' && label !== '..' &&
  !label.startsWith('.') && !/[/\\\0]/.test(label);

/** "Folder: alias, alias" or a plain name per line; a plain line is its own folder. */
export function parseGroups(text) {
  const groups = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const [label, rest] = line.includes(':')
      ? [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1)]
      : [line, line];
    const aliases = rest.split(',').map(tokens).filter(t => t.length);
    if (!safeLabel(label) || !aliases.length)
      throw Error(`Bad names.txt line: ${JSON.stringify(raw)}. Use 'Folder: alias, alias'.`);
    groups.push({ label, aliases });
  }
  return groups;
}

/** Refuse to run without names: an empty list would send every name to the model. */
export async function loadGroups(path) {
  const groups = parseGroups(await readFile(path, 'utf8'));
  if (!groups.length) throw Error(`${path} has no names. Add one person name per line.`);
  return groups;
}

const contains = (t, alias) => t.some((_, i) => alias.every((w, j) => t[i + j] === w));

/** Label of the FIRST group whose alias appears as whole contiguous words; null if none. */
export function folderFor(name, groups) {
  const t = tokens(name);
  return groups.find(g => g.aliases.some(a => contains(t, a)))?.label ?? null;
}
