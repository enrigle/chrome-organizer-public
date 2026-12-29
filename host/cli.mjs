// Phase-1 test driver: run the Files organizer from a terminal.
//   node --env-file=.env host/cli.mjs <folder> [--pin A,B] [--request "text"]
//   node host/cli.mjs --undo <journal.jsonl>
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { loadGroups } from './names.mjs';
import { undo } from './file-tools.mjs';
import { startHarness, organizeFiles } from './organize.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  pin: { type: 'string', default: '' }, request: { type: 'string', default: '' }, undo: { type: 'string' } } });

if (values.undo) {
  console.log(await undo(resolve(values.undo)));
} else {
  if (positionals.length !== 1) throw Error('Usage: cli.mjs <folder> [--pin A,B] [--request text]');
  if (!process.env.OPENROUTER_API_KEY) throw Error('Set OPENROUTER_API_KEY (node --env-file=.env)');
  const groups = await loadGroups(process.env.NAMES_FILE ?? join(repo, '../downloads-sorter/names.txt'));
  const stateDir = join(repo, 'state');
  const { harness, files } = await startHarness(stateDir);
  let session;
  const stop = () => void session?.cancel().catch(error => console.error('cancel failed:', error.message));
  process.on('SIGINT', stop);
  let lastText = '';
  try {
    await organizeFiles({ files, dir: resolve(positionals[0]), pinned: values.pin.split(',').filter(Boolean),
      request: values.request, groups, stateDir, trashDir: process.env.TRASH_DIR,
      onSession: s => { session = s; },
      emit: row => {
        if (row.type === 'text') { lastText = row.text; return; }
        console.log(row.type === 'tool' ? `${row.status.padEnd(7)} ${row.tool ?? ''} ${row.args ? JSON.stringify(row.args) : ''}` : JSON.stringify(row));
      } });
    console.log('\n' + lastText);
  } finally {
    process.off('SIGINT', stop);
    await harness.shutdown();
  }
}
