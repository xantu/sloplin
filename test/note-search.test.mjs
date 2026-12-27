import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesSearch, parseSearch } from '../src/note-search.ts';

test('combines case-insensitive terms and searches title and body', () => {
  const query = parseSearch('meeting RELEASE');
  assert.equal(matchesSearch(query, { title: 'Meeting notes', body: 'Release checklist' }), true);
  assert.equal(matchesSearch(query, { title: 'Meeting', body: 'Nothing else' }), false);
});

test('supports quoted phrases, field restrictions and exclusions', () => {
  const query = parseSearch('title:"meeting notes" body:release -body:cancelled');
  assert.equal(matchesSearch(query, { title: 'Meeting notes', body: 'Release scheduled' }), true);
  assert.equal(matchesSearch(query, { title: 'Meeting notes', body: 'Release cancelled' }), false);
  assert.equal(matchesSearch(query, { title: 'Release', body: 'meeting notes' }), false);
});

test('rejects unfinished and malformed search expressions', () => {
  for (const input of ['"unfinished', 'title:', '-', '"phrase"extra']) {
    const query = parseSearch(input);
    assert.ok(query.error, input);
    assert.equal(matchesSearch(query, { title: '', body: '' }), false);
  }
});

test('an empty query matches all notes', () => {
  assert.equal(matchesSearch(parseSearch('  '), { title: '', body: '' }), true);
});

test('filters by notebook, tag, status and UTC date ranges', () => {
  const note = { title: 'Plan', body: 'Text', notebook: 'Work projects', tags: ['Important'],
    todo: true, completed: 0, created: Date.parse('2025-01-31T12:00:00Z'), updated: Date.parse('2025-02-01T00:00:00Z') };
  assert.equal(matchesSearch(parseSearch('notebook:work tag:important is:uncompleted created:2025-01-31 updated:>=2025-02-01'), note), true);
  assert.equal(matchesSearch(parseSearch('is:completed'), note), false);
  assert.equal(matchesSearch(parseSearch('created:<2025-01-31'), note), false);
  assert.equal(matchesSearch(parseSearch('-tag:important'), note), false);
  assert.ok(parseSearch('updated:2025-02-30').error);
  assert.ok(parseSearch('is:unknown').error);
});
