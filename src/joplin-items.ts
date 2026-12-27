export type ParsedNote = {
  id: string;
  title: string;
  body: string;
  metadata: string;
  encrypted: boolean;
  locked: boolean;
  type: number;
  parentId: string;
  deleted: boolean;
};

export function getItemType(serialized: string): number {
  const matches = Array.from(serialized.matchAll(/^type_:[ \t]*(\d+)[ \t]*\r?$/gm));
  const match = matches.at(-1);
  if (!match) throw new Error('Joplin item metadata is missing its type field.');
  return Number(match[1]);
}

export function metadataValue(metadata: string, key: string): string {
  return metadata.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1].trim() ?? '';
}

export function parseNote(serialized: string): ParsedNote {
  const matches = Array.from(serialized.matchAll(/(?:^|\n\n)id: ([a-f\d]{32})(?=\n)/gi));
  const match = matches.at(-1);
  if (!match) throw new Error('Could not locate the Joplin item metadata. This item was not changed.');
  const metadata = serialized.slice(match.index + (match[0].startsWith('\n\n') ? 2 : 0));
  const content = serialized.slice(0, match.index);
  const separator = content.indexOf('\n\n');
  return {
    id: match[1],
    title: separator < 0 ? content : content.slice(0, separator),
    body: separator < 0 ? '' : content.slice(separator + 2),
    metadata,
    encrypted: metadataValue(metadata, 'encryption_applied') === '1',
    locked: metadataValue(metadata, 'is_locked') === '1',
    type: getItemType(metadata),
    parentId: metadataValue(metadata, 'parent_id'),
    deleted: Number(metadataValue(metadata, 'deleted_time')) > 0,
  };
}

export function updateMetadata(metadata: string, key: string, value: string): string {
  const pattern = new RegExp(`^${key}:.*$`, 'm');
  if (!pattern.test(metadata)) throw new Error(`Joplin item is missing its ${key} field.`);
  return metadata.replace(pattern, () => `${key}: ${value}`);
}

export function setMetadata(metadata: string, key: string, value: string): string {
  return new RegExp(`^${key}:`, 'm').test(metadata)
    ? updateMetadata(metadata, key, value)
    : `${metadata}\n${key}: ${value}`;
}

export function serializeEditedNote(note: ParsedNote, title: string, body: string): string {
  const now = new Date().toISOString();
  let metadata = setMetadata(note.metadata, 'updated_time', now);
  metadata = setMetadata(metadata, 'user_updated_time', now);
  return `${title}\n\n${body}\n\n${metadata}`;
}

export function createMetadataItem(id: string, type: number, fields: Record<string, string>): string {
  const now = new Date().toISOString();
  const properties = {
    id, created_time: now, updated_time: now, user_created_time: now, user_updated_time: now,
    encryption_cipher_text: '', encryption_applied: '0', is_shared: '0', share_id: '',
    ...fields, type_: String(type),
  };
  return Object.entries(properties).map(([key, value]) =>
    `${key}: ${value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}`,
  ).join('\n');
}

export function resourceId(url: string): string | null {
  return url.match(/^:\/([a-f\d]{32})$/i)?.[1].toLowerCase() ?? null;
}

export function escapeMarkdownLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/([\[\]])/g, '\\$1').replace(/[\r\n]/g, ' ');
}

export function unescapeItemTitle(title: string): string {
  return title.replace(/\\\\|\\n|\\r/g, value => value === '\\n' ? '\n' : value === '\\r' ? '\r' : '\\');
}

export function todoFields(metadata: string): { todo: boolean; completed: number; due: number } {
  return {
    todo: metadataValue(metadata, 'is_todo') === '1',
    completed: Number(metadataValue(metadata, 'todo_completed')) || 0,
    due: Number(metadataValue(metadata, 'todo_due')) || 0,
  };
}

export function adjacentNoteName(
  notes: readonly { name: string }[], selectedName: string | null, offset: number,
): string | undefined {
  const index = notes.findIndex(note => note.name === selectedName);
  return index < 0 ? undefined : notes[index + offset]?.name;
}

export function tagNameExists(
  tags: readonly { id: string; title: string; encrypted: boolean }[], title: string, exceptId?: string,
): boolean {
  return tags.some(tag => !tag.encrypted && tag.id !== exceptId &&
    tag.title.toLocaleLowerCase() === title.toLocaleLowerCase());
}
