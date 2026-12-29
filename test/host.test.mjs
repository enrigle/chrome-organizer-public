import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { encode, decoder } from '../host/host.mjs';
import { extensionId } from '../host/install.mjs';

test('framing: 4-byte little-endian length + UTF-8 JSON, split and joined chunks', () => {
  const a = encode({ type: 'hello', text: 'ñ' });
  const b = encode({ type: 'stop' });
  assert.equal(a.readUInt32LE(0), a.length - 4);
  const got = [];
  const push = decoder(m => got.push(m));
  const both = Buffer.concat([a, b]);
  push(both.subarray(0, 3)); push(both.subarray(3, a.length + 2)); push(both.subarray(a.length + 2));
  assert.deepEqual(got, [{ type: 'hello', text: 'ñ' }, { type: 'stop' }]);
});

test('extensionId: Chrome scheme, 32 chars a-p, deterministic', () => {
  const key = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA';
  assert.match(extensionId(key), /^[a-p]{32}$/);
  assert.equal(extensionId(key), extensionId(key));
});

function talk(messages, expected, env = {}) {
  return new Promise((resolve, reject) => {
    const host = spawn(process.execPath, ['host/host.mjs'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    const got = [];
    host.stdout.on('data', decoder(m => { got.push(m); if (got.length === expected) host.stdin.end(); }));
    host.on('exit', code => code === 0 ? resolve(got) : reject(Error(`host exit ${code}`)));
    for (const m of messages) host.stdin.write(encode(m));
  });
}

test('host: hello, folders and bad input over the native-messaging protocol', async t => {
  const dir = await mkdtemp(join(homedir(), '.co-host-'));
  t.after(() => rm(dir, { recursive: true }));
  await mkdir(join(dir, 'B')); await mkdir(join(dir, 'A')); await mkdir(join(dir, '.git'));
  const [hello, folders, bad] = await talk([
    { type: 'hello' }, { type: 'folders', dir }, { type: 'folders', dir: '/etc' }], 3);
  assert.equal(hello.type, 'hello');
  assert.equal(hello.home, homedir());
  assert.deepEqual(folders, { type: 'folders', dir, folders: ['A', 'B'] });
  assert.equal(bad.type, 'error');
});

test('host: chat without an open conversation is refused', async () => {
  const [reply] = await talk([{ type: 'chat', text: 'merge A into B' }], 1);
  assert.equal(reply.type, 'error');
  assert.match(reply.message, /No conversation/);
});

test('host: apply without a pending plan is refused; cancel without one is a no-op error', async () => {
  const [apply, cancel] = await talk([{ type: 'apply' }, { type: 'cancel' }], 2);
  assert.equal(apply.type, 'error');
  assert.match(apply.message, /No plan/);
  assert.equal(cancel.type, 'error');
});

test('host: a TAXONOMY_FILE or RULES_FILE that does not exist is an error, not "no list"', async t => {
  const dir = await mkdtemp(join(homedir(), '.co-host-'));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, 'names.txt'), 'Family: Ana Maria\n');
  for (const name of ['TAXONOMY_FILE', 'RULES_FILE']) {
    const env = { STATE_DIR: join(dir, 'state'), NAMES_FILE: join(dir, 'names.txt'), OPENROUTER_API_KEY: 'fake', [name]: join(dir, 'missing.txt') };
    const [reply] = await talk([{ type: 'start', target: 'bookmarks', pinned: [] }], 1, env);
    assert.equal(reply.type, 'error');
    assert.match(reply.message, new RegExp(name));
  }
});
