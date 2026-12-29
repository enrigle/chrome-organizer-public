import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEAD_RULE, parseRules, matchRule, validFolder, buildLine, validatePlan, requestPlan,
  parseTaxonomy, checkFolders, requestRevision } from '../host/plan.mjs';
import { parseGroups } from '../host/names.mjs';

test('rules: wildcard subdomains, www, first match wins, bad lines refused', () => {
  const rules = parseRules('# comment\n\ngithub.com, *.atlassian.net -> Dev/Tools\n*.github.com -> Never\nyoutube.com -> Video\n');
  assert.equal(matchRule(rules, 'https://github.com/x'), 'Dev/Tools');
  assert.equal(matchRule(rules, 'https://www.github.com/x'), 'Dev/Tools');
  assert.equal(matchRule(rules, 'https://acme.atlassian.net/jira'), 'Dev/Tools');
  assert.equal(matchRule(rules, 'https://atlassian.net/'), 'Dev/Tools');
  assert.equal(matchRule(rules, 'https://notgithub.com/'), null);
  assert.equal(matchRule(rules, 'chrome://settings'), null);
  const dead = parseRules('*.oldjob.com -> !dead');
  assert.equal(matchRule(dead, 'https://wiki.oldjob.com/x'), DEAD_RULE);
  assert.throws(() => parseRules('github.com Dev'));
  assert.throws(() => parseRules('github.com -> A/B/C'));
  assert.throws(() => parseRules('github.com -> ../x'));
});

test('validFolder: 1-2 segments, no dot segments, ≤ 60 chars', () => {
  assert.ok(validFolder('Work'));
  assert.ok(validFolder('Work/Agile'));
  for (const bad of ['', 'A/B/C', 'A//B', '../x', 'A/.', ' ', 'x'.repeat(61), 42]) assert.ok(!validFolder(bad), String(bad));
});

test('buildLine: id | title | domain, no path or query, separators removed', () => {
  assert.equal(buildLine({ id: '7', title: 'A | B\nC', url: 'https://www.dw.com/de/secret?token=1' }), '7 | A / B C | dw.com');
});

test('validatePlan: unknown ids, bad paths and non-strings dropped; trims', () => {
  const plan = validatePlan({ 1: ' Work / Agile ', 2: 'A/B/C', 3: 'Dev', 99: 'X', 4: 5 }, new Set(['1', '2', '3', '4']));
  assert.deepEqual([...plan], [['1', 'Work/Agile'], ['3', 'Dev']]);
});

test('requestPlan: batches, JSON inside prose, folders carried to the next batch, errors surface', async () => {
  const bodies = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    assert.equal(init.headers.authorization, 'Bearer k');
    const ids = body.messages[1].content.split('\n').filter(l => /^\d+ \| /.test(l)).map(l => l.split(' | ')[0]);
    const reply = Object.fromEntries(ids.map(id => [id, Number(id) % 2 ? 'Work/Odd' : 'Home']));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: `Sure:\n${JSON.stringify(reply)}\nDone.` } }] }) };
  };
  const candidates = Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: `t${i}`, url: `https://s${i}.com/` }));
  const raw = await requestPlan({ candidates, targets: ['Keep'], request: 'by topic', model: 'm', apiKey: 'k', fetch, batchSize: 3 });
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0].model, 'm');
  assert.match(bodies[0].messages[1].content, /Keep/);
  assert.match(bodies[0].messages[1].content, /by topic/);
  assert.match(bodies[1].messages[1].content, /Work\/Odd/); // carried from batch 1
  assert.equal(Object.keys(raw).length, 7);

  const bad = async () => ({ ok: false, status: 402, text: async () => '{"error":"more credits"}' });
  await assert.rejects(requestPlan({ candidates, targets: [], model: 'm', apiKey: 'k', fetch: bad }), /402.*more credits/);
  const noJson = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'no idea' } }] }) });
  await assert.rejects(requestPlan({ candidates, targets: [], model: 'm', apiKey: 'k', fetch: noJson }), /JSON/);
});

test('requestPlan: a reply cut off at the token limit still yields its complete pairs', async () => {
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'length',
    message: { content: '```json\n{"1": "Work/Agile", "2": "Dev", "3": "Le' } }] }) });
  const candidates = ['1', '2', '3'].map(id => ({ id, title: id, url: `https://x${id}.com/` }));
  const raw = await requestPlan({ candidates, model: 'm', apiKey: 'k', fetch });
  assert.deepEqual(raw, { 1: 'Work/Agile', 2: 'Dev' });
});

const TAXONOMY = parseTaxonomy('# comment\n\nTech/ML: models: training\n Ocio / Películas : films\nlibros: books\n');

test('taxonomy: path and meaning parsed; bad, duplicate, reserved, empty and too many tops refused', () => {
  assert.deepEqual(TAXONOMY, [{ path: 'Tech/ML', meaning: 'models: training' },
    { path: 'Ocio/Películas', meaning: 'films' }, { path: 'libros', meaning: 'books' }]);
  for (const bad of ['Tech', 'Tech:', 'A/B/C: x', '../x: y', 'Tech: a\ntech: b', 'Dead links: x', 'Names/Ana: x', '', '# only comments'])
    assert.throws(() => parseTaxonomy(bad), /taxonomy/i, bad);
  const tops = n => Array.from({ length: n }, (_, i) => `T${i}: x`).join('\n');
  assert.equal(parseTaxonomy(tops(12)).length, 12);
  assert.throws(() => parseTaxonomy(tops(13)), /12/);
});

test('checkFolders: rule folders must be listed, !dead is fine, names.txt matches refused', () => {
  const groups = parseGroups('Family: Ana Maria');
  checkFolders(TAXONOMY, parseRules('a.com -> Tech/ML\nb.com -> !dead'), groups);
  assert.throws(() => checkFolders(TAXONOMY, parseRules('a.com -> Dev'), groups), /Dev/);
  assert.throws(() => checkFolders(parseTaxonomy('Home/Ana Maria: x'), [], groups), /names\.txt/);
  assert.throws(() => checkFolders(parseTaxonomy('Home: photos of Ana Maria'), [], groups), /names\.txt/);
});

test('validatePlan with a taxonomy: off-list paths dropped, case and Unicode form snapped to the list', () => {
  const raw = { 1: 'Tech/ML', 2: 'Tech/Invented', 3: 'ocio/películas'.normalize('NFD'), 4: 'Tech' };
  assert.deepEqual([...validatePlan(raw, new Set(['1', '2', '3', '4']), TAXONOMY)], [['1', 'Tech/ML'], ['3', 'Ocio/Películas']]);
});

test('requestPlan with a taxonomy: list and current folder sent, no invented folders carried, {} accepted', async () => {
  const prompts = [];
  const replies = ['{"1": "Tech/Invented"}', '{}'];
  const fetch = async (url, init) => {
    prompts.push(JSON.parse(init.body).messages[1].content);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: replies[prompts.length - 1] } }] }) };
  };
  const candidates = [{ id: '1', title: 'a', url: 'https://a.com/', folder: 'Work/N|LP' }, { id: '2', title: 'b', url: 'https://b.com/', folder: '' }];
  const raw = await requestPlan({ candidates, targets: ['Hacks'], taxonomy: TAXONOMY, model: 'm', apiKey: 'k', fetch, batchSize: 1 });
  assert.deepEqual(raw, { 1: 'Tech/Invented' });
  assert.match(prompts[0], /Ocio\/Películas: films/);
  assert.match(prompts[0], /^1 \| a \| a\.com \| Work\/N\/LP$/m);
  assert.doesNotMatch(prompts[0], /Hacks/);
  assert.doesNotMatch(prompts[1], /Invented/);
});

test('folder lists: reserved names in any segment or case, tops that differ by case, and Unicode forms', () => {
  for (const bad of ['names/X: y', 'Tech/Names: y', 'Tech/dead links: y', 'Tech/A: x\ntech/B: y'])
    assert.throws(() => parseTaxonomy(bad), /taxonomy/i, bad);
  assert.throws(() => parseRules('a.com -> Tech/Names'), /reserved/);
  const nfd = 'Ocio/Películas'.normalize('NFD');
  checkFolders(TAXONOMY, parseRules(`a.com -> ${nfd}`), []);
  assert.equal(parseTaxonomy(`${nfd}: x`)[0].path, 'Ocio/Películas'.normalize('NFC'));
});

test('checkFolders without a taxonomy: a rule folder with a names.txt name is refused, name not repeated', () => {
  const groups = parseGroups('Family: Ana Maria');
  checkFolders(null, parseRules('a.com -> Dev'), groups);
  assert.throws(() => checkFolders(null, parseRules('a.com -> Family/Ana Maria'), groups),
    e => /names\.txt/.test(e.message) && !/Ana/.test(e.message));
});

test('requestRevision: a cut-off reply is refused, not half applied', async () => {
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'length', message: { content: '{"1": "Dev", "2": "D' } }] }) });
  await assert.rejects(requestRevision({ candidates: [{ id: '1', title: 'a', url: 'https://a.com/', folder: '' }], plan: new Map(),
    message: 'x', model: 'm', apiKey: 'k', fetch }), /cut off/);
});
