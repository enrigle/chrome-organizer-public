import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFolder } from '../host/organize.mjs';

test('checkFolder: only real folders inside home, never home or the state dir', async t => {
  const base = await mkdtemp(join(homedir(), '.co-check-'));
  t.after(() => rm(base, { recursive: true }));
  const state = join(base, 'state');
  await mkdir(join(state, 'inner'), { recursive: true });
  await mkdir(join(base, 'ok'));
  assert.equal(await checkFolder(join(base, 'ok'), state), join(base, 'ok'));
  await assert.rejects(checkFolder(homedir(), state));
  await assert.rejects(checkFolder(await mkdtemp(join(tmpdir(), 'co-out-')), state));
  await assert.rejects(checkFolder('relative/path', state));
  await assert.rejects(checkFolder(join(state, 'inner'), state));
  await assert.rejects(checkFolder(state, state));
});

test('readableErrors: a refusal becomes a tool result the agent can read; abort still throws', async () => {
  const { readableErrors } = await import('../host/organize.mjs');
  const reg = readableErrors({ namespace: 'x', tools: {
    ok: { description: '', inputSchema: {}, execute: async () => ({ done: true }) },
    no: { description: '', inputSchema: {}, execute: async () => { throw Error('Roots cannot change'); } },
  } });
  const ctx = { signal: new AbortController().signal };
  assert.deepEqual(await reg.tools.ok.execute({}, ctx), { done: true });
  assert.deepEqual(await reg.tools.no.execute({}, ctx), { ok: false, error: 'Roots cannot change' });
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(reg.tools.no.execute({}, { signal: aborted.signal }));
});

/** A session whose turn ends at once with `status`; records what the tools would see. */
function fakeSession(status, holder, seen) {
  return { send: async text => {
    seen.push({ text, ctx: holder.current });
    return { events: () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ status, finalOutput: 'ok' }) }) };
  } };
}

test('continueChat: same journal, holder set only during the turn, sweep only when completed', async t => {
  const { continueChat } = await import('../host/organize.mjs');
  const { journal } = await import('../host/file-tools.mjs');
  const { writeFile, readdir } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'co-chat-'));
  t.after(() => rm(root, { recursive: true }));
  const holder = { current: null };
  const seen = [];
  const ctx = { root, log: journal(join(root, '.undo', 'files-x.jsonl')) };
  const conv = { target: 'files', holder, ctx, sweep: true, extra: {}, session: fakeSession('failed', holder, seen) };
  await writeFile(join(root, 'loose.txt'), 'x');

  const events = [];
  await continueChat(conv, 'merge A into B', e => events.push(e));
  assert.equal(seen[0].text, 'merge A into B');
  assert.equal(seen[0].ctx, ctx);
  assert.equal(holder.current, null);
  assert.ok((await readdir(root)).includes('loose.txt'), 'no sweep after a failed turn');
  const done = events.find(e => e.type === 'done');
  assert.equal(done.undoLog, ctx.log.path);

  conv.session = fakeSession('completed', holder, seen);
  await continueChat(conv, 'again', () => {});
  assert.deepEqual(await readdir(join(root, 'Other')), ['loose.txt']);

  conv.sweep = false; // refine conversations never sweep
  await writeFile(join(root, 'new.txt'), 'y');
  await continueChat(conv, 'only this', () => {});
  assert.ok((await readdir(root)).includes('new.txt'));
});
