import DiffMatchPatch from 'diff-match-patch';
import { getItemType, metadataValue, parseNote, setMetadata } from './joplin-items.ts';
import type { ParsedNote } from './joplin-items.ts';

export type Revision = {
  id: string;
  itemId: string;
  parentId: string;
  itemUpdatedTime: number;
  encrypted: boolean;
  locked: boolean;
  titleDiff: string;
  bodyDiff: string;
  metadataDiff: string;
};

const dmp = new DiffMatchPatch();

function unescapeField(value: string): string {
  return value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
    .replace(/\\\n/g, '\\n').replace(/\\\r/g, '\\r');
}

function escapeField(value: string): string {
  return value.replace(/\\n/g, '\\\\n').replace(/\\r/g, '\\\\r')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function readTextDiff(value: string): string {
  if (!value) return '';
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'string') throw new Error('Invalid revision text patch.');
  return unescapeField(parsed);
}

export function parseRevision(serialized: string): Revision {
  if (getItemType(serialized) !== 13) throw new Error('Not a Joplin revision.');
  const item = parseNote(serialized);
  const field = (name: string) => metadataValue(item.metadata, name);
  if (field('item_type') !== '1' || !/^[a-f\d]{32}$/i.test(field('item_id')) ||
      (field('parent_id') && !/^[a-f\d]{32}$/i.test(field('parent_id')))) {
    throw new Error('Invalid note revision metadata.');
  }
  return {
    id: item.id,
    itemId: field('item_id'),
    parentId: field('parent_id'),
    itemUpdatedTime: Number(field('item_updated_time')) || 0,
    encrypted: item.encrypted,
    locked: field('is_locked') === '1',
    titleDiff: item.encrypted ? '' : readTextDiff(field('title_diff')),
    bodyDiff: item.encrypted ? '' : readTextDiff(field('body_diff')),
    metadataDiff: unescapeField(field('metadata_diff')),
  };
}

function applyPatch(text: string, patch: string): string {
  const patches = patch.startsWith('@@') ? dmp.patch_fromText(patch) : JSON.parse(patch || '[]');
  if (!Array.isArray(patches)) throw new Error('Invalid revision text patch.');
  const [result, applied] = dmp.patch_apply(patches, text);
  if (applied.some(success => !success)) throw new Error('A revision patch could not be applied.');
  return result;
}

export function reconstructRevisionFull(
  target: Revision, revisions: readonly Revision[],
): { title: string; body: string; metadata: Record<string, unknown> } {
  const byId = new Map(revisions.map(revision => [revision.id, revision]));
  const visited = new Set<string>();
  const chain: Revision[] = [];
  let current: Revision | undefined = target;
  while (current) {
    if (visited.has(current.id)) throw new Error('Revision history contains a cycle.');
    if (current.itemId !== target.itemId) throw new Error('Revision belongs to another note.');
    if (current.encrypted || current.locked) throw new Error('This revision is encrypted or locked and cannot be opened.');
    visited.add(current.id);
    chain.push(current);
    if (!current.parentId) break;
    const parentId: string = current.parentId;
    current = byId.get(parentId);
    if (!current) throw new Error('A parent revision is missing. This version cannot be reconstructed.');
  }
  let title = '';
  let body = '';
  const metadata: Record<string, unknown> = Object.create(null);
  for (const revision of chain.reverse()) {
    title = applyPatch(title, revision.titleDiff);
    body = applyPatch(body, revision.bodyDiff);
    const patch: unknown = JSON.parse(revision.metadataDiff.replace(/[\n\r]/g, ''));
    if (!patch || typeof patch !== 'object' || !('new' in patch) || !patch.new ||
        typeof patch.new !== 'object' || Array.isArray(patch.new) ||
        !('deleted' in patch) || !Array.isArray(patch.deleted) ||
        !patch.deleted.every(key => typeof key === 'string')) {
      throw new Error('Invalid revision metadata patch.');
    }
    Object.assign(metadata, patch.new);
    for (const key of patch.deleted) delete metadata[key];
  }
  return { title, body, metadata };
}

export function reconstructRevision(target: Revision, revisions: readonly Revision[]): { title: string; body: string } {
  const { title, body } = reconstructRevisionFull(target, revisions);
  return { title, body };
}

export function rebaseRevision(serialized: string, revision: Revision, revisions: readonly Revision[]): string {
  if (parseRevision(serialized).id !== revision.id) throw new Error('Revision changed before cleanup.');
  const { title, body, metadata } = reconstructRevisionFull(revision, revisions);
  let output = setMetadata(serialized, 'parent_id', '');
  output = setMetadata(output, 'title_diff', escapeField(JSON.stringify(JSON.stringify(dmp.patch_make('', title)))));
  output = setMetadata(output, 'body_diff', escapeField(JSON.stringify(JSON.stringify(dmp.patch_make('', body)))));
  output = setMetadata(output, 'metadata_diff', escapeField(JSON.stringify({ new: metadata, deleted: [] })));
  return setMetadata(output, 'updated_time', new Date().toISOString());
}

export function planHistoryCleanup(revisions: readonly Revision[], cutoff: number): {
  rebase: Revision[]; remove: Revision[]; skipped: number;
} {
  const byId = new Map(revisions.map(revision => [revision.id, revision]));
  if (byId.size !== revisions.length) throw new Error('Duplicate revision IDs prevent history cleanup.');
  for (const revision of revisions) {
    if (!revision.parentId) continue;
    const parent = byId.get(revision.parentId);
    if (!parent || parent.itemId !== revision.itemId) throw new Error('A parent revision is missing or belongs to another note.');
  }
  const groups = new Map<string, Revision[]>();
  for (const revision of revisions) {
    const group = groups.get(revision.itemId) ?? [];
    group.push(revision);
    groups.set(revision.itemId, group);
  }
  const rebase: Revision[] = [];
  const remove: { revision: Revision; depth: number }[] = [];
  let skipped = 0;
  for (const group of groups.values()) {
    if (group.some(revision => revision.encrypted || revision.locked)) {
      skipped += group.length;
      continue;
    }
    const latest = group.reduce((max, revision) => Math.max(max, revision.itemUpdatedTime), 0);
    const removeIds = new Set(group.filter(revision => revision.itemUpdatedTime > 0 &&
      revision.itemUpdatedTime < cutoff && revision.itemUpdatedTime < latest).map(revision => revision.id));
    for (const revision of group) {
      let current: Revision | undefined = revision;
      let depth = 0;
      const visited = new Set<string>();
      while (current.parentId) {
        if (visited.has(current.id)) throw new Error('Revision history contains a cycle.');
        visited.add(current.id);
        const parent: Revision | undefined = byId.get(current.parentId);
        if (!parent || parent.itemId !== revision.itemId) throw new Error('A parent revision is missing or belongs to another note.');
        current = parent;
        depth++;
      }
      if (removeIds.has(revision.id)) remove.push({ revision, depth });
      else if (removeIds.has(revision.parentId)) rebase.push(revision);
    }
  }
  remove.sort((a, b) => b.depth - a.depth || a.revision.id.localeCompare(b.revision.id));
  return { rebase, remove: remove.map(item => item.revision), skipped };
}

export function createRevision(note: ParsedNote, id: string): string {
  if (note.encrypted || metadataValue(note.metadata, 'is_locked') === '1') {
    throw new Error('Cannot create history for an encrypted or locked note.');
  }
  const excluded = new Set(['type_', 'title', 'body', 'created_time', 'updated_time', 'encryption_applied',
    'encryption_cipher_text', 'is_conflict', 'user_data']);
  const numeric = new Set(['is_todo', 'todo_due', 'todo_completed', 'order', 'markup_language', 'is_shared',
    'deleted_time', 'is_locked', 'latitude', 'longitude', 'altitude']);
  const metadata: Record<string, string | number> = {};
  for (const line of note.metadata.split('\n')) {
    const match = /^([a-z_]+):[ \t]*(.*)$/.exec(line);
    if (!match || excluded.has(match[1])) continue;
    const [, key, raw] = match;
    if ((key === 'user_created_time' && raw === metadataValue(note.metadata, 'created_time')) ||
        (key === 'user_updated_time' && raw === metadataValue(note.metadata, 'updated_time'))) continue;
    const value = unescapeField(raw);
    if (numeric.has(key) || key === 'user_created_time' || key === 'user_updated_time') {
      const number = key.startsWith('user_') ? value ? Date.parse(value) : 0 : Number(value);
      if (!Number.isFinite(number)) throw new Error(`Invalid note metadata: ${key}. History cannot be created.`);
      metadata[key] = number;
    } else {
      metadata[key] = value;
    }
  }
  const updated = Date.parse(metadataValue(note.metadata, 'updated_time'));
  if (!Number.isFinite(updated)) throw new Error('The note has an invalid update time; history cannot be created.');
  const now = new Date().toISOString();
  const fields: Record<string, string> = {
    id, parent_id: '', item_type: '1', item_id: note.id, item_updated_time: String(updated),
    title_diff: JSON.stringify(JSON.stringify(dmp.patch_make('', note.title))),
    body_diff: JSON.stringify(JSON.stringify(dmp.patch_make('', note.body))),
    metadata_diff: JSON.stringify({ new: metadata, deleted: [] }),
    created_time: now, updated_time: now, encryption_cipher_text: '', encryption_applied: '0',
    is_locked: '0', type_: '13',
  };
  return Object.entries(fields).map(([key, value]) => `${key}: ${escapeField(value)}`).join('\n');
}
