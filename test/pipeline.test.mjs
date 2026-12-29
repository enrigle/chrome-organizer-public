import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dedupe, undoChrome } from '../host/bookmarks.mjs';
import { organizeBookmarks, applyBookmarkPlan, reviseBookmarkPlan } from '../host/organize.mjs';
import { journal } from '../host/file-tools.mjs';
import { parseGroups } from '../host/names.mjs';
import { parseRules, parseTaxonomy } from '../host/plan.mjs';
import { fakeChrome } from './fake-chrome.mjs';

const shape = n => n.url ? [n.title, n.url] : [n.title, n.children.map(shape)];
const titles = n => n.url ? [n.title] : n.children.flatMap(titles);
const find = (n, title) => n.title === title ? n : (n.children ?? []).map(c => find(c, title)).find(Boolean);

const ROOTS = () => [
  { id: '1', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [
    { id: '10', title: 'Mail', url: 'https://mail.example.com/' },
    { id: '11', title: 'Bar folder', children: [{ id: '12', title: 'Wiki', url: 'https://wiki.example.com/' }] } ] },
  { id: '2', title: 'Other bookmarks', folderType: 'other', children: [
    { id: '20', title: 'Mail copy', url: 'http://mail.example.com' },        // dup of bar child → removed
    { id: '21', title: 'Python docs', url: 'https://docs.python.org/3/' },
    { id: '22', title: 'Python docs again', url: 'https://docs.python.org/3/#top' }, // dup → removed
    { id: '23', title: 'Keep', children: [
      { id: '24', title: 'Pinned page', url: 'https://k.example.com/' },
      { id: '25', title: 'Pinned gone', url: 'https://dead.example.com/x' } ] },  // 404, pinned: deleted
    { id: '26', title: 'K copy', url: 'https://k.example.com' },               // dup of pinned → removed
    { id: '27', title: 'Ana Maria blog', url: 'https://ana.example.com/' },      // names match: hidden
    { id: '28', title: 'Old stuff', children: [
      { id: '29', title: 'Repo', url: 'https://github.com/me/repo' },          // rule → Dev
      { id: '30', title: 'Gone page', url: 'https://gone.example.com/' },      // DNS fail → deleted
      { id: '33', title: 'Private repo', url: 'https://github.com/me/private' }, // 404 on a login site → Dead links
      { id: '31', title: 'Blocked page', url: 'https://blocked.example.com/' }, // 403 → kept
      { id: '32', title: 'Bad answer', url: 'https://bad.example.com/' } ] },  // model gives depth 3 → stays
    { id: '40', title: 'Dead links', children: [                                // from an earlier run
      { id: '34', title: 'Was blocked', url: 'https://blocked2.example.com/' },  // 403 now → back into the plan
      { id: '35', title: 'Intranet', url: 'https://wiki.oldjob.com/x' } ] } ] }, // rule !dead → deleted
  { id: '3', title: 'Mobile bookmarks', folderType: 'mobile', children: [] },
];

function fakeFetch(seen) {
  return async (url, init = {}) => {
    if (url.startsWith('https://openrouter.ai/')) {
      const content = JSON.parse(init.body).messages[1].content;
      seen.push(content);
      const ids = content.split('\n').filter(l => /^\d+ \| /.test(l)).map(l => l.split(' | ')[0]);
      const plan = Object.fromEntries(ids.map(id => [id, id === '32' ? 'A/B/C' : id === '21' ? 'Bar folder/Py' : 'Reading/Tech']));
      plan['24'] = 'Stolen'; // pinned content is not a candidate: must be ignored
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(plan) } }] }) };
    }
    if (url.includes('oldjob.')) throw Error('a !dead rule must skip the request');
    if (url.includes('dead.') || url.includes('/private')) return { status: 404 };
    if (url.includes('blocked.')) return { status: 403 };
    if (url.includes('gone.')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return { status: 200 };
  };
}

test('dedupe: keeps bar child, then pinned copy, then oldest; never touches hidden', async () => {
  const chrome = fakeChrome(ROOTS());
  const state = await mkdtemp(join(tmpdir(), 'co-dd-'));
  const run = { pinned: new Set(['23']), groups: parseGroups('Family: Ana Maria'), log: journal(join(state, 'u.jsonl')), bridge: chrome.bridge };
  assert.equal(await dedupe(run), 3);
  const left = titles(chrome.root);
  for (const t of ['Mail', 'Python docs', 'Pinned page', 'Ana Maria blog']) assert.ok(left.includes(t), t);
  for (const t of ['Mail copy', 'Python docs again', 'K copy']) assert.ok(!left.includes(t), t);
});

test('pipeline: dedupe, dead links to review, rules, plan preview, apply, then undo restores exactly', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const seen = [];
  const events = [];
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: ['23'], request: 'simple',
    groups: parseGroups('Family: Ana Maria'), rules: parseRules('github.com -> Dev\n*.oldjob.com -> !dead'), stateDir,
    emit: e => events.push(e), fetch: fakeFetch(seen), planModel: 'm', apiKey: 'k' });

  // Privacy: one model request, no names match, no full URL path, no pinned content.
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0], /Ana Maria|\/me\/repo|Pinned page|Repo|Gone page|Mail|Private repo|Intranet/);
  assert.match(seen[0], /Wiki/);       // contents of an unpinned bar folder are planned
  assert.match(seen[0], /Bar folder/); // bar folders are offered as targets
  const plan = events.find(e => e.type === 'plan').summary;
  assert.equal(plan.deduped, 3);
  assert.equal(plan.dead, 3);
  assert.equal(plan.review, 1);
  assert.equal(plan.revived, 1);
  assert.equal(plan.ruled, 1);
  assert.deepEqual(plan.folders.map(f => [f.path, f.count]).sort(), [['Bar folder/Py', 1], ['Dev', 1], ['Reading/Tech', 3]]);
  assert.ok(!events.some(e => e.type === 'done'), 'nothing applied before Apply');

  await applyBookmarkPlan(pending, e => events.push(e));
  const done = events.find(e => e.type === 'done');
  assert.equal(done.status, 'completed');
  const other = find(chrome.root, 'Other bookmarks');
  assert.deepEqual(titles(find(other, 'Dev')), ['Repo']);
  assert.deepEqual(titles(find(other, 'Reading')).sort(), ['Blocked page', 'Was blocked', 'Wiki']);
  assert.deepEqual(titles(find(find(chrome.root, 'Bar folder'), 'Py')), ['Python docs']); // bar folder reused
  assert.deepEqual(titles(find(other, 'Keep')), ['Pinned page']);     // pinned: dead link deleted, rest stays
  assert.deepEqual(titles(find(other, 'Dead links')), ['Private repo']); // only what needs the owner's login
  for (const t of ['Gone page', 'Pinned gone', 'Intranet']) assert.ok(!titles(chrome.root).includes(t), t);
  assert.deepEqual(titles(find(other, 'Old stuff')), ['Bad answer']); // invalid plan path: stays
  assert.ok(find(chrome.root, 'Bar folder'), 'bar children stay');
  assert.ok(titles(find(other, 'Names')).includes('Ana Maria blog'));

  const entries = (await readFile(done.undoLog, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const report = await undoChrome(entries, chrome.bridge);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(shape(chrome.root), before);
});

test('pipeline: a failing plan request ends the run as failed with an undo journal', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const events = [];
  const fetch = async url => url.startsWith('https://openrouter.ai/')
    ? { ok: false, status: 402, text: async () => 'no credits' } : { status: 200 };
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: [], groups: parseGroups('Family: Ana Maria'),
    rules: [], stateDir, emit: e => events.push(e), fetch, planModel: 'm', apiKey: 'k' });
  assert.equal(pending, null);
  const done = events.find(e => e.type === 'done');
  assert.equal(done.status, 'failed');
  assert.match(done.failure, /402/);
  const entries = (await readFile(done.undoLog, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  await undoChrome(entries, chrome.bridge);
  assert.deepEqual(shape(chrome.root), before);
});

test('pipeline with a taxonomy: only listed folders are used, current folder sent, undo restores exactly', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const seen = [];
  const events = [];
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'),
    rules: parseRules('github.com -> Dev\n*.oldjob.com -> !dead'), taxonomy: parseTaxonomy('Reading/Tech: articles\nDev: code'),
    stateDir, emit: e => events.push(e), fetch: fakeFetch(seen), planModel: 'm', apiKey: 'k' });
  assert.match(seen[0], /^12 \| Wiki \| wiki\.example\.com \| Bar folder$/m);
  assert.match(seen[0], /^34 \| Was blocked \| blocked2\.example\.com \| $/m); // back from Dead links: no hint
  assert.doesNotMatch(seen[0], /Ana Maria|Dead links|Keep/);
  const plan = events.find(e => e.type === 'plan').summary;
  assert.deepEqual(plan.folders.map(f => [f.path, f.count]).sort(), [['Dev', 1], ['Reading/Tech', 3]]);
  assert.equal(plan.unchanged, 2); // Python docs (off-list folder) and Bad answer
  await applyBookmarkPlan(pending, e => events.push(e));
  const { undoLog } = events.find(e => e.type === 'done');
  const entries = (await readFile(undoLog, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  assert.deepEqual((await undoChrome(entries, chrome.bridge)).failed, []);
  assert.deepEqual(shape(chrome.root), before);
});

test('pipeline: a rule folder missing from the taxonomy stops the run before any change', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  await assert.rejects(organizeBookmarks({ bridge: chrome.bridge, groups: parseGroups('Family: Ana Maria'),
    rules: parseRules('github.com -> Dev'), taxonomy: parseTaxonomy('Reading: articles'), stateDir,
    emit: () => {}, fetch: fakeFetch([]), planModel: 'm', apiKey: 'k' }), /Dev/);
  assert.deepEqual(shape(chrome.root), before);
});

test('plan chat: listed folder used, KEEP leaves in place, off-list ignored, pinned untouched, then apply and undo', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const events = [];
  const emit = e => events.push(e);
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'),
    rules: parseRules('github.com -> Dev\n*.oldjob.com -> !dead'), taxonomy: parseTaxonomy('Reading/Tech: articles\nDev: code'),
    stateDir, emit, fetch: fakeFetch([]), planModel: 'm', apiKey: 'k' });
  const first = new Map(pending.plan);
  const undoLines = await readFile(pending.log.path, 'utf8');

  const prompts = [];
  const answer = content => async (url, init) => {
    prompts.push(JSON.parse(init.body).messages[1].content);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  await reviseBookmarkPlan(pending, 'wiki is code', { emit, apiKey: 'k',
    fetch: answer('{"12": "Dev", "31": "KEEP", "21": "Tech/Invented", "24": "Dev", "34": "Reading/Tech"}') });
  assert.match(prompts[0], /wiki is code/);
  assert.match(prompts[0], /^12 \| Wiki \| wiki\.example\.com \| Bar folder \| Reading\/Tech$/m);
  assert.match(prompts[0], /^29 \| Repo \| github\.com \| Old stuff \| Dev$/m); // rule-sorted ones can be changed too
  assert.doesNotMatch(prompts[0], /Ana Maria|\/me\/repo|Pinned page/);
  const summary = events.filter(e => e.type === 'plan').at(-1).summary;
  assert.deepEqual([summary.changed, summary.rejected], [2, 1]); // 34 already had that folder
  assert.deepEqual(summary.changes, ['Wiki: Reading/Tech → Dev', 'Blocked page: Reading/Tech → stays in Old stuff']);
  assert.equal(pending.plan.get('12'), 'Dev');
  assert.ok(!pending.plan.has('31') && !pending.plan.has('21') && !pending.plan.has('24'));
  assert.equal(await readFile(pending.log.path, 'utf8'), undoLines, 'chat moves nothing');
  assert.equal(first.get('12'), 'Reading/Tech');

  // A failed or stopped turn keeps the plan.
  const kept = new Map(pending.plan);
  await assert.rejects(reviseBookmarkPlan(pending, 'x', { emit, apiKey: 'k',
    fetch: async () => ({ ok: false, status: 402, text: async () => 'no credits' }) }), /402/);
  assert.deepEqual(pending.plan, kept);

  await applyBookmarkPlan(pending, emit);
  const { undoLog } = events.find(e => e.type === 'done');
  assert.deepEqual(titles(find(chrome.root, 'Dev')).sort(), ['Repo', 'Wiki']);
  assert.ok(titles(find(chrome.root, 'Old stuff')).includes('Blocked page'));
  const entries = (await readFile(undoLog, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  assert.deepEqual((await undoChrome(entries, chrome.bridge)).failed, []);
  assert.deepEqual(shape(chrome.root), before);
});

test('plan chat without a taxonomy: a new valid folder is accepted', async () => {
  const chrome = fakeChrome(ROOTS());
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'),
    stateDir, emit: () => {}, fetch: fakeFetch([]), planModel: 'm', apiKey: 'k' });
  await reviseBookmarkPlan(pending, 'wiki in New', { emit: () => {}, apiKey: 'k', fetch: async () => ({ ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"12": "New/Wiki", "21": "Names/X"}' } }] }) }) });
  assert.equal(pending.plan.get('12'), 'New/Wiki');
  assert.equal(pending.plan.get('21'), 'Bar folder/Py');
});

test('privacy: a name split over nested folders, or typed by the owner, never reaches the model', async () => {
  const roots = ROOTS();
  roots[1].children.push({ id: '50', title: 'Ana', children: [{ id: '51', title: 'Maria', children: [
    { id: '52', title: 'Recipe', url: 'https://food.example.com/' }] }] });
  const chrome = fakeChrome(roots);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const seen = [];
  const common = { bridge: chrome.bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'), stateDir, emit: () => {},
    taxonomy: parseTaxonomy('Reading/Tech: articles'), fetch: fakeFetch(seen), planModel: 'm', apiKey: 'k' };
  await assert.rejects(organizeBookmarks({ ...common, request: 'links of ana maria first' }), /names\.txt/);
  const pending = await organizeBookmarks(common);
  assert.match(seen[0], /^52 \| Recipe \| food\.example\.com \| $/m);
  assert.doesNotMatch(seen[0], /Ana\/Maria/);
  await assert.rejects(reviseBookmarkPlan(pending, 'move Ana Maria links', { emit: () => {}, apiKey: 'k',
    fetch: async () => assert.fail('must not call the model') }), /names\.txt/);
});

test('undo: the journal path is announced before the first change, and the file exists', async () => {
  const chrome = fakeChrome(ROOTS());
  const before = shape(chrome.root);
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const events = [];
  let changedFirst = false;
  const bridge = { call: (op, args) => {
    if (['create', 'move', 'remove'].includes(op) && !events.some(e => e.type === 'journal')) changedFirst = true;
    return chrome.bridge.call(op, args);
  } };
  await organizeBookmarks({ bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'), stateDir,
    emit: e => events.push(e), fetch: fakeFetch([]), planModel: 'm', apiKey: 'k' });
  assert.ok(!changedFirst);
  // The panel closes here, before Apply or Cancel: the announced journal alone must restore everything.
  const text = await readFile(events.find(e => e.type === 'journal').undoLog, 'utf8');
  await undoChrome(text.split('\n').filter(Boolean).map(JSON.parse), chrome.bridge);
  assert.deepEqual(shape(chrome.root), before);
  assert.equal(await readFile(journal(join(stateDir, 'empty.jsonl')).path, 'utf8'), '');
});

test('plan chat: keep in any case, reserved or names.txt folders refused, rule count follows the plan', async () => {
  const chrome = fakeChrome(ROOTS());
  const stateDir = await mkdtemp(join(tmpdir(), 'co-pipe-'));
  const events = [];
  const pending = await organizeBookmarks({ bridge: chrome.bridge, pinned: ['23'], groups: parseGroups('Family: Ana Maria'),
    rules: parseRules('github.com -> Dev'), stateDir, emit: () => {}, fetch: fakeFetch([]), planModel: 'm', apiKey: 'k' });
  await reviseBookmarkPlan(pending, 'change', { emit: e => events.push(e), apiKey: 'k', fetch: async () => ({ ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"12": "Keep", "29": "New", "31": "New/Ana Maria", "21": "Tech/Names"}' } }] }) }) });
  const { summary } = events.find(e => e.type === 'plan');
  assert.ok(!pending.plan.has('12'));
  assert.deepEqual([summary.changed, summary.rejected, summary.ruled], [2, 2, 0]);
});
