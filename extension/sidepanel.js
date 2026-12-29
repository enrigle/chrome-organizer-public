// Side panel: talks to the native host, shows every tool call, and executes the primitive
// Chrome calls the host asks for (all bookmark rules live in the host). textContent only.
const HOST = 'local.chrome_organizer';
const $ = id => document.getElementById(id);
const rows = new Map(); // callId -> <li>
let port = null;
let loaded = null;    // Organize stays off until pins were loaded for the current target/folder
let stopping = false; // the SDK reports a cancelled run as 'failed'; say 'stopped' instead
let runTarget = null; // target of the run in progress, for its undo journal
let chatOpen = false; // the host keeps the last conversation open until a new run, Undo or exit

const target = () => $('target').value;
const loadKey = () => target() === 'files' ? $('dir').value : target();
const undoKey = t => `lastUndo:${t}`;

// --- Chrome calls requested by the host --------------------------------------------------
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const OPS = {
  getTree: () => chrome.bookmarks.getTree(),
  create: a => chrome.bookmarks.create(pick(a, ['parentId', 'index', 'title', 'url'])),
  move: a => chrome.bookmarks.move(a.id, pick(a, ['parentId', 'index'])),
  remove: a => chrome.bookmarks.remove(a.id),
  rlQuery: () => chrome.readingList.query({}),
  rlAdd: a => chrome.readingList.addEntry(pick(a, ['url', 'title', 'hasBeenRead'])),
  rlRemove: a => chrome.readingList.removeEntry({ url: a.url }),
};

async function runOp({ id, op, args }) {
  try {
    if (!OPS[op]) throw Error(`Unknown op ${op}`);
    port?.postMessage({ type: 'opResult', id, result: (await OPS[op](args)) ?? null });
  } catch (error) {
    port?.postMessage({ type: 'opResult', id, error: error.message });
  }
}

// --- connection ---------------------------------------------------------------------------
function connect() {
  const p = chrome.runtime.connectNative(HOST);
  p.onMessage.addListener(onMessage);
  p.onDisconnect.addListener(() => {
    status(`Host disconnected: ${chrome.runtime.lastError?.message ?? 'no reason given'}`, true);
    port = null;
    chatOpen = false;
    $('planBox').hidden = true; // the host held the plan
    setRunning(false);
  });
  p.postMessage({ type: 'hello' });
  return p;
}

function send(message) {
  port ??= connect();
  port.postMessage(message);
}

// --- UI -----------------------------------------------------------------------------------
function status(text, error = false) {
  $('status').textContent = text;
  $('status').className = error ? 'error' : '';
}

function setRunning(running) {
  $('organize').disabled = running || loaded !== loadKey();
  $('refine').disabled = $('organize').disabled || target() === 'bookmarks'; // bookmarks: plan + preview instead
  $('chat').disabled = $('send').disabled = running || !chatOpen;
  $('load').disabled = running;
  $('target').disabled = running;
  $('undo').disabled = running;
  $('stop').disabled = !running;
}

function showTarget() {
  const files = target() === 'files';
  $('dirRow').hidden = !files;
  $('pinsLabel').textContent = files
    ? 'Pinned folders (kept as they are; unchecked ones get flattened)'
    : 'Pinned bookmark folders (kept as they are; unchecked ones may be restructured)';
  $('pins').textContent = 'Load folders first.';
  loaded = null;
  chatOpen = false; // a new run replaces the conversation; chat belongs to runTarget only
  setRunning(false);
}

/** A plain row that marks who spoke: the start of a turn. */
function turnRow(text) {
  const li = document.createElement('li');
  li.className = 'turn';
  li.textContent = text;
  $('activity').append(li);
  li.scrollIntoView({ block: 'nearest' });
}

function upsertRow({ callId, tool, args, status: state }) {
  let li = rows.get(callId);
  if (!li) {
    li = document.createElement('li');
    rows.set(callId, li);
    $('activity').append(li);
  }
  if (tool) li.textContent = `${tool} ${args == null ? '' : JSON.stringify(args)}`;
  li.className = state;
  li.scrollIntoView({ block: 'nearest' });
}

/** items: [{ value, label }], all checked (pinned) by default. */
function renderPins(items) {
  const box = $('pins');
  box.replaceChildren();
  if (!items.length) box.textContent = 'No folders.';
  for (const { value, label } of items) {
    const row = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    input.value = value;
    row.append(input, ` ${label}`);
    box.append(row);
  }
}

/** Top-level bookmark folders: direct folder children of each root (bar, other, mobile). */
async function loadBookmarkPins() {
  const [root] = await chrome.bookmarks.getTree();
  const items = root.children.flatMap(r => (r.children ?? []).filter(c => !c.url)
    .map(c => ({ value: c.id, label: `${r.title} / ${c.title}` })));
  renderPins(items);
  loaded = loadKey();
  setRunning(false);
}

function onMessage(m) {
  switch (m.type) {
    case 'op': runOp(m); break;
    case 'hello':
      if (!$('dir').value) $('dir').value = `${m.home}/Downloads`;
      status(`Connected. Model: ${m.model} (bookmarks plan: ${m.planModel})`);
      break;
    case 'folders':
      $('dir').value = m.dir;
      renderPins(m.folders.map(f => ({ value: f, label: f })));
      loaded = loadKey();
      setRunning(false);
      break;
    case 'phase': status(`Running: ${m.phase}`); break;
    case 'tool': upsertRow(m); break;
    case 'text': $('summary').textContent = m.text; break;
    case 'journal': localStorage.setItem(undoKey(runTarget), m.undoLog); break; // Undo works from the first change
    case 'plan': showPlan(m.summary); break;
    case 'done': {
      $('planBox').hidden = true;
      localStorage.setItem(undoKey(runTarget), m.undoLog);
      const why = m.providerError ? ` (${m.providerError.category}, HTTP ${m.providerError.httpStatus ?? '?'})` :
        m.limitReached ? ' (limit reached)' : m.failure && typeof m.failure === 'string' ? ` (${m.failure})` : '';
      if (stopping) status('Stopped. Changes made so far stay; use Undo to reverse them.');
      else status(`Finished: ${m.status}${why}. Undo journal saved${m.backup ? ', backup written' : ''}.`, m.status !== 'completed');
      stopping = false;
      chatOpen = runTarget !== 'bookmarks'; // bookmarks have no agent session to chat with
      loaded = null; // contents changed: reload pins before the next run
      setRunning(false);
      break;
    }
    case 'undone': {
      const { undone, failed } = m.report;
      status(`Undo: ${undone} steps reversed, ${failed.length} failed.`, failed.length > 0);
      if (failed.length) console.error('undo failures', failed);
      else localStorage.removeItem(undoKey(target()));
      chatOpen = false; // the host closed the conversation
      loaded = null;
      setRunning(false);
      break;
    }
    case 'error':
      status(`Error: ${m.message}`, true);
      if ($('planBox').hidden) setRunning(false); else planReady(); // a failed chat turn keeps the plan
      break;
  }
}

/** A plan waits for the owner: Apply, Cancel or a chat message that changes it. */
function planReady() {
  for (const id of ['apply', 'cancel', 'chat', 'send']) $(id).disabled = false;
  $('stop').disabled = true;
  stopping = false;
}

/** Bookmarks plan preview. Duplicates and dead links are already removed (Undo reverses them). */
function showPlan(p) {
  const lines = [
    `Done already: ${p.deduped} duplicates removed, ${p.dead} dead links deleted.`,
    `${p.review} links need your login to check: moved to Other bookmarks/Dead links. ${p.revived} links there work again and are in the plan.`,
    `Plan: ${p.planned} bookmarks → ${p.folders.length} folders (${p.ruled} by your rules). ${p.unchanged} stay where they are.`,
    ...(p.changes?.length ? ['', `Changed by your last message (${p.changed}):`, ...p.changes, ...(p.changed > p.changes.length ? ['…'] : [])] : []),
    '',
    ...p.folders.map(f => `${f.path} (${f.count})\n    ${f.samples.join(' · ')}`),
  ];
  $('planText').textContent = lines.join('\n');
  $('planBox').hidden = false;
  planReady();
  if (p.changed === undefined) return status('Plan ready. Nothing moved yet: review it, change it in Chat, then Apply or Cancel.');
  const refused = p.rejected ? ` ${p.rejected} change(s) refused: folder not allowed. If you use taxonomy.txt, add the folder there and run Organize again.` : '';
  status(`Plan updated: ${p.changed} bookmark(s) changed. Nothing moved yet.${refused}`, p.rejected > 0);
}

const CONFIRM = {
  files: n => `Flatten ${n} unpinned folder(s) in ${loaded}, then let the agent sort everything loose?`,
  bookmarks: n => `Remove duplicates and dead links now (pinned folders included; login-only links go to "Dead links" for you), then plan new folders for ${n} unpinned folder(s) and loose bookmarks? You review the plan before anything else moves. A full backup is saved first; Undo reverses everything.`,
  readinglist: () => 'Remove Reading List duplicates and move read items into bookmark folders? A backup is saved first.',
};

$('target').addEventListener('change', showTarget);
$('dir').addEventListener('input', () => setRunning(false));
$('load').addEventListener('click', () => {
  if (target() === 'files') send({ type: 'folders', dir: $('dir').value.trim() });
  else loadBookmarkPins().catch(error => status(`Error: ${error.message}`, true));
});

/** Organize or Refine: a new conversation replaces the old one. */
function start(mode) {
  const boxes = [...$('pins').querySelectorAll('input')];
  const pinned = boxes.filter(b => b.checked).map(b => b.value);
  const unpinned = boxes.length - pinned.length;
  const request = $('request').value.trim();
  if (mode === 'refine' && !request) return status('Type what to change in Request first.', true);
  if (mode === 'organize' && (target() !== 'files' || unpinned) && !confirm(CONFIRM[target()](unpinned))) return;
  rows.clear();
  $('activity').replaceChildren();
  $('summary').textContent = '';
  if (mode === 'refine') turnRow(`You: ${request}`);
  runTarget = target();
  chatOpen = false;
  setRunning(true);
  status('Starting…');
  send({ type: 'start', mode, target: runTarget, dir: loaded, pinned, request });
}

$('organize').addEventListener('click', () => start('organize'));
$('refine').addEventListener('click', () => start('refine'));

$('send').addEventListener('click', () => {
  const text = $('chat').value.trim();
  if (!text) return;
  turnRow(`You: ${text}`);
  $('chat').value = '';
  $('summary').textContent = '';
  setRunning(true);
  $('apply').disabled = $('cancel').disabled = true; // only visible while a plan waits
  status('Thinking…');
  send({ type: 'chat', text });
});

$('apply').addEventListener('click', () => {
  $('planBox').hidden = true;
  setRunning(true);
  $('stop').disabled = true;
  status('Applying…');
  send({ type: 'apply' });
});
$('cancel').addEventListener('click', () => { $('planBox').hidden = true; setRunning(true); $('stop').disabled = true; send({ type: 'cancel' }); });

$('stop').addEventListener('click', () => { stopping = true; send({ type: 'stop' }); status('Stopping…'); });

$('undo').addEventListener('click', () => {
  const log = localStorage.getItem(undoKey(target()));
  if (!log) return status('No run to undo for this target.', true);
  if (!confirm('Reverse every step of the last conversation (run and chat) for this target?')) return;
  setRunning(true);
  $('stop').disabled = true;
  send({ type: 'undo', log });
});

port = connect();
showTarget();
