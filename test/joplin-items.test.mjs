import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adjacentNoteName, createMetadataItem, escapeMarkdownLabel, getItemType, metadataValue, parseNote,
  resourceId, serializeEditedNote, setMetadata, tagNameExists, todoFields, unescapeItemTitle,
} from '../src/joplin-items.ts';

const id = 'a'.repeat(32);

test('parses real Joplin notes without confusing body text with metadata', () => {
  const body = `type_: 2\n\nid: ${'b'.repeat(32)}\ncreated_time: fake\n\nText`;
  const serialized = `Title\n\n${body}\n\n${createMetadataItem(id, 1, { parent_id: 'folder' })}`;
  const note = parseNote(serialized);
  assert.equal(getItemType(serialized), 1);
  assert.equal(note.id, id);
  assert.equal(note.body, body);
  assert.equal(note.parentId, 'folder');
});

test('supports metadata-only tag relationships and encrypted items', () => {
  const relationship = parseNote(createMetadataItem(id, 6, { note_id: 'note', tag_id: 'tag' }));
  assert.equal(relationship.title, '');
  assert.equal(relationship.body, '');
  assert.equal(metadataValue(relationship.metadata, 'tag_id'), 'tag');
  assert.equal(parseNote(`id: ${id}\nupdated_time: now\nencryption_applied: 1\ntype_: 1`).encrypted, true);
  assert.equal(parseNote(`id: ${id}\nupdated_time: now\nis_locked: 1\ntype_: 1`).locked, true);
});

test('supports canonical empty notes and titled resource and tag items', () => {
  assert.equal(parseNote(`Empty\n\n${createMetadataItem(id, 1, {})}`).body, '');
  assert.equal(parseNote(`image.png\n\n${createMetadataItem(id, 4, { mime: 'image/png' })}`).type, 4);
  assert.equal(parseNote(`Important\n\n${createMetadataItem(id, 5, {})}`).title, 'Important');
});

test('preserves todo and other metadata when editing', () => {
  const original = parseNote(`Title\n\nBody\n\n${createMetadataItem(id, 1, {
    is_todo: '1', todo_completed: '123', todo_due: '456', application_data: '{"custom":true}',
  })}`);
  const edited = parseNote(serializeEditedNote(original, 'Changed', 'New body'));
  assert.deepEqual(todoFields(edited.metadata), { todo: true, completed: 123, due: 456 });
  assert.equal(metadataValue(edited.metadata, 'application_data'), '{"custom":true}');
  assert.equal(edited.body, 'New body');
});

test('metadata updates preserve literal replacement characters and add optional fields', () => {
  assert.equal(metadataValue(setMetadata('title: old', 'title', '$&'), 'title'), '$&');
  assert.equal(metadataValue(setMetadata('id: test', 'deleted_time', '123'), 'deleted_time'), '123');
});

test('resource IDs and labels cannot break generated Markdown', () => {
  assert.equal(resourceId(`:/${id.toUpperCase()}`), id);
  assert.equal(resourceId(`https://example.com/:/${id}`), null);
  assert.equal(resourceId(':/not-an-id'), null);
  assert.equal(escapeMarkdownLabel('a[b]\\c\n.png'), 'a\\[b\\]\\\\c .png');
  assert.equal(unescapeItemTitle('a\\\\b\\nc'), 'a\\b\nc');
});

test('rejects invalid items instead of interpreting them as empty notes', () => {
  assert.throws(() => parseNote('garbage'), /metadata/);
  assert.throws(() => parseNote(`id: ${id}\ntitle: no type`), /type field/);
});

test('navigates only between notes in the supplied filtered order', () => {
  const notes = [{ name: 'b.md' }, { name: 'a.md' }];
  assert.equal(adjacentNoteName(notes, 'b.md', 1), 'a.md');
  assert.equal(adjacentNoteName(notes, 'a.md', -1), 'b.md');
  assert.equal(adjacentNoteName(notes, 'missing.md', 1), undefined);
  assert.equal(adjacentNoteName(notes, 'a.md', 1), undefined);
});

test('detects duplicate unencrypted tags without blocking a rename to the same name', () => {
  const tags = [
    { id: 'one', title: 'Work', encrypted: false },
    { id: 'two', title: 'Hidden', encrypted: true },
  ];
  assert.equal(tagNameExists(tags, 'work'), true);
  assert.equal(tagNameExists(tags, 'work', 'one'), false);
  assert.equal(tagNameExists(tags, 'hidden'), false);
});
