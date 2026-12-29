import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokens, parseGroups, folderFor } from '../host/names.mjs';

test('tokens: lowercase, accent-free words and numbers', () => {
  assert.deepEqual(tokens('OMAÑA_2023-final.pdf'), ['omana', '2023', 'final', 'pdf']);
});

test('parseGroups: labeled and plain lines, comments skipped', () => {
  const groups = parseGroups('# family\nFamily: Ana María, Jorge\nLucía  # me\n\n');
  assert.deepEqual(groups, [
    { label: 'Family', aliases: [['ana', 'maria'], ['jorge']] },
    { label: 'Lucía', aliases: [['lucia']] },
  ]);
});

test('parseGroups: rejects unsafe labels and empty aliases', () => {
  assert.throws(() => parseGroups('../x: Ana'));
  assert.throws(() => parseGroups('.hidden: Ana'));
  assert.throws(() => parseGroups('Family: ,'));
});

test('folderFor: whole contiguous words, accents and case ignored', () => {
  const groups = parseGroups('Family: Ana María, Jorge\nClients: Jorge Pérez');
  assert.equal(folderFor('recibo ANA-MARIA 2024.pdf', groups), 'Family');
  assert.equal(folderFor('Jorgensen report.pdf', groups), null);
  assert.equal(folderFor('maria ana.pdf', groups), null);
});

test('folderFor: first matching line wins', () => {
  const groups = parseGroups('Family: Jorge\nClients: Jorge Pérez');
  assert.equal(folderFor('contrato jorge perez.pdf', groups), 'Family');
});
