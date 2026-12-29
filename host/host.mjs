// Native-messaging host: Chrome starts it when the side panel calls connectNative and
// stops it (stdin EOF) when the panel closes. stdout carries ONLY protocol frames.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_FRAME = 1024 * 1024; // Chrome's host→extension limit

/** One frame: 32-bit native-order (little-endian on macOS) length, then UTF-8 JSON. */
export function encode(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME) throw Error(`Message too large (${body.length} bytes)`);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

/** Returns push(chunk): buffers partial input and calls onMessage once per whole frame. */
export function decoder(onMessage) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const size = buffer.readUInt32LE(0);
      onMessage(JSON.parse(buffer.subarray(4, 4 + size).toString('utf8')));
      buffer = buffer.subarray(4 + size);
    }
  };
}

/** Text of an optional list file, or null. A path set through the environment must exist. */
async function readList(envName, defaultPath) {
  const file = process.env[envName] ?? defaultPath;
  if (existsSync(file)) return readFile(file, 'utf8');
  if (process.env[envName]) throw Error(`${envName} points to a file that does not exist: ${file}`);
  return null;
}

async function main() {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  // One harness per state dir (it holds a lock): tests use their own via STATE_DIR.
  const stateDir = process.env.STATE_DIR ?? join(repo, 'state');
  mkdirSync(join(stateDir, 'undo'), { recursive: true });
  const logFile = join(stateDir, 'host.log');
  // Anything printed to stdout would corrupt the protocol: send console output to a file.
  console.log = console.error = (...args) => appendFileSync(logFile, `${new Date().toISOString()} ${args.join(' ')}\n`);
  // Both files load; the first one to set a variable wins (loadEnvFile never overrides).
  // So the repo .env can set MODEL_ID while the key stays in downloads-sorter's .env.
  for (const f of [join(repo, '.env'), join(repo, '../downloads-sorter/.env')]) if (existsSync(f)) process.loadEnvFile(f);

  // Loaded after the env file: organize.mjs reads MODEL_ID at import time.
  const { startHarness, organizeFiles, organizeChrome, organizeBookmarks, applyBookmarkPlan, reviseBookmarkPlan, continueChat,
    checkFolder, MODEL, PLAN_MODEL } = await import('./organize.mjs');
  const { parseRules, parseTaxonomy } = await import('./plan.mjs');
  const { undoChrome } = await import('./bookmarks.mjs');
  const { undo, isPackage } = await import('./file-tools.mjs');
  const { loadGroups } = await import('./names.mjs');

  const send = message => process.stdout.write(encode(message));
  let harnessStart = null; // started on the first run; it is slow and needs the key
  let session = null;      // session of the turn in progress, for Stop
  let conversation = null; // last Organize/Refine, open for chat until a new run, Undo or exit
  let running = false;
  let pendingPlan = null;  // Bookmarks plan shown in the panel, waiting for Apply or Cancel
  let abort = null;        // Stop for the Bookmarks pipeline (no agent session there)

  async function loadRules() {
    const text = await readList('RULES_FILE', join(repo, 'rules.txt'));
    return text === null ? [] : parseRules(text);
  }

  async function loadTaxonomy() {
    const text = await readList('TAXONOMY_FILE', join(repo, 'taxonomy.txt'));
    return text === null ? null : parseTaxonomy(text);
  }

  async function closeConversation() {
    const old = conversation;
    conversation = null;
    await old?.session.close().catch(error => console.error('session close failed:', error.message));
  }

  // Chrome calls run in the panel: send {type:'op'}, await the matching {type:'opResult'}.
  const OP_TIMEOUT_MS = 30_000;
  const pending = new Map();
  let nextOp = 1;
  const bridge = { call: (op, args = {}) => new Promise((resolve, reject) => {
    const id = nextOp++;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`Chrome call ${op} timed out`)); }, OP_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    send({ type: 'op', id, op, args });
  }) };
  function settle({ id, result, error }) {
    const p = pending.get(id);
    if (!p) return console.error('opResult for unknown id', id);
    pending.delete(id);
    clearTimeout(p.timer);
    if (error) p.reject(Error(error)); else p.resolve(result);
  }

  async function startRun(msg) {
    if (running) throw Error('A run is already in progress');
    if (!['files', 'bookmarks', 'readinglist'].includes(msg.target)) throw Error(`Unknown target ${msg.target}`);
    if (!process.env.OPENROUTER_API_KEY) throw Error('OPENROUTER_API_KEY is not set in .env');
    running = true;
    pendingPlan = null;
    try {
      await closeConversation();
      const groups = await loadGroups(process.env.NAMES_FILE ?? join(repo, '../downloads-sorter/names.txt'));
      if (msg.target === 'bookmarks') { // code pipeline + one plan request: no harness needed
        abort = new AbortController();
        pendingPlan = await organizeBookmarks({ bridge, pinned: msg.pinned ?? [], request: msg.request ?? '', groups,
          rules: await loadRules(), taxonomy: await loadTaxonomy(), stateDir, emit: send, signal: abort.signal });
        return;
      }
      harnessStart ??= startHarness(stateDir);
      const { files, chrome } = await harnessStart;
      const mode = msg.mode === 'refine' ? 'refine' : 'organize';
      const common = { pinned: msg.pinned ?? [], request: msg.request ?? '', groups, stateDir, mode, emit: send,
        onSession: s => { session = s; } };
      conversation = msg.target === 'files'
        ? await organizeFiles({ ...common, files, dir: msg.dir })
        : await organizeChrome({ ...common, chrome, target: msg.target, bridge });
    } finally {
      running = false;
      session = null;
      abort = null;
    }
  }

  async function applyPlan() {
    if (running) throw Error('Wait for the run to finish');
    if (!pendingPlan) throw Error('No plan to apply: run Organize first');
    const plan = pendingPlan;
    pendingPlan = null;
    running = true;
    try {
      await applyBookmarkPlan(plan, send);
    } finally {
      running = false;
    }
  }

  function cancelPlan() {
    if (running) throw Error('Wait for the current step to finish');
    if (!pendingPlan) throw Error('No plan to cancel');
    const { log, backup } = pendingPlan;
    pendingPlan = null;
    send({ type: 'done', status: 'cancelled', failure: null, providerError: null, limitReached: null, undoLog: log.path, backup });
  }

  /** Chat while a Bookmarks plan waits: change the plan, nothing moves. */
  async function revisePlan(message) {
    running = true;
    abort = new AbortController();
    const { signal } = abort;
    try {
      await reviseBookmarkPlan(pendingPlan, message, { emit: send, signal });
    } catch (error) {
      throw signal.aborted ? Error('Stopped. The plan did not change.') : error;
    } finally {
      running = false;
      abort = null;
    }
  }

  async function chat(text) {
    if (running) throw Error('Wait for the current turn to finish');
    if (!conversation && !pendingPlan) throw Error('No conversation: run Organize or Refine first');
    if (typeof text !== 'string' || !text.trim()) throw Error('Type a message first');
    if (pendingPlan) return revisePlan(text.trim());
    running = true;
    session = conversation.session;
    try {
      await continueChat(conversation, text.trim(), send);
    } finally {
      running = false;
      session = null;
    }
  }

  async function undoRun(path) {
    if (running) throw Error('Wait for the run to finish before undoing');
    await closeConversation(); // the agent's memory no longer matches the tree
    pendingPlan = null;
    const undoDir = await realpath(join(stateDir, 'undo'));
    const file = await realpath(resolve(String(path)));
    if (!file.startsWith(undoDir + sep) || !file.endsWith('.jsonl')) throw Error('Not an undo journal of this app');
    if (file.slice(undoDir.length + 1).startsWith('files-')) return undo(file);
    running = true; // undo through the panel takes a while; block new runs meanwhile
    try {
      const entries = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
      return await undoChrome(entries, bridge);
    } finally {
      running = false;
    }
  }

  async function handle(msg) {
    switch (msg?.type) {
      case 'hello': return send({ type: 'hello', home: homedir(), model: MODEL, planModel: PLAN_MODEL });
      case 'folders': {
        const root = await checkFolder(msg.dir, stateDir);
        const entries = await readdir(root, { withFileTypes: true });
        const folders = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !isPackage(e.name) && e.name !== 'Names')
          .map(e => e.name).sort((a, b) => a.localeCompare(b));
        return send({ type: 'folders', dir: root, folders });
      }
      case 'start':
        // Not awaited: stop must be handled while the run streams.
        startRun(msg).catch(error => send({ type: 'error', message: error.message }));
        return;
      case 'chat':
        chat(msg.text).catch(error => send({ type: 'error', message: error.message }));
        return;
      case 'apply':
        applyPlan().catch(error => send({ type: 'error', message: error.message }));
        return;
      case 'cancel': return cancelPlan();
      case 'stop':
        if (session) return session.cancel();
        return abort?.abort();
      case 'undo': return send({ type: 'undone', report: await undoRun(msg.log) });
      default: throw Error(`Unknown message ${JSON.stringify(msg?.type)}`);
    }
  }

  let queue = Promise.resolve();
  process.stdin.on('data', decoder(msg => {
    if (msg?.type === 'opResult') return settle(msg); // never queued: queued work may be waiting on it
    queue = queue.then(() => handle(msg)).catch(error => {
      console.error('handle failed:', error.stack);
      send({ type: 'error', message: error.message });
    });
  }));
  process.stdin.on('end', async () => {
    // Panel closed: cancel any run, stop the harness, exit.
    try {
      await session?.cancel();
      abort?.abort();
      await queue;
      await closeConversation();
      if (harnessStart) await (await harnessStart).harness.shutdown();
    } catch (error) {
      console.error('shutdown failed:', error.stack);
      process.exitCode = 1;
    }
    // macOS pipes are async: exit only after pending frames are flushed.
    process.stdout.write('', () => process.exit());
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  main().catch(error => { console.error(error.stack); process.exitCode = 1; });
