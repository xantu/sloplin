import test from 'node:test';
import assert from 'node:assert/strict';
import DiffMatchPatch from 'diff-match-patch';
import { createRevision, parseRevision, planHistoryCleanup, rebaseRevision, reconstructRevision, reconstructRevisionFull } from '../src/note-history.ts';
import { parseNote } from '../src/joplin-items.ts';

const dmp = new DiffMatchPatch();
const noteId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const revisionId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const childId = 'cccccccccccccccccccccccccccccccc';
const note = parseNote(`Title\n\nLine one\nLine two: \\n and \\r\n\nid: ${noteId}
parent_id: 000000000000000000000000000000f1
created_time: 2025-01-01T00:00:00.000Z
updated_time: 2025-01-02T00:00:00.000Z
user_updated_time: 2025-01-02T00:00:00.000Z
is_todo: 0
encryption_applied: 0
type_: 1`);

function serializedRevision(id, parent, titleDiff, bodyDiff) {
  const escape = value => value.replace(/\\n/g, '\\\\n').replace(/\\r/g, '\\\\r')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r');
  return `id: ${id}
parent_id: ${parent}
item_type: 1
item_id: ${noteId}
item_updated_time: 1735776000000
title_diff: ${escape(JSON.stringify(titleDiff))}
body_diff: ${escape(JSON.stringify(bodyDiff))}
metadata_diff: {"new":{},"deleted":[]}
encryption_applied: 0
type_: 13`;
}

test('standalone snapshots round-trip newlines and literal escape sequences', () => {
  const saved = createRevision(note, revisionId);
  const revision = parseRevision(saved);
  assert.equal(revision.itemId, noteId);
  assert.deepEqual(reconstructRevision(revision, [revision]), { title: note.title, body: note.body });
  const patch = JSON.parse(revision.metadataDiff);
  assert.equal(patch.new.parent_id, note.parentId);
  assert.equal(patch.new.is_todo, 0);
});

test('reconstructs a parent chain containing legacy and current patches', () => {
  const base = parseRevision(serializedRevision(revisionId, '',
    JSON.stringify(dmp.patch_make('', 'Old')), dmp.patch_toText(dmp.patch_make('', 'First\nline'))));
  const child = parseRevision(serializedRevision(childId, revisionId,
    JSON.stringify(dmp.patch_make('Old', 'New')), JSON.stringify(dmp.patch_make('First\nline', 'Second\nline'))));
  assert.deepEqual(reconstructRevision(child, [child, base]), { title: 'New', body: 'Second\nline' });
  assert.throws(() => reconstructRevision(child, [child]), /parent revision is missing/i);
  assert.throws(() => reconstructRevision({ ...child, parentId: childId }, [child]), /cycle/i);
  assert.throws(() => reconstructRevision({ ...child, locked: true }, [base, child]), /locked/i);
});

test('rejects patches that cannot be applied', () => {
  const patch = JSON.stringify(dmp.patch_make('a very different original text', 'new text'));
  const revision = parseRevision(serializedRevision(revisionId, '', patch, '[]'));
  assert.throws(() => reconstructRevision(revision, [revision]), /could not be applied/i);
  assert.throws(() => reconstructRevision({ ...revision, titleDiff: '[]', metadataDiff: '{}' }, []), /metadata patch/i);
  assert.throws(() => createRevision({ ...note, metadata: note.metadata.replace('is_todo: 0', 'is_todo: invalid') }, revisionId), /invalid note metadata/i);
});

test('history cleanup rebases retained children before removing old parents', () => {
  const base = parseRevision(createRevision(note, revisionId));
  const childRaw = serializedRevision(childId, revisionId,
    JSON.stringify(dmp.patch_make(note.title, 'New title')), JSON.stringify(dmp.patch_make(note.body, 'New body')));
  const child = { ...parseRevision(childRaw), itemUpdatedTime: base.itemUpdatedTime + 1000 };
  const plan = planHistoryCleanup([base, child], base.itemUpdatedTime + 500);
  assert.deepEqual(plan.remove.map(item => item.id), [base.id]);
  assert.deepEqual(plan.rebase.map(item => item.id), [child.id]);
  const rebased = parseRevision(rebaseRevision(childRaw, child, [base, child]));
  assert.equal(rebased.parentId, '');
  assert.deepEqual(reconstructRevision(rebased, [rebased]), { title: 'New title', body: 'New body' });
  assert.equal(reconstructRevisionFull(rebased, [rebased]).metadata.parent_id, note.parentId);
  assert.throws(() => planHistoryCleanup([{ ...child, parentId: 'missing' }], Date.now()), /parent revision/i);
  assert.equal(planHistoryCleanup([base, { ...child, locked: true }], Date.now()).remove.length, 0);
});
