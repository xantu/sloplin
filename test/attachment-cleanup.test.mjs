import test from 'node:test';
import assert from 'node:assert/strict';
import { findUnusedAttachments } from '../src/attachment-cleanup.ts';
import { createRevision } from '../src/note-history.ts';
import { parseNote } from '../src/joplin-items.ts';

const now = Date.parse('2026-01-20T00:00:00Z');
const id = char => char.repeat(32);
const makeResource = (char, extra = '') => {
  const resource = { id: id(char), name: `${id(char)}.md`, encrypted: false };
  const serialized = `File\n\nid: ${resource.id}\ncreated_time: 2025-01-01T00:00:00.000Z\nupdated_time: 2025-01-01T00:00:00.000Z\nblob_updated_time: 0\nencryption_applied: 0\n${extra}type_: 4`;
  return { resource, raw: { name: resource.name, serialized } };
};
const makeNote = body => `Note\n\n${body}\n\nid: ${id('e')}\nparent_id: ${id('f')}\ncreated_time: 2025-01-01T00:00:00.000Z\nupdated_time: 2025-01-01T00:00:00.000Z\nencryption_applied: 0\ntype_: 1`;

test('only offers old unshared resources with no current or historical references', () => {
  const unused = makeResource('a');
  const current = makeResource('b');
  const historical = makeResource('c');
  const shared = makeResource('d', 'is_shared: 1\n');
  const newResource = makeResource('1');
  newResource.raw.serialized = newResource.raw.serialized.replace('2025-01-01T00:00:00.000Z', '2026-01-19T00:00:00.000Z');
  const note = makeNote(`Reference :/${current.resource.id}`);
  const historyNote = parseNote(makeNote(`Old reference :/${historical.resource.id}`));
  const revision = createRevision(historyNote, id('9'));
  const raw = [unused.raw, current.raw, historical.raw, shared.raw, newResource.raw,
    { name: `${id('e')}.md`, serialized: note }, { name: `${id('9')}.md`, serialized: revision }];
  const resources = [unused, current, historical, shared, newResource].map(item => item.resource);
  assert.deepEqual(findUnusedAttachments(resources, raw, [revision], false, now).map(item => item.id), [unused.resource.id]);
  assert.throws(() => findUnusedAttachments(resources, raw, [revision], true, now), /draft/i);
  assert.throws(() => findUnusedAttachments(resources, [...raw, {
    name: `${id('8')}.md`, serialized: `id: ${id('8')}\nencryption_applied: 1\ntype_: 1`,
  }], [revision], false, now), /encrypted/i);
});
