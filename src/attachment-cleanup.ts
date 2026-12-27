import { metadataValue, parseNote } from './joplin-items.ts';
import { parseRevision, reconstructRevisionFull } from './note-history.ts';

type RawItem = { name: string; serialized: string };
type Resource = { name: string; id: string; encrypted: boolean };

export function findUnusedAttachments<T extends Resource>(
  resources: readonly T[], rawItems: readonly RawItem[], revisionItems: readonly string[], hasDraft: boolean, now: number,
): T[] {
  if (hasDraft) throw new Error('Save or discard the current draft before reviewing attachments.');
  for (const { serialized } of rawItems) {
    const item = parseNote(serialized);
    if (item.encrypted || metadataValue(item.metadata, 'is_locked') === '1') {
      throw new Error('Encrypted or locked items prevent a safe attachment reference check.');
    }
  }
  const revisions = revisionItems.map(serialized => parseRevision(serialized));
  const historyTexts = revisions.map(revision => JSON.stringify(reconstructRevisionFull(revision, revisions)).toLowerCase());
  const cutoff = now - 7 * 86400000;
  return resources.filter(resource => {
    const raw = rawItems.find(item => item.name === resource.name);
    if (!raw || resource.encrypted) return false;
    const metadata = parseNote(raw.serialized).metadata;
    if (metadataValue(metadata, 'is_shared') === '1' || metadataValue(metadata, 'share_id')) return false;
    const created = Date.parse(metadataValue(metadata, 'created_time'));
    const updated = Date.parse(metadataValue(metadata, 'updated_time'));
    const blobUpdated = Number(metadataValue(metadata, 'blob_updated_time'));
    if (!Number.isFinite(created) || !Number.isFinite(updated) || !Number.isFinite(blobUpdated) ||
        Math.max(created, updated, blobUpdated) > cutoff) return false;
    const id = resource.id.toLowerCase();
    return !rawItems.some(item => item.name !== resource.name && item.serialized.toLowerCase().includes(id)) &&
      !historyTexts.some(text => text.includes(id));
  });
}
