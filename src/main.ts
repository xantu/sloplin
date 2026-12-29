import type {
  WysiwygFormat,
  WysiwygMarkdownEditor,
  WysiwygToolbarCommand,
} from './wysiwyg-editor';
import {
  adjacentNoteName, createMetadataItem, escapeMarkdownLabel, getItemType, metadataValue, parseNote,
  resourceId, serializeEditedNote, setMetadata, tagNameExists, todoFields, unescapeItemTitle, updateMetadata,
} from './joplin-items';
import type { ParsedNote } from './joplin-items';
import { matchesSearch, parseSearch } from './note-search';
import { createRevision, parseRevision, planHistoryCleanup, rebaseRevision, reconstructRevision } from './note-history';
import { findUnusedAttachments } from './attachment-cleanup';
import { richTextMayChangeMarkdown } from './markdown-risk';
import { activeMasterKey, encryptionFingerprint, parseSyncConfig, syncConfigSupportsWrites } from './sync-config';
import { decryptBytes, decryptItem, encryptBytes, encryptItem, itemCipherText, itemFields } from './e2ee';
import { KeyStore } from './key-store';
import type { LoadedKey } from './e2ee';
import type { Revision } from './note-history';
import type { SyncConfig } from './sync-config';

type Session = {
  id: string;
  user_id: string;
};

type ServerItem = {
  id: string;
  name: string;
  updated_time: string;
};

type ListedNote = {
  name: string;
  jop_id: string;
  jop_type: 1;
  jop_encryption_applied: number;
  title: string;
  parent_id: string;
  body: string;
  updated: number;
  created: number;
  deleted: boolean;
  todo: boolean;
  completed: number;
  due: number;
};

type Notebook = {
  name: string;
  id: string;
  title: string;
  parent_id: string;
  encrypted: boolean;
  shared: boolean;
};

type PaginatedItems = {
  items: ServerItem[];
  has_more: boolean;
  cursor?: string;
};

type Tag = { name: string; id: string; title: string; encrypted: boolean; serialized: string };
type NoteTag = { name: string; id: string; noteId: string; tagId: string; encrypted: boolean };
type Resource = {
  name: string; id: string; title: string; mime: string; encrypted: boolean; blobEncrypted: boolean; size: number; version: string;
};
type Library = { notes: ListedNote[]; notebooks: Notebook[]; deletedNotebooks: Notebook[]; tags: Tag[]; noteTags: NoteTag[]; resources: Resource[]; revisions: string[]; rawItems: { name: string; serialized: string }[]; wireItems: Map<string, string> };
type ItemChanges = { created: number; updated: number; deleted: number };

function emptyChanges(): ItemChanges {
  return { created: 0, updated: 0, deleted: 0 };
}

function noteUnavailable(note: ParsedNote | null): boolean {
  return Boolean(note && (note.encrypted || note.locked));
}

function listedNote(name: string, item: ParsedNote): ListedNote {
  return {
    name,
    jop_id: item.id,
    jop_type: 1,
    jop_encryption_applied: noteUnavailable(item) ? 1 : 0,
    title: noteUnavailable(item) ? '' : item.title,
    parent_id: item.parentId,
    body: noteUnavailable(item) ? '' : item.body,
    updated: Date.parse(metadataValue(item.metadata, 'updated_time')) || 0,
    created: Date.parse(metadataValue(item.metadata, 'created_time')) || 0,
    deleted: item.deleted,
    ...todoFields(item.metadata),
  };
}

const apiMinVersion = '2.6.0';
const rootNotebookId = '000000000000000000000000000000F1';
const locationKeyPrefix = 'sloplin:last-location:';

class JoplinApi {
  public keys: KeyStore | null = null;
  // Sync configuration that writes were enabled for; decides whether new data is encrypted.
  public config: SyncConfig | null = null;
  private sharedFolderIds = new Set<string>();
  private syncSnapshot = new Map<string, string>();
  private knownItems = new Set<string>();
  private remoteChanges = new Map<string, keyof ItemChanges>();

  public constructor(private readonly baseUrl: string, private session: Session | null = null) {
    if (session) this.keys = new KeyStore(this.accountKey());
  }

  public async login(email: string, password: string): Promise<Session> {
    let response: Response;
    try {
      response = await fetch(this.url('api/sessions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-MIN-VERSION': apiMinVersion,
        },
        body: JSON.stringify({ email, password, version: '0.1.0' }),
        credentials: 'omit',
      });
    } catch (error) {
      throw new Error(
        `Could not reach Joplin Server from this browser. Check the server URL and CORS allowlist. ${
          error instanceof Error ? error.message : ''
        }`.trim(),
      );
    }

    const session = await this.readJson<Session>(response);
    if (!session || typeof session.id !== 'string' || !session.id ||
        typeof session.user_id !== 'string' || !session.user_id) {
      throw new Error('Joplin Server returned an invalid session.');
    }
    this.session = session;
    this.keys = new KeyStore(this.accountKey());
    return session;
  }

  private accountKey(): string {
    if (!this.session) throw new Error('Not connected to Joplin Server.');
    return JSON.stringify([this.baseUrl, this.session.user_id]);
  }

  public get encrypting(): boolean {
    return Boolean(this.config?.e2ee);
  }

  public canEncrypt(config: SyncConfig): boolean {
    const key = activeMasterKey(config);
    return Boolean(key && this.keys?.has(key.id) && this.keys.matches(config));
  }

  public clearSession(): void {
    this.session = null;
  }

  public settingsKey(): string {
    if (!this.session) throw new Error('Not connected to Joplin Server.');
    return `joplin-web:history-retention:${JSON.stringify([this.baseUrl, this.session.user_id])}`;
  }

  public locationKey(): string {
    if (!this.session) throw new Error('Not connected to Joplin Server.');
    return `${locationKeyPrefix}${JSON.stringify([this.baseUrl, this.session.user_id])}`;
  }

  public async listItems(): Promise<Library> {
    const notes: ListedNote[] = [];
    const notebooks: Notebook[] = [];
    const deletedNotebooks: Notebook[] = [];
    const tags: Tag[] = [];
    const noteTags: NoteTag[] = [];
    const resources: Resource[] = [];
    const revisions: string[] = [];
    const rawItems: { name: string; serialized: string }[] = [];
    const wireItems = new Map<string, string>();
    const sharedFolderIds = new Set<string>();

    const listChildren = async (): Promise<ServerItem[]> => {
      let cursor: string | undefined;
      const children: ServerItem[] = [];
      const seenCursors = new Set<string>();

      do {
        const url = new URL(this.url('api/items/root:/:/children'));
        url.searchParams.set('limit', '100');
        if (cursor) url.searchParams.set('cursor', cursor);

        const page = await this.requestJson<PaginatedItems>(url);
        children.push(...page.items);
        cursor = page.has_more ? page.cursor : undefined;

        if (page.has_more && !cursor) {
          throw new Error('Joplin Server returned another page without a pagination cursor.');
        }
        if (cursor) {
          if (seenCursors.has(cursor)) throw new Error('Joplin Server repeated a pagination cursor. Synchronisation stopped.');
          seenCursors.add(cursor);
        }
      } while (cursor);

      return children;
    };

    const itemFiles = (await listChildren()).filter(item => item.name.endsWith('.md'));
    for (let index = 0; index < itemFiles.length; index += 16) {
      const batch = itemFiles.slice(index, index + 16);
      const parsedItems = await Promise.all(
        batch.map(async item => {
          const wire = await this.getItemText(item.name);
          const serialized = await this.decryptNote(wire);
          const type = getItemType(serialized);
          return {
            name: item.name,
            item: [1, 2, 4, 5, 6].includes(type) ? parseNote(serialized) : null,
            serialized,
            wire,
          };
        }),
      );

      for (const { name, item, serialized, wire } of parsedItems) {
        rawItems.push({ name, serialized });
        wireItems.set(name, wire);
        if (item?.type === 2 && metadataValue(item.metadata, 'share_id')) sharedFolderIds.add(item.id);
        if (getItemType(serialized) === 13) revisions.push(serialized);
        if (!item) continue;

        if (item.type === 1) {
          notes.push(listedNote(name, item));
        } else if (item.type === 2) {
          (item.deleted ? deletedNotebooks : notebooks).push({
            name,
            id: item.id,
            title: item.encrypted ? '' : item.title,
            parent_id: item.parentId,
            encrypted: item.encrypted,
            shared: Boolean(metadataValue(item.metadata, 'share_id')),
          });
        } else if (item.type === 5) {
          tags.push({ name, id: item.id, title: unescapeItemTitle(item.title), encrypted: item.encrypted, serialized });
        } else if (item.type === 6) {
          noteTags.push({
            name, id: item.id, noteId: metadataValue(item.metadata, 'note_id'),
            tagId: metadataValue(item.metadata, 'tag_id'), encrypted: item.encrypted,
          });
        } else if (item.type === 4) {
          resources.push({
            name, id: item.id, title: unescapeItemTitle(item.title), mime: metadataValue(item.metadata, 'mime'),
            size: Number(metadataValue(item.metadata, 'size')) || 0,
            version: `${metadataValue(item.metadata, 'updated_time')}:${metadataValue(item.metadata, 'blob_updated_time')}`,
            encrypted: item.encrypted,
            blobEncrypted: metadataValue(item.metadata, 'encryption_blob_encrypted') === '1',
          });
        }
      }
    }
    this.sharedFolderIds = sharedFolderIds;
    this.knownItems = new Set(wireItems.keys());

    return {
      notes: notes.sort((a, b) => a.name.localeCompare(b.name)),
      notebooks: notebooks.sort((a, b) => a.title.localeCompare(b.title) || a.name.localeCompare(b.name)),
      deletedNotebooks: deletedNotebooks.sort((a, b) => a.title.localeCompare(b.title) || a.name.localeCompare(b.name)),
      tags: tags.sort((a, b) => a.title.localeCompare(b.title)),
      noteTags,
      resources,
      revisions,
      rawItems,
      wireItems,
    };
  }

  public finishSync(items: Map<string, string>, initial = false): { local: ItemChanges; remote: ItemChanges } {
    const local = emptyChanges();
    if (!initial) {
      for (const [name, content] of items) {
        if (!this.syncSnapshot.has(name)) local.created++;
        else if (this.syncSnapshot.get(name) !== content) local.updated++;
      }
      for (const name of this.syncSnapshot.keys()) if (!items.has(name)) local.deleted++;
    }
    this.syncSnapshot = items;
    const remote = emptyChanges();
    for (const change of this.remoteChanges.values()) remote[change]++;
    this.remoteChanges.clear();
    return { local, remote };
  }

  public async getNote(name: string): Promise<string> {
    const text = await this.getItemText(name);
    this.knownItems.add(name);
    return this.decryptNote(text);
  }

  private getItemText(name: string): Promise<string> {
    return this.requestText(this.url(`api/items/root:/${encodeItemName(name)}:/content`));
  }

  private async decryptNote(serialized: string): Promise<string> {
    const keys = this.keys;
    if (!keys?.unlocked || !serialized.includes('encryption_applied: 1')) return serialized;
    try {
      if (itemCipherText(serialized) === null) return serialized;
    } catch {
      return serialized;
    }
    const generation = keys.generation;
    let plainText: string;
    try {
      plainText = await decryptItem(serialized, keys.lookup);
    } catch {
      // Items that cannot be decrypted stay locked, as in Joplin.
      return serialized;
    }
    if (keys !== this.keys || generation !== keys.generation) throw new Error('Encryption was locked while loading notes.');
    return plainText;
  }

  public async saveNote(name: string, content: string): Promise<void> {
    if (this.encrypting) {
      const fields = itemFields(content);
      if (fields.get('share_id') || fields.get('is_shared') === '1' || this.sharedFolderIds.has(fields.get('parent_id') ?? '')) {
        throw new Error('Changing shared or published items is not supported while encryption is enabled.');
      }
      content = await this.encrypt(key => encryptItem(content, key.id, key.loaded));
    }
    await this.upload(name, new Blob([content], { type: 'text/plain;charset=utf-8' }));
    const previous = this.remoteChanges.get(name);
    this.remoteChanges.set(name, previous === 'created' || (!previous && !this.knownItems.has(name)) ? 'created' : 'updated');
    this.knownItems.add(name);
    this.syncSnapshot.set(name, content);
  }

  public async saveFile(name: string, content: Blob): Promise<void> {
    if (!name.startsWith('.resource/')) throw new Error('Only attachments can be uploaded as files.');
    if (this.encrypting) {
      const bytes = new Uint8Array(await content.arrayBuffer());
      content = new Blob([await this.encrypt(key => encryptBytes(bytes, key.id, key.loaded))], { type: 'text/plain' });
    }
    await this.upload(name, content);
    this.remoteChanges.set(name, 'created');
  }

  private async encrypt(action: (key: { id: string; loaded: LoadedKey }) => Promise<string>): Promise<string> {
    const config = this.config;
    const key = config && activeMasterKey(config);
    const loaded = key && this.canEncrypt(config) ? this.keys?.lookup(key.id) : undefined;
    if (!key || !loaded) throw new Error('Unlock encryption before making changes.');
    return action({ id: key.id, loaded });
  }

  private async upload(name: string, content: Blob): Promise<void> {
    const form = new FormData();
    form.append('file', content, 'item');

    await this.request(this.url(`api/items/root:/${encodeItemName(name)}:/content`), {
      method: 'PUT',
      body: form,
    });
  }

  public async deleteItem(name: string): Promise<void> {
    await this.request(this.url(`api/items/root:/${encodeItemName(name)}:`), { method: 'DELETE' });
    this.syncSnapshot.delete(name);
    this.knownItems.delete(name);
    if (this.remoteChanges.get(name) === 'created') this.remoteChanges.delete(name);
    else this.remoteChanges.set(name, 'deleted');
  }

  public async getSyncConfig(): Promise<SyncConfig> {
    const text = await this.requestText(this.url('api/items/root:/info.json:/content'));
    return parseSyncConfig(text);
  }

  public async getFile(name: string, encrypted = false, maxSize = Infinity): Promise<Blob> {
    const response = await this.request(this.url(`api/items/root:/${encodeItemName(name)}:/content`));
    const blob = await response.blob();
    // Encrypted data is about 1.4 times larger than the original because it is base64-encoded.
    if (blob.size > (encrypted ? maxSize * 1.5 + 65536 : maxSize)) throw new Error('The attachment is too large to open.');
    if (!encrypted) return blob;
    const keys = this.keys;
    if (!keys?.unlocked) throw new Error('Unlock encryption to open this attachment.');
    const generation = keys.generation;
    const bytes = await decryptBytes(await blob.text(), keys.lookup);
    if (keys !== this.keys || generation !== keys.generation) throw new Error('Encryption was locked while opening the attachment.');
    if (bytes.length > maxSize) throw new Error('The attachment is too large to open.');
    return new Blob([bytes]);
  }

  private url(path: string): string {
    return `${this.baseUrl}/${path}`;
  }

  private async requestJson<T>(url: string | URL): Promise<T> {
    const response = await this.request(url);
    return this.readJson<T>(response);
  }

  private async requestText(url: string): Promise<string> {
    const response = await this.request(url);
    return response.text();
  }

  private async request(url: string | URL, init: RequestInit = {}): Promise<Response> {
    if (!this.session) throw new Error('Not connected to Joplin Server.');

    const headers = new Headers(init.headers);
    headers.set('X-API-AUTH', this.session.id);
    headers.set('X-API-MIN-VERSION', apiMinVersion);

    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers,
        credentials: 'omit',
      });
    } catch (error) {
      throw new Error(
        `Could not reach Joplin Server from this browser. Check the server URL and CORS allowlist. ${
          error instanceof Error ? error.message : ''
        }`.trim(),
      );
    }

    if (response.status === 403) {
      const error = await this.responseError(response);
      throw new Error(`${error.message} Reconnect if your session has expired.`);
    }

    if (!response.ok) throw await this.responseError(response);
    return response;
  }

  private async readJson<T>(response: Response): Promise<T> {
    if (!response.ok) throw await this.responseError(response);

    try {
      return (await response.json()) as T;
    } catch {
      throw new Error('Joplin Server returned an invalid JSON response.');
    }
  }

  private async responseError(response: Response): Promise<Error> {
    let detail = '';
    try {
      const payload: unknown = await response.json();
      if (payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') {
        detail = payload.error;
      }
    } catch {
      // Some reverse proxies return non-JSON error pages.
    }

    if (response.status === 403 && !detail) {
      detail = 'Joplin Server denied the request. Check account permissions and API login settings.';
    }

    return new Error(detail || `Joplin Server returned HTTP ${response.status}.`);
  }
}

function encodeItemName(name: string): string {
  return name.split('/').map(part => encodeURIComponent(part)).join('/');
}

function createSerializedNote(title: string, body: string, id: string, parentId: string): string {
  const now = new Date().toISOString();
  return `${title}\n\n${body}\n\nid: ${id}
parent_id: ${parentId}
created_time: ${now}
updated_time: ${now}
is_conflict: 0
latitude: 0.00000000
longitude: 0.00000000
altitude: 0.0000
author:
source_url:
is_todo: 0
todo_due: 0
todo_completed: 0
source: sloplin
source_application: sloplin
application_data:
order: 0
user_created_time: ${now}
user_updated_time: ${now}
encryption_cipher_text:
encryption_applied: 0
markup_language: 1
is_shared: 0
share_id:
conflict_original_id:
master_key_id:
user_data:
deleted_time: 0
is_locked: 0
extracted_resource_ids:
type_: 1`;
}

function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing required page element: ${id}`);
  return element as T;
};

const connectPanel = byId<HTMLElement>('connect-panel');
const connectionLoading = byId<HTMLElement>('connection-loading');
const connectForm = byId<HTMLFormElement>('connect-form');
const connectButton = byId<HTMLButtonElement>('connect-button');
const serverUrlLabel = byId<HTMLLabelElement>('server-url-label');
const serverUrlInput = byId<HTMLInputElement>('server-url');
const workspace = byId<HTMLElement>('workspace');
const connectionState = byId<HTMLElement>('connection-state');
const disconnectButton = byId<HTMLButtonElement>('disconnect-button');
const settingsButton = byId<HTMLButtonElement>('settings-button');
const encryptionButton = byId<HTMLButtonElement>('encryption-button');
const unlockDialog = byId<HTMLDialogElement>('unlock-dialog');
const unlockForm = byId<HTMLFormElement>('unlock-form');
const unlockPassword = byId<HTMLInputElement>('unlock-password');
const unlockPersist = byId<HTMLInputElement>('unlock-persist');
const unlockError = byId<HTMLElement>('unlock-error');
const settingsDialog = byId<HTMLDialogElement>('settings-dialog');
const settingsForm = byId<HTMLFormElement>('settings-form');
const autosaveDelayInput = byId<HTMLInputElement>('autosave-delay');
const noteTimestampSetting = byId<HTMLInputElement>('note-timestamp-setting');
const themePreferenceInput = byId<HTMLSelectElement>('theme-preference');
const reopenPreferenceInput = byId<HTMLSelectElement>('reopen-preference');
const wysiwygWarningSetting = byId<HTMLInputElement>('wysiwyg-warning-setting');
const historyRetention = byId<HTMLInputElement>('history-retention');
const historyCleanup = byId<HTMLButtonElement>('history-cleanup');
const attachmentsReview = byId<HTMLButtonElement>('attachments-review');
const attachmentsDialog = byId<HTMLDialogElement>('attachments-dialog');
const unusedAttachments = byId<HTMLElement>('unused-attachments');
const attachmentsDelete = byId<HTMLButtonElement>('attachments-delete');
const notesList = byId<HTMLElement>('notes-list');
const selectNotesButton = byId<HTMLButtonElement>('select-notes-button');
const selectionToolbar = byId<HTMLElement>('selection-toolbar');
const selectionCount = byId<HTMLElement>('selection-count');
const contextMenu = byId<HTMLElement>('note-context-menu');
const batchMoveDialog = byId<HTMLDialogElement>('batch-move-dialog');
const batchMoveForm = byId<HTMLFormElement>('batch-move-form');
const batchMoveParent = byId<HTMLSelectElement>('batch-move-parent');
const batchTagsDialog = byId<HTMLDialogElement>('batch-tags-dialog');
const batchTagsForm = byId<HTMLFormElement>('batch-tags-form');
const batchTagsAction = byId<HTMLSelectElement>('batch-tags-action');
const batchTagOptions = byId<HTMLElement>('batch-tag-options');
const notesCount = byId<HTMLElement>('notes-count');
const notesHeading = byId<HTMLElement>('notes-heading');
const allNotesButton = byId<HTMLButtonElement>('all-notes-button');
const notebooksList = byId<HTMLElement>('notebooks-list');
const newNoteButton = byId<HTMLButtonElement>('new-note-button');
const editorEmpty = byId<HTMLElement>('editor-empty');
const noteForm = byId<HTMLFormElement>('note-form');
const noteTitle = byId<HTMLInputElement>('note-title');
const noteBody = byId<HTMLTextAreaElement>('note-body');
const wysiwygHost = byId<HTMLElement>('wysiwyg-editor');
const wysiwygToolbar = byId<HTMLElement>('wysiwyg-toolbar');
const deleteTableButton = byId<HTMLButtonElement>('delete-table-button');
const deleteDividerButton = byId<HTMLButtonElement>('delete-divider-button');
const markdownModeButton = byId<HTMLButtonElement>('markdown-mode-button');
const wysiwygModeButton = byId<HTMLButtonElement>('wysiwyg-mode-button');
const editorModeWarning = byId<HTMLElement>('editor-mode-warning');
const editorStatus = byId<HTMLElement>('editor-status');
const encryptionWarning = byId<HTMLElement>('encryption-warning');
const statusMessage = byId<HTMLElement>('status-message');
const noteSearch = byId<HTMLInputElement>('note-search');
const searchHelpButton = byId<HTMLButtonElement>('search-help-button');
const searchHint = byId<HTMLElement>('search-hint');
const searchError = byId<HTMLElement>('search-error');
const noteSort = byId<HTMLSelectElement>('note-sort');
const includeSubnotebooks = byId<HTMLInputElement>('include-subnotebooks');
const synchroniseButton = byId<HTMLButtonElement>('synchronise-button');
const syncDetails = byId<HTMLDetailsElement>('sync-details');
const syncReport = byId<HTMLElement>('sync-report');
const newNotebookButton = byId<HTMLButtonElement>('new-notebook-button');
const editNotebookButton = byId<HTMLButtonElement>('edit-notebook-button');
const deleteNotebookButton = byId<HTMLButtonElement>('delete-notebook-button');
const moveNoteButton = byId<HTMLButtonElement>('move-note-button');
const deleteNoteButton = byId<HTMLButtonElement>('delete-note-button');
const restoreNoteButton = byId<HTMLButtonElement>('restore-note-button');
const permanentDeleteNoteButton = byId<HTMLButtonElement>('permanent-delete-note-button');
const trashButton = byId<HTMLButtonElement>('trash-button');
const itemDialog = byId<HTMLDialogElement>('item-dialog');
const itemDialogForm = byId<HTMLFormElement>('item-dialog-form');
const itemName = byId<HTMLInputElement>('item-name');
const itemParent = byId<HTMLSelectElement>('item-parent');
let dialogAction: 'new-notebook' | 'edit-notebook' | 'move-note' = 'new-notebook';
const noteIsTodo = byId<HTMLInputElement>('note-is-todo');
const noteTodoCompleted = byId<HTMLInputElement>('note-todo-completed');
const noteTodoDue = byId<HTMLInputElement>('note-todo-due');
const tagFilter = byId<HTMLSelectElement>('tag-filter');
const todoFilter = byId<HTMLSelectElement>('todo-filter');
const tagsButton = byId<HTMLButtonElement>('tags-button');
const tagsDialog = byId<HTMLDialogElement>('tags-dialog');
const tagsForm = byId<HTMLFormElement>('tags-form');
const tagOptions = byId<HTMLElement>('tag-options');
const newTagName = byId<HTMLInputElement>('new-tag-name');
const attachButton = byId<HTMLButtonElement>('attach-button');
const attachmentInput = byId<HTMLInputElement>('attachment-input');
const noteAttachments = byId<HTMLElement>('note-attachments');
const exportButton = byId<HTMLButtonElement>('export-button');
const editorActions = byId<HTMLDetailsElement>('editor-actions');
const historyButton = byId<HTMLButtonElement>('history-button');
const historyDialog = byId<HTMLDialogElement>('history-dialog');
const historyVersions = byId<HTMLSelectElement>('history-versions');
const historyPreview = byId<HTMLTextAreaElement>('history-preview');
const historyMessage = byId<HTMLElement>('history-message');
const historyRestore = byId<HTMLButtonElement>('history-restore');
const conflictDialog = byId<HTMLDialogElement>('conflict-dialog');
const conflictDraft = byId<HTMLTextAreaElement>('conflict-draft');
const conflictServer = byId<HTMLTextAreaElement>('conflict-server');
const conflictRebase = byId<HTMLButtonElement>('conflict-rebase');
const previousNoteButton = byId<HTMLButtonElement>('previous-note-button');
const nextNoteButton = byId<HTMLButtonElement>('next-note-button');
const manageTagsButton = byId<HTMLButtonElement>('manage-tags-button');
const manageTagsDialog = byId<HTMLDialogElement>('manage-tags-dialog');
const manageTagsForm = byId<HTMLFormElement>('manage-tags-form');
const manageTagSelect = byId<HTMLSelectElement>('manage-tag-select');
const manageTagName = byId<HTMLInputElement>('manage-tag-name');
const manageTagCreate = byId<HTMLButtonElement>('manage-tag-create');
const manageTagDelete = byId<HTMLButtonElement>('manage-tag-delete');
const manageTagRename = byId<HTMLButtonElement>('manage-tag-rename');
let tags: Tag[] = [];
let noteTags: NoteTag[] = [];
let resources: Resource[] = [];
let tagSnapshot = '';
let todoCompletedTime = 0;
let loadedTodoDueInput = '';
let loadedTodoDue = 0;
const resourceUrls = new Map<string, { signature: string; promise: Promise<string> }>();
const objectUrls = new Set<string>();
const maxAttachmentSize = 50 * 1024 * 1024;
const supportedImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

let api: JoplinApi | null = null;
let writesAllowed = false;
let lockedServerUrl: string | null = null;
let revisionServiceEnabled = true;
let notes: ListedNote[] = [];
let notebooks: Notebook[] = [];
let deletedNotebooks: Notebook[] = [];
let selectedNotebookId: string | null = null;
let selectedName: string | null = null;
let selectedNote: ParsedNote | null = null;
const selectedNames = new Set<string>();
let selectionAnchor: string | null = null;
let selectionMode = false;
let contextReturnName: string | null = null;
let noteSnapshots = new Map<string, string>();
let batchTargets: { note: ListedNote; snapshot: string; tagSnapshot: string }[] = [];
let creatingNote = false;
let editorMode: 'markdown' | 'wysiwyg' = 'markdown';
let wysiwygEditor: WysiwygMarkdownEditor | null = null;
let wysiwygSourceMarkdown = '';
let wysiwygInitialMarkdown = '';
let wysiwygReady = false;
let wysiwygFormat: WysiwygFormat | null = null;
let busy = false;
let autosaving = false;
let statusTimer = 0;
let showingTrash = false;
let newNoteParentId = rootNotebookId;
let autosaveTimer = 0;
const defaultAutosaveDelay = 3;
const maxAutosaveDelay = Math.floor(2147483647 / 1000);
const autosaveDelayStorageKey = 'sloplin:autosave-delay';
let autosaveDelay = defaultAutosaveDelay;
const noteTimestampStorageKey = 'sloplin:show-note-timestamp';
let showNoteTimestamp = true;
let autosaveBlocked = false;
let autosaveSuppressed = false;
let historyRetentionDays = 0;
let historyCleanupTimer = 0;
const lastSnapshotAt = new Map<string, number>();
const sessionStorageKey = 'sloplin:session';
const themeStorageKey = 'sloplin:theme';
const wysiwygWarningStorageKey = 'sloplin:wysiwyg-warning';
const reopenPreferenceStorageKey = 'sloplin:reopen-preference';
type ThemePreference = 'auto' | 'light' | 'dark';
type ReopenPreference = 'none' | 'notebook' | 'note';
type LastLocation = {
  notebookId: string | null;
  notebookTrash: boolean;
  noteName: string | null;
  noteNotebookId: string | null;
};
let themePreference: ThemePreference = 'auto';
let showWysiwygWarning = true;
let reopenPreference: ReopenPreference = 'none';
let lastLocation: LastLocation = emptyLastLocation();

function emptyLastLocation(): LastLocation {
  return { notebookId: null, notebookTrash: false, noteName: null, noteNotebookId: null };
}

function scheduleAutosave(): void {
  window.clearTimeout(autosaveTimer);
  if (!autosaveDelay || !api || !writesAllowed || noteForm.hidden || autosaveBlocked || autosaveSuppressed ||
      noteUnavailable(selectedNote) || selectedNote?.deleted || !hasUnsavedChanges() || !noteTitle.value.trim()) return;
  autosaveTimer = window.setTimeout(() => {
    if (busy || document.querySelector('dialog[open]')) {
      scheduleAutosave();
      return;
    }
    void saveCurrentNote(true);
  }, autosaveDelay * 1000);
}

function validAutosaveDelay(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= maxAutosaveDelay;
}

function showMobilePane(pane: 'notebooks' | 'notes' | 'editor'): void {
  workspace.dataset.pane = pane;
  for (const button of workspace.querySelectorAll<HTMLButtonElement>('[data-mobile-pane]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mobilePane === pane));
  }
  editorActions.open = false;
}

workspace.querySelectorAll<HTMLButtonElement>('[data-mobile-pane]').forEach(button => {
  button.addEventListener('click', () => {
    const pane = button.dataset.mobilePane;
    if (pane === 'notebooks' || pane === 'notes' || pane === 'editor') showMobilePane(pane);
  });
});
editorActions.addEventListener('click', event => {
  if (event.target instanceof Element && event.target.closest('.action-menu-items button')) editorActions.open = false;
});
document.addEventListener('click', event => {
  if (event.target instanceof Node && !editorActions.contains(event.target)) editorActions.open = false;
});
editorActions.addEventListener('keydown', event => {
  if (event.key === 'Escape' && editorActions.open) {
    editorActions.open = false;
    editorActions.querySelector('summary')?.focus();
    event.preventDefault();
    event.stopPropagation();
  }
});

function showStatus(message: string, isError = false): void {
  window.clearTimeout(statusTimer);
  statusMessage.textContent = message;
  statusMessage.classList.toggle('is-error', isError);
  statusMessage.hidden = false;
  statusTimer = window.setTimeout(() => {
    statusMessage.hidden = true;
  }, 6500);
}

function applyTheme(): void {
  const dark = themePreference === 'dark' ||
    (themePreference === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

try {
  const storedTheme = localStorage.getItem(themeStorageKey);
  if (storedTheme !== null) {
    if (storedTheme !== 'auto' && storedTheme !== 'light' && storedTheme !== 'dark') {
      throw new Error('Invalid saved appearance.');
    }
    themePreference = storedTheme;
  }
} catch (error) {
  showStatus(`Could not load appearance setting: ${error instanceof Error ? error.message : String(error)}`, true);
}
applyTheme();
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

try {
  const storedWarning = localStorage.getItem(wysiwygWarningStorageKey);
  if (storedWarning !== null) {
    if (storedWarning !== 'true' && storedWarning !== 'false') throw new Error('Invalid saved warning setting.');
    showWysiwygWarning = storedWarning === 'true';
  }
} catch (error) {
  showStatus(`Could not load rich-text warning setting: ${error instanceof Error ? error.message : String(error)}`, true);
}

try {
  const storedReopen = localStorage.getItem(reopenPreferenceStorageKey);
  if (storedReopen !== null) {
    if (storedReopen !== 'none' && storedReopen !== 'notebook' && storedReopen !== 'note') {
      throw new Error('Invalid saved reopen setting.');
    }
    reopenPreference = storedReopen;
  }
} catch (error) {
  showStatus(`Could not load reopen setting: ${error instanceof Error ? error.message : String(error)}`, true);
}

try {
  const stored = localStorage.getItem(autosaveDelayStorageKey);
  if (stored !== null) {
    const delay = Number(stored);
    if (!stored.trim() || !validAutosaveDelay(delay)) throw new Error('Invalid saved autosave delay.');
    autosaveDelay = delay;
  }
} catch (error) {
  showStatus(`Could not load autosave settings: ${error instanceof Error ? error.message : String(error)}`, true);
}

try {
  const stored = localStorage.getItem(noteTimestampStorageKey);
  if (stored !== null && stored !== 'true' && stored !== 'false') throw new Error('Invalid saved timestamp preference.');
  showNoteTimestamp = stored !== 'false';
} catch (error) {
  showStatus(`Could not load the note timestamp setting: ${error instanceof Error ? error.message : String(error)}`, true);
}

function setBusy(value: boolean): void {
  busy = value;
  const readOnly = Boolean(!writesAllowed || noteUnavailable(selectedNote) || selectedNote?.deleted);
  const editorBusy = value && !autosaving;
  connectButton.disabled = value;
  newNoteButton.disabled = value || !writesAllowed;
  disconnectButton.disabled = value;
  settingsButton.disabled = value;
  encryptionButton.disabled = value;
  historyCleanup.disabled = value || !writesAllowed || historyRetentionDays === 0;
  attachmentsReview.disabled = value || !writesAllowed;
  noteTitle.disabled = editorBusy || readOnly;
  noteBody.disabled = editorBusy || readOnly;
  markdownModeButton.disabled = value || noteUnavailable(selectedNote);
  wysiwygModeButton.disabled = value || noteUnavailable(selectedNote);
  wysiwygHost.inert = editorBusy || readOnly;
  wysiwygToolbar.inert = editorBusy || readOnly;
  synchroniseButton.disabled = value;
  newNotebookButton.disabled = value || !writesAllowed;
  const notebook = notebooks.find(item => item.id === selectedNotebookId);
  editNotebookButton.disabled = value || !writesAllowed || !notebook || notebook.encrypted;
  deleteNotebookButton.disabled = editNotebookButton.disabled;
  moveNoteButton.disabled = value || !writesAllowed || !selectedNote || noteUnavailable(selectedNote) || selectedNote.deleted;
  deleteNoteButton.disabled = value || !writesAllowed || !selectedNote || noteUnavailable(selectedNote) || selectedNote.deleted;
  restoreNoteButton.disabled = value || !writesAllowed || !selectedNote || noteUnavailable(selectedNote);
  permanentDeleteNoteButton.disabled = restoreNoteButton.disabled;
  noteIsTodo.disabled = value || readOnly;
  noteTodoCompleted.disabled = value || readOnly || !noteIsTodo.checked;
  noteTodoDue.disabled = value || readOnly || !noteIsTodo.checked;
  tagsButton.disabled = value || !writesAllowed || !selectedNote || readOnly;
  attachButton.disabled = value || !writesAllowed || !selectedNote || readOnly;
  exportButton.disabled = value || noteUnavailable(selectedNote) || Boolean(noteForm.hidden);
  historyButton.disabled = value || !selectedNote || noteUnavailable(selectedNote);
  manageTagsButton.disabled = value || !writesAllowed;
  manageTagCreate.disabled = value || !writesAllowed;
  manageTagDelete.disabled = value || !writesAllowed || !manageTagSelect.value;
  manageTagRename.disabled = value || !writesAllowed || !manageTagSelect.value;
  selectNotesButton.disabled = value;
  byId<HTMLButtonElement>('clear-selection-button').disabled = value;
  for (const control of notesList.querySelectorAll<HTMLButtonElement | HTMLInputElement>('.note-row, .note-list-entry > input')) {
    control.disabled = value;
  }
  updateSelectionControls();
  updateNoteNavigation();
  connectButton.textContent = value ? 'Connecting…' : 'Connect';
}

function setConnected(value: boolean): void {
  connectPanel.hidden = value;
  workspace.hidden = !value;
  disconnectButton.hidden = !value;
  settingsButton.hidden = !value;
  updateEncryptionButton();
  connectionState.textContent = value ? 'Connected to Joplin Server' : 'Not connected';
  connectionState.classList.toggle('is-connected', value);
  updateReadOnlyWarning(value);
}

function updateEncryptionButton(): void {
  encryptionButton.hidden = !api?.config?.e2ee || workspace.hidden;
  encryptionButton.textContent = api?.keys?.unlocked ? 'Lock' : 'Unlock';
}

function readOnlyReason(): string {
  const config = api?.config;
  if (config?.e2ee && syncConfigSupportsWrites(config)) {
    if (!api?.keys?.unlocked) return 'Encrypted: unlock encryption to read and edit encrypted notes.';
    if (!activeMasterKey(config)) return 'Read-only: Joplin has no active encryption key.';
    return 'Read-only: the active encryption key is not unlocked. Lock and unlock with its password.';
  }
  return 'Read-only: this sync configuration requires an unsupported client version.';
}

function updateReadOnlyWarning(connected = !workspace.hidden): void {
  const warning = byId<HTMLElement>('read-only-warning');
  warning.hidden = !connected || writesAllowed;
  warning.textContent = readOnlyReason();
}

function updateWritesAllowed(config: SyncConfig): void {
  writesAllowed = Boolean(api && syncConfigSupportsWrites(config) && (!config.e2ee || api.canEncrypt(config)));
}
function visibleNotes(): ListedNote[] {
  const query = parseSearch(noteSearch.value);
  const included = new Set(selectedNotebookId ? [selectedNotebookId] : []);
  if (includeSubnotebooks.checked) {
    let size = -1;
    while (size !== included.size) {
      size = included.size;
      for (const notebook of notebooks) if (included.has(notebook.parent_id)) included.add(notebook.id);
    }
  }
  const tagNames = new Map(tags.filter(tag => !tag.encrypted).map(tag => [tag.id, tag.title]));
  const noteTagsById = new Map<string, string[]>();
  for (const link of noteTags) {
    const title = tagNames.get(link.tagId);
    if (link.encrypted || !title) continue;
    const names = noteTagsById.get(link.noteId) ?? [];
    names.push(title);
    noteTagsById.set(link.noteId, names);
  }
  const notebookNames = new Map(notebooks.map(notebook => [notebook.id, notebook.title]));
  return notes.filter(note =>
    note.deleted === showingTrash &&
    (showingTrash || !selectedNotebookId || included.has(note.parent_id)) &&
    matchesSearch(query, { ...note, notebook: notebookNames.get(note.parent_id), tags: noteTagsById.get(note.jop_id) }),
  ).filter(note =>
    (!tagFilter.value || noteTags.some(link => link.noteId === note.jop_id && link.tagId === tagFilter.value)) &&
    (!todoFilter.value || (todoFilter.value === 'notes' ? !note.todo
      : note.todo && (todoFilter.value === 'done' ? note.completed > 0 : note.completed === 0))),
  ).sort((a, b) => {
    if (noteSort.value === 'title') return a.title.localeCompare(b.title) || a.name.localeCompare(b.name);
    const difference = noteSort.value === 'created' ? b.created - a.created : b.updated - a.updated;
    return difference || a.title.localeCompare(b.title) || a.name.localeCompare(b.name);
  });
}

function writeLastLocation(preference: ReopenPreference): void {
  if (!api) throw new Error('Not connected to Joplin Server.');
  if (preference === 'none') {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(locationKeyPrefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } else {
    const stored = preference === 'notebook'
      ? { ...lastLocation, noteName: null, noteNotebookId: null }
      : lastLocation;
    localStorage.setItem(api.locationKey(), JSON.stringify(stored));
  }
}

function rememberNotebook(): void {
  lastLocation.notebookId = selectedNotebookId;
  lastLocation.notebookTrash = showingTrash;
  persistLastLocation();
}

function rememberNote(): void {
  lastLocation.noteName = selectedName;
  lastLocation.noteNotebookId = selectedNotebookId;
  persistLastLocation();
}

function persistLastLocation(): void {
  if (!api || reopenPreference === 'none') return;
  try {
    writeLastLocation(reopenPreference);
  } catch (error) {
    showStatus(`Could not remember the current location: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function renderNotebooks(): void {
  notebooksList.replaceChildren();
  allNotesButton.classList.toggle('is-active', selectedNotebookId === null && !showingTrash);
  allNotesButton.setAttribute('aria-pressed', String(selectedNotebookId === null && !showingTrash));

  const childrenByParent = new Map<string, Notebook[]>();
  const notebookIds = new Set(notebooks.map(notebook => notebook.id));
  for (const notebook of notebooks) {
    const siblings = childrenByParent.get(notebook.parent_id) ?? [];
    siblings.push(notebook);
    childrenByParent.set(notebook.parent_id, siblings);
  }

  const visited = new Set<string>();
  const addNotebook = (notebook: Notebook, depth: number): void => {
    if (visited.has(notebook.id)) return;
    visited.add(notebook.id);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = `notebook-row${notebook.id === selectedNotebookId ? ' is-active' : ''}`;
    button.setAttribute('role', 'treeitem');
    button.setAttribute('aria-level', String(depth + 1));
    button.setAttribute('aria-pressed', String(notebook.id === selectedNotebookId));
    button.style.paddingLeft = `${10 + depth * 14}px`;

    const icon = document.createElement('span');
    icon.className = 'notebook-icon';
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'notebook-title';
    title.textContent = notebook.title || notebook.name.replace(/\.md$/i, '');
    button.append(icon, title);
    button.addEventListener('click', () => {
      if (busy) return;
      showingTrash = false;
      selectedNotebookId = notebook.id;
      rememberNotebook();
      notesHeading.textContent = notebook.title || 'Notebook';
      renderNotebooks();
      renderNotes();
      showMobilePane('notes');
    });
    notebooksList.append(button);

    for (const child of childrenByParent.get(notebook.id) ?? []) {
      addNotebook(child, depth + 1);
    }
  };

  const roots = notebooks.filter(notebook =>
    !notebook.parent_id ||
    notebook.parent_id === rootNotebookId ||
    !notebookIds.has(notebook.parent_id),
  );
  for (const notebook of roots) addNotebook(notebook, 0);
  for (const notebook of notebooks) addNotebook(notebook, 0);

  if (selectedNotebookId && !notebookIds.has(selectedNotebookId)) selectedNotebookId = null;
  const selectedNotebook = notebooks.find(notebook => notebook.id === selectedNotebookId);
  notesHeading.textContent = showingTrash ? 'Trash' : selectedNotebook?.title || 'All notes';
  allNotesButton.classList.toggle('is-active', selectedNotebookId === null && !showingTrash);
  allNotesButton.setAttribute('aria-pressed', String(selectedNotebookId === null && !showingTrash));
  trashButton.classList.toggle('is-active', showingTrash);
  trashButton.setAttribute('aria-pressed', String(showingTrash));
  setBusy(busy);
}

function updateSelectionControls(): void {
  const selected = notes.filter(note => selectedNames.has(note.name));
  const selecting = selectionMode || selectedNames.size > 1;
  selectionToolbar.hidden = selected.length <= 1;
  selectionCount.textContent = `${selected.length} note${selected.length === 1 ? '' : 's'} selected`;
  selectNotesButton.setAttribute('aria-pressed', String(selecting));
  selectNotesButton.textContent = selecting ? 'Done' : 'Select';
  for (const container of [selectionToolbar, contextMenu]) {
    for (const button of container.querySelectorAll<HTMLButtonElement>('[data-note-action]')) {
      const action = button.dataset.noteAction;
      button.hidden = showingTrash ? action !== 'restore' : action === 'restore';
      button.disabled = busy || !writesAllowed || !selected.length || selected.some(note => Boolean(note.jop_encryption_applied));
    }
  }
}

function focusNoteSelection(name: string, checkbox = false): void {
  const entry = notesList.querySelector<HTMLElement>(`.note-row[data-name="${CSS.escape(name)}"]`)?.parentElement;
  entry?.querySelector<HTMLElement>(checkbox ? 'input' : 'button')?.focus();
}

function toggleNoteSelection(name: string, checkbox = false): void {
  if (busy) return;
  if (selectedNames.has(name)) selectedNames.delete(name);
  else selectedNames.add(name);
  selectionAnchor = name;
  renderNotes();
  focusNoteSelection(name, checkbox);
}

function selectNoteRange(name: string): void {
  const current = visibleNotes();
  const start = current.findIndex(note => note.name === selectionAnchor);
  const end = current.findIndex(note => note.name === name);
  if (end < 0) return;
  if (start < 0) {
    selectedNames.clear();
    selectedNames.add(name);
    selectionAnchor = name;
  } else {
    selectedNames.clear();
    for (const note of current.slice(Math.min(start, end), Math.max(start, end) + 1)) selectedNames.add(note.name);
  }
  renderNotes();
  focusNoteSelection(name);
}

function showNoteContextMenu(x: number, y: number): void {
  updateSelectionControls();
  contextMenu.hidden = false;
  contextMenu.style.left = '0px';
  contextMenu.style.top = '0px';
  const bounds = contextMenu.getBoundingClientRect();
  contextMenu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - bounds.width))}px`;
  contextMenu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - bounds.height))}px`;
  contextMenu.querySelector<HTMLButtonElement>('button:not([hidden]):not(:disabled)')?.focus();
}

selectNotesButton.addEventListener('click', () => {
  if (busy) return;
  if (selectionMode || selectedNames.size > 1) {
    selectionMode = false;
    selectedNames.clear();
    if (selectedName) selectedNames.add(selectedName);
    selectionAnchor = selectedName;
  } else {
    selectionMode = true;
  }
  renderNotes();
});
byId<HTMLButtonElement>('clear-selection-button').addEventListener('click', () => {
  if (busy) return;
  selectedNames.clear();
  selectionAnchor = null;
  contextMenu.hidden = true;
  renderNotes();
});
document.addEventListener('click', event => {
  if (!contextMenu.contains(event.target as Node)) contextMenu.hidden = true;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !contextMenu.hidden) {
    event.preventDefault();
    contextMenu.hidden = true;
    if (contextReturnName) focusNoteSelection(contextReturnName);
  }
});

function renderNotes(): void {
  const query = parseSearch(noteSearch.value);
  const error = query.error;
  searchError.textContent = error ?? '';
  searchError.hidden = !error;
  noteSearch.setAttribute('aria-invalid', String(Boolean(error)));
  const currentNotes = visibleNotes();
  const visibleNames = new Set(currentNotes.map(note => note.name));
  for (const name of selectedNames) if (!visibleNames.has(name)) selectedNames.delete(name);
  if (selectionAnchor && !visibleNames.has(selectionAnchor)) selectionAnchor = null;
  updateSelectionControls();
  const currentNotebooks = showingTrash ? deletedNotebooks.filter(notebook =>
    matchesSearch(query, { title: notebook.title, body: '' })) : [];
  updateNoteNavigation(currentNotes);
  notesCount.textContent = `${currentNotes.length + currentNotebooks.length}`;
  notesList.replaceChildren();

  for (const notebook of currentNotebooks) {
    const row = document.createElement('div');
    row.className = 'trashed-notebook';
    const title = document.createElement('strong');
    title.textContent = `Notebook: ${notebook.title || notebook.id}`;
    const actions = document.createElement('div');
    actions.className = 'panel-actions';
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = 'Restore';
    restore.disabled = busy || !writesAllowed || notebook.encrypted;
    restore.addEventListener('click', () => void changeTrashedNotebook(notebook, false));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete permanently';
    remove.disabled = restore.disabled;
    remove.addEventListener('click', () => void changeTrashedNotebook(notebook, true));
    actions.append(restore, remove);
    row.append(title, actions);
    notesList.append(row);
  }

  if (!currentNotes.length && !currentNotebooks.length) {
    const empty = document.createElement('p');
    empty.className = 'list-footnote';
    empty.textContent = error ? 'Check the search syntax.' : noteSearch.value ? 'No matching notes.' : showingTrash ? 'Trash is empty.' : 'No notes.';
    notesList.append(empty);
    return;
  }

  for (const note of currentNotes) {
    const entry = document.createElement('div');
    entry.className = 'note-list-entry';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `note-row${selectedNames.has(note.name) ? ' is-active' : ''}`;
    button.disabled = busy;
    button.dataset.name = note.name;
    button.setAttribute('aria-pressed', String(selectedNames.has(note.name)));

    const title = document.createElement('span');
    title.className = 'note-row-title';
    title.textContent = note.name === selectedName && selectedNote && !noteUnavailable(selectedNote)
      ? selectedNote.title || 'Untitled note'
      : note.title || note.name.replace(/\.md$/i, '');

    const meta = document.createElement('span');
    meta.className = 'note-row-meta';
    meta.textContent = note.jop_encryption_applied ? 'Encrypted or locked'
      : [note.todo ? note.completed ? 'Completed' : 'To-do' : '',
        note.due ? `Due ${new Date(note.due).toLocaleString()}` : '',
        showNoteTimestamp && note.updated ? new Date(note.updated).toLocaleString() : ''].filter(Boolean).join(' · ');
    button.append(title);
    if (meta.textContent) button.append(meta);
    if (selectionMode || selectedNames.size > 1) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selectedNames.has(note.name);
      checkbox.disabled = busy;
      checkbox.setAttribute('aria-label', `Select ${note.title || note.name}`);
      checkbox.addEventListener('change', () => toggleNoteSelection(note.name, true));
      entry.append(checkbox);
    }
    button.addEventListener('click', event => {
      if (busy) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey || selectionMode) {
        if (event.shiftKey) selectNoteRange(note.name);
        else toggleNoteSelection(note.name);
      } else {
        void selectNote(note.name);
      }
    });
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      if (busy) return;
      contextReturnName = note.name;
      if (!selectedNames.has(note.name)) {
        selectedNames.clear();
        selectedNames.add(note.name);
        selectionAnchor = note.name;
        renderNotes();
      }
      showNoteContextMenu(event.clientX, event.clientY);
    });
    button.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      if (busy) return;
      const bounds = button.getBoundingClientRect();
      contextReturnName = note.name;
      if (!selectedNames.has(note.name)) {
        selectedNames.clear();
        selectedNames.add(note.name);
        selectionAnchor = note.name;
        renderNotes();
      }
      showNoteContextMenu(bounds.left, bounds.bottom);
    });
    entry.append(button);
    notesList.append(entry);
  }
}

function updateNoteNavigation(currentNotes = visibleNotes()): void {
  const index = currentNotes.findIndex(note => note.name === selectedName);
  previousNoteButton.disabled = busy || index <= 0;
  nextNoteButton.disabled = busy || index < 0 || index >= currentNotes.length - 1;
}

function navigateNote(offset: number): void {
  if (busy) return;
  const next = adjacentNoteName(visibleNotes(), selectedName, offset);
  if (next) void selectNote(next);
}

function showEditor(): void {
  editorEmpty.hidden = true;
  noteForm.hidden = false;
  encryptionWarning.hidden = !noteUnavailable(selectedNote);
  restoreNoteButton.hidden = !selectedNote?.deleted;
  permanentDeleteNoteButton.hidden = !selectedNote?.deleted;
  deleteNoteButton.hidden = Boolean(selectedNote?.deleted) || creatingNote;
  moveNoteButton.hidden = Boolean(selectedNote?.deleted) || creatingNote;
  setBusy(busy);
}

async function showEmptyEditor(): Promise<void> {
  await switchEditorMode('markdown');
  editorEmpty.hidden = false;
  noteForm.hidden = true;
  selectedNote = null;
  selectedName = null;
  creatingNote = false;
}

function editorMarkdown(): string {
  if (editorMode === 'wysiwyg' && wysiwygEditor) {
    const markdown = wysiwygEditor.getMarkdown();
    return markdown === wysiwygInitialMarkdown ? wysiwygSourceMarkdown : markdown;
  }
  return noteBody.value;
}

function updateEditorStatus(): void {
  if (noteUnavailable(selectedNote)) return;
  if (creatingNote) {
    editorStatus.textContent = 'New note · not saved yet';
    scheduleAutosave();
    return;
  }

  const changed = hasUnsavedChanges();
  editorStatus.textContent = changed
    ? autosaveBlocked || autosaveSuppressed || !autosaveDelay ? 'Unsaved changes · use Synchronise to save' : 'Unsaved changes'
    : 'Saved on Joplin Server';
  scheduleAutosave();
}

function hasUnsavedChanges(): boolean {
  return creatingNote
    ? Boolean(noteTitle.value || editorMarkdown() || noteIsTodo.checked)
    : Boolean(selectedNote && !noteUnavailable(selectedNote) &&
      (noteTitle.value !== selectedNote.title || editorMarkdown() !== selectedNote.body ||
        JSON.stringify(currentTodo()) !== JSON.stringify(todoFields(selectedNote.metadata))));
}

function confirmDiscard(): boolean {
  return !hasUnsavedChanges() || window.confirm('Discard unsaved changes?');
}

function setEditorModeButtons(mode: 'markdown' | 'wysiwyg'): void {
  markdownModeButton.classList.toggle('is-active', mode === 'markdown');
  markdownModeButton.setAttribute('aria-pressed', String(mode === 'markdown'));
  wysiwygModeButton.classList.toggle('is-active', mode === 'wysiwyg');
  wysiwygModeButton.setAttribute('aria-pressed', String(mode === 'wysiwyg'));
}

function updateWysiwygToolbar(format: WysiwygFormat): void {
  wysiwygFormat = format;
  const activeFormats: Record<string, boolean> = {
    paragraph: format.block === 'paragraph',
    bold: format.strong,
    italic: format.emphasis,
    strikethrough: format.strikethrough,
    'inline-code': format.inlineCode,
    link: Boolean(format.link),
    'bullet-list': format.list === 'bullet',
    'ordered-list': format.list === 'ordered',
    'task-list': format.list === 'task',
    'heading-1': format.headingLevel === 1,
    'heading-2': format.headingLevel === 2,
    'heading-3': format.headingLevel === 3,
    blockquote: format.blockquote,
    'horizontal-rule': format.block === 'hr',
    table: format.inTable,
  };

  for (const [name, active] of Object.entries(activeFormats)) {
    const button = wysiwygToolbar.querySelector<HTMLButtonElement>(`[data-format="${name}"]`);
    if (!button) continue;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  deleteTableButton.hidden = !format.inTable;
  deleteDividerButton.hidden = format.block !== 'hr';
}

const wysiwygCommands: readonly string[] = [
  'paragraph',
  'bold',
  'italic',
  'strikethrough',
  'inline-code',
  'link',
  'bullet-list',
  'ordered-list',
  'task-list',
  'heading-1',
  'heading-2',
  'heading-3',
  'blockquote',
  'horizontal-rule',
  'table',
  'delete-table',
  'delete-divider',
];

function isWysiwygToolbarCommand(command: string | undefined): command is WysiwygToolbarCommand {
  return command !== undefined && wysiwygCommands.includes(command);
}

async function switchEditorMode(mode: 'markdown' | 'wysiwyg'): Promise<void> {
  if (mode === editorMode) return;
  if (noteUnavailable(selectedNote)) return;
  markdownModeButton.disabled = true;
  wysiwygModeButton.disabled = true;

  if (mode === 'wysiwyg') {
    wysiwygSourceMarkdown = noteBody.value;
    wysiwygHost.replaceChildren();
    let editor: WysiwygMarkdownEditor | null = null;
    editorMode = 'wysiwyg';
    noteBody.hidden = true;
    wysiwygToolbar.hidden = false;
    wysiwygHost.hidden = false;
    wysiwygHost.inert = true;
    wysiwygToolbar.inert = true;
    editorModeWarning.hidden = false;
    wysiwygReady = false;

    try {
      const { WysiwygMarkdownEditor: MilkdownEditor } = await import('./wysiwyg-editor');
      editor = new MilkdownEditor();
      wysiwygEditor = editor;
      await editor.mount(wysiwygHost, wysiwygSourceMarkdown, () => {
        if (wysiwygEditor === editor && wysiwygReady) {
          updateEditorStatus();
          renderAttachments();
        }
      }, updateWysiwygToolbar, {
        resolveImage: async src => {
          const id = resourceId(src);
          if (!id) return src;
          const resource = resources.find(item => item.id === id);
          if (!resource || !supportedImageTypes.has(resource.mime)) throw new Error('This image attachment is missing or uses an unsupported format.');
          return getResourceUrl(id);
        },
        openLink: openInternalLink,
        onError: error => showStatus(error.message, true),
      });
      wysiwygInitialMarkdown = editor.getMarkdown();
      if (showWysiwygWarning && richTextMayChangeMarkdown(wysiwygSourceMarkdown, wysiwygInitialMarkdown) &&
          !window.confirm('WYSIWYG may change Markdown formatting or unsupported content when edited or saved. Continue? Cancel keeps the original Markdown.')) {
        await switchEditorMode('markdown');
        setBusy(busy);
        return;
      }
      wysiwygReady = true;
      setBusy(busy);
      setEditorModeButtons('wysiwyg');
      updateEditorStatus();
    } catch (error) {
      await editor?.destroy();
      wysiwygEditor = null;
      wysiwygReady = false;
      editorMode = 'markdown';
      noteBody.hidden = false;
      wysiwygToolbar.hidden = true;
      wysiwygHost.hidden = true;
      wysiwygFormat = null;
      editorModeWarning.hidden = true;
      setEditorModeButtons('markdown');
      setBusy(busy);
      throw error;
    }
    return;
  }

  noteBody.value = editorMarkdown();
  wysiwygReady = false;
  wysiwygHost.inert = true;
  wysiwygToolbar.inert = true;
  await wysiwygEditor?.destroy();
  wysiwygEditor = null;
  wysiwygHost.replaceChildren();
  wysiwygInitialMarkdown = '';
  wysiwygReady = false;
  editorMode = 'markdown';
  noteBody.hidden = false;
  wysiwygToolbar.hidden = true;
  wysiwygHost.hidden = true;
  wysiwygFormat = null;
  editorModeWarning.hidden = true;
  setEditorModeButtons('markdown');
  setBusy(busy);
  updateEditorStatus();
}

async function useWysiwygByDefault(): Promise<void> {
  try {
    await switchEditorMode('wysiwyg');
  } catch (error) {
    showStatus(error instanceof Error ? error.message : 'Could not open the WYSIWYG editor.', true);
  }
}

async function selectNote(name: string, restoring = false): Promise<void> {
  if (!api || (busy && !restoring)) return;
  if (!confirmDiscard()) return;
  const wasBusy = busy;
  if (!wasBusy) setBusy(true);
  editorStatus.textContent = 'Loading note…';

  try {
    const note = parseNote(await api.getNote(name));
    selectedName = name;
    rememberNote();
    selectedNames.clear();
    selectedNames.add(name);
    selectionAnchor = name;
    await loadNoteInEditor(note);
    renderNotes();
    showMobilePane('editor');
  } catch (error) {
    editorStatus.textContent = 'Could not load note';
    showStatus(error instanceof Error ? error.message : 'Could not load note.', true);
  } finally {
    if (!wasBusy) setBusy(false);
  }
}

async function loadNoteInEditor(note: ParsedNote, useRichText = true): Promise<void> {
  await switchEditorMode('markdown');
  selectedNote = note;
  creatingNote = false;
  autosaveBlocked = false;
  autosaveSuppressed = false;
  noteTitle.value = noteUnavailable(note) ? 'Encrypted or locked note' : note.title;
  noteBody.value = noteUnavailable(note) ? '' : note.body;
  loadNoteProperties();
  editorStatus.textContent = noteUnavailable(note) ? 'Encrypted or locked on Joplin Server' : 'Saved on Joplin Server';
  showEditor();
  if (useRichText && !noteUnavailable(note)) await useWysiwygByDefault();
  renderAttachments();
}

async function startNewNote(): Promise<void> {
  if (busy || !writesAllowed || !confirmDiscard()) return;
  setBusy(true);
  try {
    await switchEditorMode('markdown');
    selectedName = null;
    selectedNames.clear();
    selectionAnchor = null;
    selectedNote = null;
    creatingNote = true;
    autosaveBlocked = false;
    autosaveSuppressed = false;
    newNoteParentId = selectedNotebookId ?? rootNotebookId;
    showingTrash = false;
    rememberNotebook();
    noteTitle.value = '';
    noteBody.value = '';
    loadNoteProperties();
    noteAttachments.replaceChildren();
    noteAttachments.hidden = true;
    editorStatus.textContent = 'New note · not saved yet';
    showEditor();
    renderNotes();
    renderNotebooks();
    await useWysiwygByDefault();
    showMobilePane('editor');
  } finally {
    setBusy(false);
    noteTitle.focus();
  }
}

async function refreshItems(): Promise<Map<string, string>> {
  if (!api) throw new Error('Not connected to Joplin Server.');
  const items = await api.listItems();
  noteSnapshots = new Map(items.rawItems.map(item => [item.name, item.serialized]));
  notes = items.notes;
  notebooks = items.notebooks;
  deletedNotebooks = items.deletedNotebooks;
  tags = items.tags;
  noteTags = items.noteTags;
  for (const [id, entry] of resourceUrls) {
    const resource = items.resources.find(item => item.id === id);
    if (!resource || resourceSignature(resource) !== entry.signature) resourceUrls.delete(id);
  }
  resources = items.resources;
  renderTags();
  renderNotebooks();
  renderNotes();
  if (!creatingNote && (!selectedName || !notes.some(note => note.name === selectedName))) {
    if (hasUnsavedChanges()) throw new Error('The selected note is no longer on the server. Copy your unsaved edits before closing it.');
    await showEmptyEditor();
    renderNotes();
  }
  return items.wireItems;
}

function parseServerUrl(rawUrl: string): URL {
  const parsedUrl = new URL(rawUrl);
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopback)) {
    throw new Error('Use HTTPS for remote servers. Plain HTTP is allowed only for localhost.');
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error('Enter only the server base URL, without credentials, query parameters, or a fragment.');
  }
  return parsedUrl;
}

async function finishConnection(): Promise<void> {
  if (!api) throw new Error('Not connected to Joplin Server.');
  const sync = await api.getSyncConfig();
  api.config = sync;
  if (sync.e2ee && api.keys) {
    try {
      await api.keys.restore(sync);
    } catch {
      api.keys.clear();
    }
  }
  updateWritesAllowed(sync);
  revisionServiceEnabled = sync.revisionServiceEnabled;
  api.finishSync(await refreshItems(), true);
}

function showConnected(): void {
  setConnected(true);
  showStatus(writesAllowed
    ? `Connected. Found ${notes.length} note${notes.length === 1 ? '' : 's'}.`
    : readOnlyReason(), !writesAllowed);
  loadHistoryRetention();
  scheduleHistoryCleanup(30000);
  if (api?.config?.e2ee && !api.keys?.unlocked) openUnlockDialog();
}

function openUnlockDialog(): void {
  unlockPassword.value = '';
  unlockPersist.checked = false;
  unlockError.hidden = true;
  if (!unlockDialog.open) unlockDialog.showModal();
  unlockPassword.focus();
}

async function reloadAfterEncryptionChange(): Promise<void> {
  const name = selectedName;
  resourceUrls.clear();
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
  // The user already confirmed discarding any draft.
  await showEmptyEditor();
  await refreshItems();
  if (name && notes.some(note => note.name === name)) await selectNote(name, true);
  updateEncryptionButton();
  updateReadOnlyWarning();
}

encryptionButton.addEventListener('click', () => {
  if (!api || busy) return;
  if (!api.keys?.unlocked) {
    openUnlockDialog();
    return;
  }
  if (!confirmDiscard()) return;
  void runOperation(async () => {
    if (!api?.config) throw new Error('Not connected.');
    window.clearTimeout(autosaveTimer);
    await api.keys?.lock();
    updateWritesAllowed(api.config);
    await reloadAfterEncryptionChange();
    showStatus('Encryption locked.');
  });
});

byId<HTMLButtonElement>('unlock-cancel').addEventListener('click', () => unlockDialog.close());
unlockForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!api || busy) return;
  const password = unlockPassword.value;
  const persist = unlockPersist.checked;
  if (!confirmDiscard()) return;
  unlockError.hidden = true;
  void runOperation(async () => {
    if (!api?.keys) throw new Error('Not connected.');
    unlockForm.inert = true;
    try {
      const config = await api.getSyncConfig();
      api.config = config;
      revisionServiceEnabled = config.revisionServiceEnabled;
      await api.keys.unlock(config, password, persist);
    } catch (error) {
      unlockError.textContent = error instanceof Error ? error.message : 'Could not unlock encryption.';
      unlockError.hidden = false;
      return;
    } finally {
      unlockForm.inert = false;
    }
    unlockPassword.value = '';
    unlockDialog.close();
    updateWritesAllowed(api.config);
    await reloadAfterEncryptionChange();
    showStatus(writesAllowed ? 'Encryption unlocked.' : readOnlyReason(), !writesAllowed);
  });
});

async function restoreLastLocation(): Promise<void> {
  lastLocation = emptyLastLocation();
  if (!api || reopenPreference === 'none') return;
  try {
    const stored = localStorage.getItem(api.locationKey());
    if (!stored) return;
    const value: unknown = JSON.parse(stored);
    if (!value || typeof value !== 'object' ||
        !('notebookId' in value) || (value.notebookId !== null && typeof value.notebookId !== 'string') ||
        !('notebookTrash' in value) || typeof value.notebookTrash !== 'boolean' ||
        !('noteName' in value) || (value.noteName !== null && typeof value.noteName !== 'string') ||
        !('noteNotebookId' in value) || (value.noteNotebookId !== null && typeof value.noteNotebookId !== 'string')) {
      throw new Error('Invalid saved location.');
    }
    lastLocation = {
      notebookId: value.notebookId, notebookTrash: value.notebookTrash,
      noteName: value.noteName, noteNotebookId: value.noteNotebookId,
    };
    const note = reopenPreference === 'note' && lastLocation.noteName
      ? notes.find(item => item.name === lastLocation.noteName) : undefined;
    const notebookId = note ? lastLocation.noteNotebookId : lastLocation.notebookId;
    showingTrash = note ? note.deleted : lastLocation.notebookTrash;
    selectedNotebookId = showingTrash ? null : notebookId;
    if (selectedNotebookId && !notebooks.some(notebook => notebook.id === selectedNotebookId)) {
      selectedNotebookId = null;
    }
    if (note && !showingTrash && selectedNotebookId && note.parent_id !== selectedNotebookId) {
      selectedNotebookId = notebooks.some(notebook => notebook.id === note.parent_id) ? note.parent_id : null;
    }
    renderNotebooks();
    renderNotes();
    if (note) await selectNote(note.name, true);
    else if (reopenPreference === 'note' && lastLocation.noteName) {
      showStatus('The previously selected note is no longer available.', true);
    } else if (notebookId && !selectedNotebookId && !showingTrash) {
      showStatus('The previously selected notebook is no longer available.', true);
    }
  } catch (error) {
    showStatus(`Could not restore the last location: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

async function restoreSession(): Promise<void> {
  try {
    const stored = localStorage.getItem(sessionStorageKey);
    if (!stored) return;
    const saved: unknown = JSON.parse(stored);
    if (!saved || typeof saved !== 'object' || !('url' in saved) || typeof saved.url !== 'string' ||
        !('session' in saved) || !saved.session || typeof saved.session !== 'object' ||
        !('id' in saved.session) || typeof saved.session.id !== 'string' || !saved.session.id ||
        !('user_id' in saved.session) || typeof saved.session.user_id !== 'string' || !saved.session.user_id) {
      throw new Error('Invalid saved session.');
    }
    const url = parseServerUrl(saved.url).toString().replace(/\/+$/, '');
    if (lockedServerUrl && url !== parseServerUrl(lockedServerUrl).toString().replace(/\/+$/, '')) {
      throw new Error('The saved session belongs to a different server than the configured locked URL.');
    }
    if (!lockedServerUrl) serverUrlInput.value = url;
    setBusy(true);
    api = new JoplinApi(url, { id: saved.session.id, user_id: saved.session.user_id });
    await finishConnection();
    showConnected();
    await restoreLastLocation();
  } catch (error) {
    api?.clearSession();
    api = null;
    writesAllowed = false;
    showStatus(`Could not restore the saved session. Sign in again or reload to retry. ${error instanceof Error ? error.message : String(error)}`, true);
    window.clearTimeout(statusTimer);
  } finally {
    setBusy(false);
  }
}

async function loadServerConfiguration(): Promise<void> {
  try {
    const response = await fetch('/sloplin-config.txt', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const lines = (await response.text()).split('\n');
    if (lines.length !== 2 || !['true', 'false'].includes(lines[0]) || lines[1].includes('\r')) {
      throw new Error('Invalid server configuration.');
    }
    const serverUrl = lines[1].trim();
    const locked = lines[0] === 'true';
    if (locked && !serverUrl) throw new Error('LOCK_SERVER_URL requires JOPLIN_SERVER_URL.');
    if (serverUrl) parseServerUrl(serverUrl);
    serverUrlInput.value = serverUrl;
    serverUrlInput.readOnly = locked;
    serverUrlLabel.hidden = locked;
    lockedServerUrl = locked ? serverUrl : null;
    serverUrlInput.disabled = false;
    connectButton.disabled = false;
    await restoreSession();
  } catch (error) {
    showStatus(`Could not load Sloplin configuration: ${error instanceof Error ? error.message : String(error)}`, true);
    window.clearTimeout(statusTimer);
  } finally {
    connectionLoading.hidden = true;
    if (workspace.hidden) setConnected(false);
  }
}

void loadServerConfiguration();

connectForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;

  const emailInput = byId<HTMLInputElement>('email');
  const passwordInput = byId<HTMLInputElement>('password');
  const rawUrl = lockedServerUrl ?? serverUrlInput.value.trim();

  try {
    const parsedUrl = parseServerUrl(rawUrl);

    setBusy(true);
    const url = parsedUrl.toString().replace(/\/+$/, '');
    api = new JoplinApi(url);
    const session = await api.login(emailInput.value.trim(), passwordInput.value);
    passwordInput.value = '';
    await finishConnection();
    try {
      localStorage.setItem(sessionStorageKey, JSON.stringify({ url, session }));
    } catch (error) {
      throw new Error(`Could not save the session in this browser: ${error instanceof Error ? error.message : String(error)}`);
    }
    showConnected();
    await restoreLastLocation();
  } catch (error) {
    api?.clearSession();
    api = null;
    writesAllowed = false;
    passwordInput.value = '';
    showStatus(error instanceof Error ? error.message : 'Could not connect to Joplin Server.', true);
  } finally {
    setBusy(false);
  }
});

async function saveCurrentNote(automatic: boolean): Promise<void> {
  if (!api || busy || !writesAllowed || noteUnavailable(selectedNote) || selectedNote?.deleted) return;
  if (editorMode === 'wysiwyg' && !wysiwygReady) return;
  if (automatic && (autosaveBlocked || autosaveSuppressed || !hasUnsavedChanges())) return;
  window.clearTimeout(autosaveTimer);

  const titleInput = noteTitle.value;
  const title = titleInput.trim();
  if (!title) {
    if (!automatic) {
      showStatus('A note title is required.', true);
      noteTitle.focus();
    }
    return;
  }

  const richTextSnapshot = editorMode === 'wysiwyg' && wysiwygEditor ? wysiwygEditor.getMarkdown() : '';
  const body = !automatic && editorMode === 'wysiwyg' &&
    richTextMayChangeMarkdown(wysiwygSourceMarkdown, wysiwygInitialMarkdown)
    ? richTextSnapshot : editorMarkdown();
  const changed = hasUnsavedChanges() || Boolean(selectedNote && body !== selectedNote.body);
  const pendingTodo = currentTodo();
  if (!Number.isFinite(pendingTodo.due)) {
    showStatus('Enter a valid due date.', true);
    noteTodoDue.focus();
    return;
  }

  try {
    autosaving = automatic;
    setBusy(true);
    await assertWritable();
    if (selectedNote && selectedName) await checkCurrentNote();
    const id = selectedNote?.id ?? newId();
    const name = selectedName ?? `${id}.md`;
    const original = selectedNote ?? parseNote(createSerializedNote(title, body, id, newNoteParentId));
    const todo = pendingTodo;
    let metadata = setMetadata(original.metadata, 'is_todo', todo.todo ? '1' : '0');
    metadata = setMetadata(metadata, 'todo_completed', String(todo.completed));
    metadata = setMetadata(metadata, 'todo_due', String(todo.due));
    const serialized = serializeEditedNote({ ...original, metadata }, title, body);

    if (revisionServiceEnabled && selectedNote && selectedName && changed &&
        Date.now() - (lastSnapshotAt.get(selectedNote.id) ?? 0) >= 10 * 60 * 1000) {
      const revisionId = newId();
      await api.saveNote(`${revisionId}.md`, createRevision(original, revisionId));
      await checkCurrentNote();
      lastSnapshotAt.set(selectedNote.id, Date.now());
    }
    await api.saveNote(name, serialized);
    const wasNew = !selectedName;
    if (wasNew) {
      selectedNames.clear();
      selectedNames.add(name);
      selectionAnchor = name;
    }
    selectedName = name;
    creatingNote = false;
    selectedNote = parseNote(serialized);
    if (wasNew) rememberNote();
    noteSnapshots.set(name, serialized);
    if (noteTitle.value === titleInput) noteTitle.value = title;
    autosaveBlocked = false;
    autosaveSuppressed = false;
    loadNoteProperties();
    if (editorMode === 'wysiwyg' && wysiwygEditor) {
      wysiwygSourceMarkdown = body;
      wysiwygInitialMarkdown = richTextSnapshot;
    }
    showEditor();
    const listed = listedNote(name, selectedNote);
    notes = [...notes.filter(note => note.name !== name), listed];
    renderNotes();
    renderAttachments();
    updateEditorStatus();
    if (!automatic) showStatus('Note saved directly to Joplin Server.');
  } catch (error) {
    autosaveBlocked = true;
    updateEditorStatus();
    if (error instanceof NoteConflictError) showConflict(error.current);
    else showStatus(error instanceof Error ? error.message : 'Could not save note.', true);
  } finally {
    autosaving = false;
    setBusy(false);
  }
}

noteForm.addEventListener('submit', event => {
  event.preventDefault();
  void saveCurrentNote(false);
});

newNoteButton.addEventListener('click', () => void startNewNote());
allNotesButton.addEventListener('click', () => {
  if (busy) return;
  showingTrash = false;
  selectedNotebookId = null;
  rememberNotebook();
  renderNotebooks();
  renderNotes();
  showMobilePane('notes');
});
markdownModeButton.addEventListener('click', () => {
  void switchEditorMode('markdown').catch(error => {
    showStatus(error instanceof Error ? error.message : 'Could not switch editor mode.', true);
  });
});
wysiwygModeButton.addEventListener('click', () => {
  void switchEditorMode('wysiwyg').catch(error => {
    showStatus(error instanceof Error ? error.message : 'Could not switch editor mode.', true);
  });
});
wysiwygToolbar.addEventListener('mousedown', event => {
  if (event.target instanceof Element && event.target.closest('[data-editor-command]')) {
    event.preventDefault();
  }
});
wysiwygToolbar.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('[data-editor-command]');
  const command = button?.dataset.editorCommand;
  if (!button || !wysiwygEditor || !isWysiwygToolbarCommand(command)) return;

  try {
    if (command === 'link') {
      const href = window.prompt('Enter a link URL', wysiwygFormat?.link?.href ?? 'https://');
      if (href === null) return;
      if (!href.trim()) {
        showStatus('Enter a link URL.', true);
        return;
      }
      if (!wysiwygEditor.setLink(href.trim())) {
        showStatus('Could not apply a link at the current selection.', true);
      }
      return;
    }

    if (command === 'delete-table') {
      if (!wysiwygEditor.deleteCurrentTable()) showStatus('Select a table cell to delete its table.', true);
      return;
    }

    if (command === 'delete-divider') {
      if (!wysiwygEditor.deleteCurrentDivider()) showStatus('Select a divider line to remove it.', true);
      return;
    }

    wysiwygEditor.runCommand(command);
  } catch (error) {
    showStatus(error instanceof Error ? error.message : 'Could not apply formatting.', true);
  }
});
noteTitle.addEventListener('input', updateEditorStatus);
noteBody.addEventListener('input', () => { updateEditorStatus(); renderAttachments(); });

disconnectButton.addEventListener('click', async () => {
  if (busy || !confirmDiscard()) return;
  try {
    localStorage.removeItem(sessionStorageKey);
  } catch (error) {
    showStatus(`Could not remove the saved session: ${error instanceof Error ? error.message : String(error)}`, true);
    return;
  }
  await switchEditorMode('markdown');
  try {
    await api?.keys?.lock();
  } catch (error) {
    showStatus(`Could not remove saved encryption keys: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  api?.clearSession();
  api = null;
  writesAllowed = false;
  unlockDialog.close();
  syncDetails.hidden = true;
  syncDetails.open = true;
  syncReport.replaceChildren();
  notes = [];
  noteSnapshots.clear();
  selectedNames.clear();
  selectionAnchor = null;
  selectionMode = false;
  contextMenu.hidden = true;
  notebooks = [];
  deletedNotebooks = [];
  tags = [];
  noteTags = [];
  resources = [];
  window.clearTimeout(autosaveTimer);
  autosaveBlocked = false;
  autosaveSuppressed = false;
  lastSnapshotAt.clear();
  window.clearTimeout(historyCleanupTimer);
  historyRetentionDays = 0;
  resourceUrls.clear();
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
  tagFilter.value = '';
  todoFilter.value = '';
  renderTags();
  selectedNotebookId = null;
  selectedName = null;
  selectedNote = null;
  creatingNote = false;
  showingTrash = false;
  lastLocation = emptyLastLocation();
  noteTitle.value = '';
  noteBody.value = '';
  byId<HTMLInputElement>('password').value = '';
  setConnected(false);
  renderNotebooks();
  renderNotes();
  await showEmptyEditor();
});

class NoteConflictError extends Error {
  constructor(public readonly current: ParsedNote) {
    super('This note changed on the server. Your draft has not been saved.');
  }
}

async function checkCurrentNote(): Promise<ParsedNote> {
  if (!api || !selectedName || !selectedNote) throw new Error('Select a saved note first.');
  const current = parseNote(await api.getNote(selectedName));
  if (current.title !== selectedNote.title || current.body !== selectedNote.body || current.metadata !== selectedNote.metadata) {
    throw new NoteConflictError(current);
  }
  return current;
}

let conflictingNote: ParsedNote | null = null;
function showConflict(current: ParsedNote): void {
  conflictingNote = current;
  conflictDraft.value = `${noteTitle.value}\n\n${editorMarkdown()}`;
  const unavailable = noteUnavailable(current);
  conflictServer.value = unavailable ? 'The server version is encrypted or locked.' : `${current.title}\n\n${current.body}`;
  conflictRebase.disabled = unavailable || current.deleted;
  if (!conflictDialog.open) conflictDialog.showModal();
}

byId<HTMLButtonElement>('conflict-close').addEventListener('click', () => conflictDialog.close());
conflictRebase.addEventListener('click', () => {
  if (!api || !selectedName || !conflictingNote || busy) return;
  void runOperation(async () => {
    if (!api || !selectedName || !conflictingNote) throw new Error('Select a saved note.');
    const current = parseNote(await api.getNote(selectedName));
    if (current.title !== conflictingNote.title || current.body !== conflictingNote.body ||
        current.metadata !== conflictingNote.metadata) {
      showConflict(current);
      throw new Error('The server version changed again. Review the updated version before continuing.');
    }
    selectedNote = current;
    lastSnapshotAt.delete(current.id);
    autosaveBlocked = true;
    updateEditorStatus();
    conflictDialog.close();
    showStatus('Draft preserved. Use Synchronise to replace the server version.');
  });
});

async function runOperation(action: () => Promise<void>): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    await action();
  } catch (error) {
    showStatus(error instanceof Error ? error.message : 'The operation failed.', true);
  } finally {
    setBusy(false);
  }
}

async function assertWritable(): Promise<void> {
  if (!api || !writesAllowed) throw new Error('Changes are disabled for this server.');
  const config = await api.getSyncConfig();
  revisionServiceEnabled = config.revisionServiceEnabled;
  if (!syncConfigSupportsWrites(config) || !api.config ||
      encryptionFingerprint(config) !== encryptionFingerprint(api.config)) {
    writesAllowed = false;
    updateReadOnlyWarning();
    byId<HTMLElement>('read-only-warning').textContent =
      'Read-only: the sync configuration or encryption settings changed. Reconnect, or lock and unlock again.';
    throw new Error('Sync configuration changed. Changes are disabled to protect your data.');
  }
}

function loadHistoryRetention(): void {
  historyRetentionDays = 0;
  if (!api) return;
  try {
    const stored = localStorage.getItem(api.settingsKey());
    if (stored === null) return;
    const days = Number(stored);
    if (!Number.isInteger(days) || days < 0 || days > 36500) throw new Error('Invalid stored retention period.');
    historyRetentionDays = days;
  } catch (error) {
    showStatus(`History cleanup is disabled: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function scheduleHistoryCleanup(delay: number): void {
  window.clearTimeout(historyCleanupTimer);
  if (!api || !writesAllowed || !historyRetentionDays) return;
  historyCleanupTimer = window.setTimeout(() => {
    if (busy || document.querySelector('dialog[open]')) {
      scheduleHistoryCleanup(30000);
      return;
    }
    void runOperation(() => cleanHistory(false)).finally(() => scheduleHistoryCleanup(24 * 60 * 60 * 1000));
  }, delay);
}

async function cleanHistory(manual: boolean): Promise<void> {
  if (!api || !historyRetentionDays) throw new Error('Enable history retention in Settings first.');
  await assertWritable();
  const items = await api.listItems();
  const records = items.revisions.map(serialized => ({ serialized, revision: parseRevision(serialized) }));
  const revisions = records.map(record => record.revision);
  const plan = planHistoryCleanup(revisions, Date.now() - historyRetentionDays * 86400000);
  const expected = new Map(records.map(record => [record.revision.id, record.serialized]));
  for (const revision of plan.rebase) {
    const original = expected.get(revision.id);
    if (!original || await api.getNote(`${revision.id}.md`) !== original) {
      throw new Error('History changed during cleanup. No old revisions were deleted; retry after syncing other clients.');
    }
    const rebased = rebaseRevision(original, revision, revisions);
    await assertWritable();
    await api.saveNote(`${revision.id}.md`, rebased);
    expected.set(revision.id, rebased);
  }
  const latest = await api.listItems();
  const actual = new Map(latest.revisions.map(serialized => [parseNote(serialized).id, serialized]));
  if (actual.size !== expected.size || [...expected].some(([id, serialized]) => actual.get(id) !== serialized)) {
    throw new Error('History changed during cleanup. No old revisions were deleted; retry after syncing other clients.');
  }
  let removed = 0;
  try {
    for (const revision of plan.remove) {
      const name = `${revision.id}.md`;
      if (await api.getNote(name) !== expected.get(revision.id)) throw new Error('A revision changed during cleanup.');
      await assertWritable();
      await api.deleteItem(name);
      removed++;
    }
  } catch (error) {
    throw new Error(`History cleanup stopped after deleting ${removed} revision(s). ${String(error)}`);
  }
  if (manual || removed || plan.skipped) {
    showStatus(`History cleanup removed ${removed} revision(s).${plan.skipped ? ` Skipped ${plan.skipped} encrypted or locked revision(s).` : ''}`);
  }
}

settingsButton.addEventListener('click', () => {
  if (busy) return;
  historyRetention.value = String(historyRetentionDays);
  autosaveDelayInput.value = String(autosaveDelay);
  noteTimestampSetting.checked = showNoteTimestamp;
  themePreferenceInput.value = themePreference;
  reopenPreferenceInput.value = reopenPreference;
  wysiwygWarningSetting.checked = showWysiwygWarning;
  settingsDialog.showModal();
});
byId<HTMLButtonElement>('settings-close').addEventListener('click', () => settingsDialog.close());
settingsForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!api || busy) return;
  const days = Number(historyRetention.value);
  const delay = autosaveDelayInput.valueAsNumber;
  const theme = themePreferenceInput.value;
  const reopen = reopenPreferenceInput.value;
  if (theme !== 'auto' && theme !== 'light' && theme !== 'dark') {
    showStatus('Select a valid appearance.', true);
    return;
  }
  if (reopen !== 'none' && reopen !== 'notebook' && reopen !== 'note') {
    showStatus('Select a valid reopen option.', true);
    return;
  }
  if (!Number.isInteger(days) || days < 0 || days > 36500) {
    showStatus('Enter a whole number between 0 and 36500 days.', true);
    return;
  }
  if (!validAutosaveDelay(delay)) {
    showStatus(`Enter a whole number between 0 and ${maxAutosaveDelay} seconds for autosave.`, true);
    return;
  }
  if (days > 0 && days !== historyRetentionDays &&
      !window.confirm('History older than this period will be permanently deleted while the app is open. Close other Joplin clients during cleanup. Enable this setting?')) return;
  try {
    localStorage.setItem(api.settingsKey(), String(days));
    localStorage.setItem(themeStorageKey, theme);
    localStorage.setItem(wysiwygWarningStorageKey, String(wysiwygWarningSetting.checked));
    writeLastLocation(reopen);
    localStorage.setItem(reopenPreferenceStorageKey, reopen);
    localStorage.setItem(autosaveDelayStorageKey, String(delay));
    localStorage.setItem(noteTimestampStorageKey, String(noteTimestampSetting.checked));
    historyRetentionDays = days;
    autosaveDelay = delay;
    showNoteTimestamp = noteTimestampSetting.checked;
    themePreference = theme;
    reopenPreference = reopen;
    showWysiwygWarning = wysiwygWarningSetting.checked;
    applyTheme();
    settingsDialog.close();
    renderNotes();
    if (!noteForm.hidden) updateEditorStatus();
    scheduleHistoryCleanup(30000);
    setBusy(false);
    showStatus('Settings saved in this browser.');
  } catch (error) {
    showStatus(`Could not save settings: ${error instanceof Error ? error.message : String(error)}`, true);
  }
});
historyCleanup.addEventListener('click', () => {
  if (busy || !historyRetentionDays) return;
  if (!window.confirm(`Permanently clean history older than ${historyRetentionDays} days? Close other Joplin clients first.`)) return;
  settingsDialog.close();
  void runOperation(() => cleanHistory(true)).finally(() => scheduleHistoryCleanup(24 * 60 * 60 * 1000));
});

attachmentsReview.addEventListener('click', () => {
  if (busy || !api || !writesAllowed) return;
  settingsDialog.close();
  void runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    const items = await api.listItems();
    const candidates = findUnusedAttachments(items.resources, items.rawItems, items.revisions, hasUnsavedChanges(), Date.now());
    unusedAttachments.replaceChildren();
    for (const resource of candidates) {
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = resource.id;
      label.append(checkbox, document.createTextNode(`${resource.title || resource.id} (${resource.size} bytes)`));
      unusedAttachments.append(label);
    }
    if (!candidates.length) unusedAttachments.textContent = 'No unused attachments found.';
    attachmentsDelete.disabled = candidates.length === 0;
    attachmentsDialog.showModal();
  });
});
byId<HTMLButtonElement>('attachments-close').addEventListener('click', () => attachmentsDialog.close());
attachmentsDelete.addEventListener('click', () => {
  if (!api || busy || !writesAllowed) return;
  const ids = Array.from(unusedAttachments.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
  if (!ids.length) { showStatus('Select attachments to delete.', true); return; }
  if (!window.confirm(`Permanently delete ${ids.length} selected attachment(s)? Close other Joplin clients first.`)) return;
  void runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    await assertWritable();
    const latest = await api.listItems();
    const candidates = findUnusedAttachments(latest.resources, latest.rawItems, latest.revisions, hasUnsavedChanges(), Date.now());
    if (ids.some(id => !candidates.some(resource => resource.id === id))) {
      throw new Error('An attachment is no longer eligible for deletion. Review the list again.');
    }
    let removed = 0;
    try {
      for (const id of ids) {
        const resource = candidates.find(item => item.id === id);
        const original = latest.rawItems.find(item => item.name === resource?.name);
        if (!resource || !original || await api.getNote(resource.name) !== original.serialized) {
          throw new Error('An attachment changed during cleanup.');
        }
        await assertWritable();
        await api.deleteItem(resource.name);
        await api.deleteItem(`.resource/${id}`);
        removed++;
      }
    } catch (error) {
      throw new Error(`Attachment cleanup stopped after deleting ${removed} complete attachment(s); metadata or files may remain. ${String(error)}`);
    } finally {
      attachmentsDialog.close();
      await refreshItems();
    }
    showStatus(`Deleted ${removed} attachment(s).`);
  });
});

function openItemDialog(action: typeof dialogAction): void {
  if (busy || !writesAllowed) return;
  dialogAction = action;
  const editing = action === 'edit-notebook' ? notebooks.find(item => item.id === selectedNotebookId) : undefined;
  if (action === 'edit-notebook' && (!editing || editing.encrypted)) return;
  if (action === 'move-note' && (!selectedNote || noteUnavailable(selectedNote) || selectedNote.deleted)) return;
  byId<HTMLElement>('item-dialog-title').textContent = action === 'move-note' ? 'Move note' : editing ? 'Edit notebook' : 'New notebook';
  byId<HTMLElement>('item-name-label').hidden = action === 'move-note';
  itemName.required = action !== 'move-note';
  itemName.value = editing?.title ?? '';
  itemParent.replaceChildren();
  const excluded = new Set<string>();
  if (editing) {
    excluded.add(editing.id);
    let previousSize = -1;
    while (previousSize !== excluded.size) {
      previousSize = excluded.size;
      for (const notebook of notebooks) {
        if (excluded.has(notebook.parent_id)) excluded.add(notebook.id);
      }
    }
  }
  itemParent.add(new Option(action === 'move-note' ? 'No notebook' : 'Top level', action === 'move-note' ? rootNotebookId : ''));
  for (const notebook of notebooks) {
    if (!excluded.has(notebook.id) && !notebook.encrypted) itemParent.add(new Option(notebook.title, notebook.id));
  }
  itemParent.value = action === 'move-note'
    ? selectedNote?.parentId ?? rootNotebookId
    : editing?.parent_id === rootNotebookId ? '' : editing?.parent_id ?? selectedNotebookId ?? '';
  if (itemParent.selectedIndex < 0) itemParent.selectedIndex = 0;
  itemDialog.showModal();
}

newNotebookButton.addEventListener('click', () => openItemDialog('new-notebook'));
editNotebookButton.addEventListener('click', () => openItemDialog('edit-notebook'));
moveNoteButton.addEventListener('click', () => openItemDialog('move-note'));
byId<HTMLButtonElement>('item-dialog-cancel').addEventListener('click', () => itemDialog.close());
itemDialog.addEventListener('cancel', event => {
  if (busy) event.preventDefault();
});
itemDialogForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!api || busy) return;
  const title = itemName.value.trim();
  if (dialogAction !== 'move-note' && (!title || /[\r\n]/.test(title))) {
    showStatus('Enter a single-line notebook name.', true);
    return;
  }
  const parentId = itemParent.value;
  if (dialogAction === 'move-note' && !confirmDiscard()) return;
  void runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    await assertWritable();
    itemDialogForm.inert = true;
    try {
      if (dialogAction === 'move-note') {
        const note = await checkCurrentNote();
        if (!selectedName) throw new Error('Select a saved note.');
        const metadata = updateMetadata(note.metadata, 'parent_id', parentId);
        const serialized = serializeEditedNote({ ...note, metadata }, note.title, note.body);
        await api.saveNote(selectedName, serialized);
        await switchEditorMode('markdown');
        selectedNote = parseNote(serialized);
        noteTitle.value = selectedNote.title;
        noteBody.value = selectedNote.body;
        await useWysiwygByDefault();
      } else if (dialogAction === 'edit-notebook') {
        const notebook = notebooks.find(item => item.id === selectedNotebookId);
        if (!notebook) throw new Error('Select a notebook.');
        const original = parseNote(await api.getNote(notebook.name));
        if (original.encrypted || original.deleted) throw new Error('This notebook cannot be edited.');
        if (original.title !== notebook.title || original.parentId !== notebook.parent_id) {
          throw new Error('This notebook changed on the server. Synchronise before editing it.');
        }
        const metadata = setMetadata(original.metadata, 'parent_id', parentId);
        await api.saveNote(notebook.name, serializeEditedNote({ ...original, metadata }, title, original.body));
      } else {
        const id = newId();
        const now = new Date().toISOString();
        await api.saveNote(`${id}.md`, `${title}\n\n\n\nid: ${id}\nparent_id: ${parentId}\ncreated_time: ${now}\nupdated_time: ${now}\nuser_created_time: ${now}\nuser_updated_time: ${now}\nencryption_applied: 0\nencryption_cipher_text:\nis_shared: 0\nshare_id:\ndeleted_time: 0\ntype_: 2`);
        selectedNotebookId = id;
        showingTrash = false;
        rememberNotebook();
      }
      itemDialog.close();
      await refreshItems();
      showStatus('Saved.');
    } finally {
      itemDialogForm.inert = false;
    }
  });
});

deleteNotebookButton.addEventListener('click', () => {
  const notebook = notebooks.find(item => item.id === selectedNotebookId);
  if (!notebook || busy || !writesAllowed) return;
  if (!window.confirm(`Delete empty notebook "${notebook.title}"? Notebooks containing notes or sub-notebooks cannot be deleted here.`)) return;
  void runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    await assertWritable();
    const items = await api.listItems();
    if (items.notes.some(note => note.parent_id === notebook.id) ||
        [...items.notebooks, ...items.deletedNotebooks].some(item => item.parent_id === notebook.id)) {
      throw new Error('Move all notes (including trashed notes) and sub-notebooks out before deleting this notebook.');
    }
    const original = parseNote(await api.getNote(notebook.name));
    if (original.encrypted || original.deleted) throw new Error('This notebook cannot be deleted.');
    if (original.title !== notebook.title || original.parentId !== notebook.parent_id) {
      throw new Error('This notebook changed on the server. Synchronise before deleting it.');
    }
    const metadata = setMetadata(original.metadata, 'deleted_time', String(Date.now()));
    await api.saveNote(notebook.name, serializeEditedNote({ ...original, metadata }, original.title, original.body));
    selectedNotebookId = null;
    rememberNotebook();
    await refreshItems();
    showStatus('Notebook deleted.');
  });
});

async function changeTrashedNotebook(notebook: Notebook, permanent: boolean): Promise<void> {
  if (!api || busy || !writesAllowed || notebook.encrypted) return;
  if (permanent && !window.confirm(`Permanently delete the empty notebook "${notebook.title}"? This cannot be undone.`)) return;
  await runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    await assertWritable();
    const items = await api.listItems();
    const original = parseNote(await api.getNote(notebook.name));
    if (!original.deleted || original.encrypted) throw new Error('This notebook is no longer available in Trash.');
    if (permanent) {
      if (items.notes.some(note => note.parent_id === original.id || (note.jop_encryption_applied && !note.parent_id)) ||
          [...items.notebooks, ...items.deletedNotebooks].some(item =>
            item.id !== original.id && (item.parent_id === original.id || (item.encrypted && !item.parent_id)))) {
        throw new Error('The notebook may contain notes or sub-notebooks. Move or delete them first.');
      }
      await api.deleteItem(notebook.name);
    } else {
      const parent = original.parentId.toLowerCase();
      if (parent && parent !== rootNotebookId.toLowerCase() && !items.notebooks.some(item => item.id === original.parentId)) {
        throw new Error('Restore the parent notebook first.');
      }
      const metadata = setMetadata(original.metadata, 'deleted_time', '0');
      await api.saveNote(notebook.name, serializeEditedNote({ ...original, metadata }, original.title, original.body));
    }
    await refreshItems();
    showStatus(permanent ? 'Notebook permanently deleted.' : 'Notebook restored.');
  });
}

async function setNoteDeleted(deleted: boolean): Promise<void> {
  if (!api || busy || !writesAllowed || !selectedNote || !selectedName || noteUnavailable(selectedNote)) return;
  if (!confirmDiscard()) return;
  if (deleted && !window.confirm('Move this note to Trash?')) return;
  await runOperation(async () => {
    if (!api || !selectedName) throw new Error('Select a saved note.');
    await assertWritable();
    const original = await checkCurrentNote();
    if (!deleted && original.parentId !== rootNotebookId && !notebooks.some(item => item.id === original.parentId)) {
      throw new Error('The original notebook is unavailable. Restore it in Joplin Desktop first.');
    }
    const metadata = setMetadata(original.metadata, 'deleted_time', deleted ? String(Date.now()) : '0');
    await api.saveNote(selectedName, serializeEditedNote({ ...original, metadata }, original.title, original.body));
    await showEmptyEditor();
    await refreshItems();
    showStatus(deleted ? 'Note moved to Trash.' : 'Note restored.');
  });
}

deleteNoteButton.addEventListener('click', () => void setNoteDeleted(true));
restoreNoteButton.addEventListener('click', () => void setNoteDeleted(false));
permanentDeleteNoteButton.addEventListener('click', () => {
  if (!api || busy || !writesAllowed || !selectedNote?.deleted || !selectedName || noteUnavailable(selectedNote)) return;
  if (!window.confirm('Permanently delete this note and its history? This cannot be undone.')) return;
  void runOperation(async () => {
    if (!api || !selectedNote || !selectedName) throw new Error('Select a trashed note.');
    await assertWritable();
    const note = await checkCurrentNote();
    if (!note.deleted) throw new Error('This note is no longer in Trash.');
    const items = await api.listItems();
    if (items.noteTags.some(link => link.encrypted && !link.noteId) ||
        items.revisions.some(revision => metadataValue(revision, 'encryption_applied') === '1' && !metadataValue(revision, 'item_id'))) {
      throw new Error('Encrypted relationships prevent checking this note’s history and tags.');
    }
    const related = [
      ...items.noteTags.filter(link => link.noteId === note.id).map(link => link.name),
      ...items.revisions.filter(revision => metadataValue(revision, 'item_id') === note.id)
        .map(revision => `${parseNote(revision).id}.md`),
    ];
    await checkCurrentNote();
    await api.deleteItem(selectedName);
    await showEmptyEditor();
    try {
      for (const name of related) await api.deleteItem(name);
    } catch (error) {
      throw new Error(`The note was deleted, but related history or tags may remain. Synchronise before retrying cleanup. ${String(error)}`);
    } finally {
      await refreshItems();
    }
    showStatus('Note and its history permanently deleted.');
  });
});
trashButton.addEventListener('click', () => {
  if (busy) return;
  showingTrash = true;
  selectedNotebookId = null;
  rememberNotebook();
  renderNotebooks();
  renderNotes();
  showMobilePane('notes');
});

let historyRevisions: Revision[] = [];
let historyDraft: { title: string; body: string } | null = null;
let historyParseErrors = 0;

function previewHistory(): void {
  historyDraft = null;
  historyPreview.value = '';
  historyRestore.disabled = true;
  const revision = historyRevisions.find(item => item.id === historyVersions.value);
  historyMessage.textContent = historyParseErrors
    ? `${historyParseErrors} revision(s) could not be read; some history may be unavailable.` : '';
  if (!revision) return;
  try {
    historyDraft = reconstructRevision(revision, historyRevisions);
    historyPreview.value = `${historyDraft.title}\n\n${historyDraft.body}`;
    historyRestore.disabled = !writesAllowed || Boolean(selectedNote?.deleted);
  } catch (error) {
    historyMessage.textContent = error instanceof Error ? error.message : 'Could not reconstruct this revision.';
  }
}

historyButton.addEventListener('click', () => {
  if (!api || !selectedNote || busy) return;
  void runOperation(async () => {
    if (!api || !selectedNote) throw new Error('Select a saved note.');
    const items = await api.listItems();
    historyRevisions = [];
    historyParseErrors = 0;
    for (const serialized of items.revisions) {
      if (metadataValue(serialized, 'item_id') !== selectedNote.id) continue;
      try {
        historyRevisions.push(parseRevision(serialized));
      } catch {
        historyParseErrors++;
      }
    }
    historyRevisions.sort((a, b) => b.itemUpdatedTime - a.itemUpdatedTime || a.id.localeCompare(b.id));
    historyVersions.replaceChildren();
    for (const revision of historyRevisions) {
      const option = document.createElement('option');
      option.value = revision.id;
      option.textContent = revision.itemUpdatedTime
        ? new Date(revision.itemUpdatedTime).toLocaleString() : 'Unknown date';
      historyVersions.append(option);
    }
    previewHistory();
    if (!historyRevisions.length && !historyParseErrors) historyMessage.textContent = 'No saved versions for this note.';
    historyDialog.showModal();
  });
});
historyVersions.addEventListener('change', previewHistory);
byId<HTMLButtonElement>('history-close').addEventListener('click', () => historyDialog.close());
historyRestore.addEventListener('click', () => {
  if (!historyDraft || !selectedNote || busy || !writesAllowed || selectedNote.deleted || !confirmDiscard()) return;
  const draft = historyDraft;
  void runOperation(async () => {
    const wasWysiwyg = editorMode === 'wysiwyg';
    autosaveSuppressed = true;
    window.clearTimeout(autosaveTimer);
    await switchEditorMode('markdown');
    noteTitle.value = draft.title;
    noteBody.value = draft.body;
    updateEditorStatus();
    renderAttachments();
    historyDialog.close();
    if (wasWysiwyg) await useWysiwygByDefault();
    showMobilePane('editor');
    showStatus('History restored to the editor. Use Synchronise to apply it.');
  });
});
noteSearch.addEventListener('input', renderNotes);
searchHelpButton.addEventListener('click', () => {
  searchHint.hidden = !searchHint.hidden;
  searchHelpButton.setAttribute('aria-expanded', String(!searchHint.hidden));
});
noteSort.addEventListener('change', renderNotes);
includeSubnotebooks.addEventListener('change', renderNotes);
synchroniseButton.addEventListener('click', () => {
  if (!api || busy) return;
  const client = api;
  const start = performance.now();
  syncDetails.hidden = false;
  syncReport.textContent = 'Synchronising…';
  synchroniseButton.textContent = 'Synchronising…';
  void (async () => {
    try {
      if (hasUnsavedChanges()) {
        await saveCurrentNote(false);
        if (hasUnsavedChanges()) {
          syncReport.textContent = 'Synchronisation stopped: the draft was not saved.';
          return;
        }
      }
      await runOperation(async () => {
        try {
          const wireItems = await refreshItems();
          const serialized = selectedName && noteSnapshots.get(selectedName);
          if (serialized && selectedNote) {
            const note = parseNote(serialized);
            if (note.title !== selectedNote.title || note.body !== selectedNote.body || note.metadata !== selectedNote.metadata) {
              await loadNoteInEditor(note, editorMode === 'wysiwyg');
            } else {
              renderAttachments();
            }
          }
          const changes = client.finishSync(wireItems);
          const lines: string[] = [];
          for (const [location, counts] of Object.entries(changes)) {
            if (counts.created) lines.push(`Created ${location} items: ${counts.created}.`);
            if (counts.updated) lines.push(`Updated ${location} items: ${counts.updated}.`);
            if (counts.deleted) lines.push(`Deleted ${location} items: ${counts.deleted}.`);
          }
          if (!lines.length) lines.push('No changes.');
          lines.push(`Fetched items: ${wireItems.size}/${wireItems.size}.`);
          lines.push(`Completed: ${new Date().toLocaleString()} (${Math.round(performance.now() - start)}ms)`);
          syncReport.replaceChildren(...lines.map(line => {
            const paragraph = document.createElement('p');
            paragraph.textContent = line;
            return paragraph;
          }));
        } catch (error) {
          syncReport.textContent = 'Synchronisation failed.';
          throw error;
        }
      });
    } finally {
      synchroniseButton.textContent = 'Synchronise';
    }
  })();
});
previousNoteButton.addEventListener('click', () => navigateNote(-1));
nextNoteButton.addEventListener('click', () => navigateNote(1));

function currentTodo(): { todo: boolean; completed: number; due: number } {
  return {
    todo: noteIsTodo.checked,
    completed: noteIsTodo.checked && noteTodoCompleted.checked ? todoCompletedTime : 0,
    due: !noteIsTodo.checked ? 0 : noteTodoDue.value === loadedTodoDueInput
      ? loadedTodoDue
      : noteTodoDue.value ? new Date(noteTodoDue.value).getTime() : 0,
  };
}

function updateTodoControls(): void {
  byId<HTMLElement>('todo-completed-label').hidden = !noteIsTodo.checked;
  byId<HTMLElement>('todo-due-label').hidden = !noteIsTodo.checked;
  setBusy(busy);
}

function loadNoteProperties(): void {
  const todo = todoFields(selectedNote?.metadata ?? '');
  noteIsTodo.checked = todo.todo;
  noteTodoCompleted.checked = todo.completed > 0;
  todoCompletedTime = todo.completed;
  noteTodoDue.value = todo.due
    ? new Date(todo.due - new Date(todo.due).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : '';
  loadedTodoDueInput = noteTodoDue.value;
  loadedTodoDue = todo.due;
  updateTodoControls();
  renderTags();
}

noteIsTodo.addEventListener('change', () => { updateTodoControls(); updateEditorStatus(); });
noteTodoCompleted.addEventListener('change', () => {
  todoCompletedTime = noteTodoCompleted.checked ? Date.now() : 0;
  updateEditorStatus();
});
noteTodoDue.addEventListener('input', updateEditorStatus);
tagFilter.addEventListener('change', renderNotes);
todoFilter.addEventListener('change', renderNotes);

function renderTags(): void {
  const selected = tagFilter.value;
  tagFilter.replaceChildren(new Option('All tags', ''));
  for (const tag of tags) {
    if (!tag.encrypted) tagFilter.add(new Option(tag.title, tag.id));
  }
  tagFilter.value = tags.some(tag => tag.id === selected) ? selected : '';
  const attached = new Set(noteTags.filter(link => link.noteId === selectedNote?.id).map(link => link.tagId));
  byId<HTMLElement>('note-tags').textContent = tags.filter(tag => attached.has(tag.id) && !tag.encrypted).map(tag => tag.title).join(', ');
}

function renderTagManager(selectedId = manageTagSelect.value): void {
  manageTagSelect.replaceChildren(new Option('Select a tag', ''));
  for (const tag of tags) {
    if (!tag.encrypted) manageTagSelect.add(new Option(tag.title, tag.id));
  }
  manageTagSelect.value = tags.some(tag => tag.id === selectedId && !tag.encrypted) ? selectedId : '';
  manageTagName.value = tags.find(tag => tag.id === manageTagSelect.value)?.title ?? '';
  setBusy(busy);
}

manageTagsButton.addEventListener('click', () => {
  if (busy || !writesAllowed) return;
  renderTagManager(tagFilter.value);
  manageTagsDialog.showModal();
});
manageTagSelect.addEventListener('change', () => {
  manageTagName.value = tags.find(tag => tag.id === manageTagSelect.value)?.title ?? '';
  setBusy(busy);
});
byId<HTMLButtonElement>('manage-tags-close').addEventListener('click', () => {
  if (!busy) manageTagsDialog.close();
});
manageTagsDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });

function validTagName(): string | null {
  const title = manageTagName.value.trim();
  if (!title || /[\r\n]/.test(title)) {
    showStatus('Enter a single-line tag name.', true);
    manageTagName.focus();
    return null;
  }
  return title;
}

async function changeManagedTag(action: 'create' | 'rename' | 'delete'): Promise<void> {
  if (!api || busy || !writesAllowed) return;
  const tag = tags.find(item => item.id === manageTagSelect.value && !item.encrypted);
  if (action !== 'create' && !tag) return;
  const title = action === 'delete' ? '' : validTagName();
  if (title === null) return;
  if (action === 'delete' && tag &&
    !window.confirm(`Permanently delete the unused tag "${tag.title}"?`)) return;
  await runOperation(async () => {
    if (!api) throw new Error('Not connected.');
    await assertWritable();
    manageTagsForm.inert = true;
    try {
      const current = await api.listItems();
      if (action !== 'delete' && tagNameExists(current.tags, title, action === 'rename' ? tag?.id : undefined)) {
        throw new Error('A tag with this name already exists.');
      }
      let selectedId = tag?.id ?? '';
      if (action === 'create') {
        selectedId = newId();
        await api.saveNote(`${selectedId}.md`, `${title.replace(/\\/g, '\\\\')}\n\n${createMetadataItem(selectedId, 5, {})}`);
      } else {
        if (!tag) throw new Error('Select a tag.');
        const latest = current.tags.find(item => item.id === tag.id);
        if (!latest || latest.serialized !== tag.serialized) {
          throw new Error('This tag changed on the server. Synchronise before editing it.');
        }
        if (action === 'delete') {
          if (current.noteTags.some(link => link.tagId === tag.id || (link.encrypted && !link.tagId))) {
            throw new Error('This tag is in use, or encrypted tag links prevent confirming that it is unused. Remove its assignments first.');
          }
          await api.deleteItem(tag.name);
          selectedId = '';
        } else {
          const item = parseNote(latest.serialized);
          const metadata = updateMetadata(item.metadata, 'updated_time', new Date().toISOString());
          await api.saveNote(tag.name, `${title.replace(/\\/g, '\\\\')}\n\n${metadata}`);
        }
      }
      await refreshItems();
      renderTagManager(selectedId);
      showStatus(action === 'delete' ? 'Tag deleted.' : 'Tag saved.');
    } finally {
      manageTagsForm.inert = false;
    }
  });
}

manageTagCreate.addEventListener('click', () => void changeManagedTag('create'));
manageTagDelete.addEventListener('click', () => void changeManagedTag('delete'));
manageTagsForm.addEventListener('submit', event => {
  event.preventDefault();
  void changeManagedTag('rename');
});

function tagSignature(links: NoteTag[], noteId: string): string {
  return links.filter(link => link.noteId === noteId).map(link => `${link.name}:${link.tagId}`).sort().join('|');
}

function startSelectedAction(action: string): void {
  if (busy || !api || !writesAllowed) return;
  const selected = notes.filter(note => selectedNames.has(note.name));
  if (!selected.length || selected.some(note => note.jop_encryption_applied || note.deleted !== showingTrash)) return;
  if (selectedName && selectedNames.has(selectedName) && hasUnsavedChanges()) {
    showStatus('Save the open note before changing the selected notes.', true);
    return;
  }
  const targets: typeof batchTargets = [];
  for (const note of selected) {
    const snapshot = noteSnapshots.get(note.name);
    if (snapshot === undefined) {
      showStatus('A selected note is missing its server snapshot. Synchronise and try again.', true);
      return;
    }
    targets.push({ note, snapshot, tagSnapshot: tagSignature(noteTags, note.jop_id) });
  }
  batchTargets = targets;
  contextMenu.hidden = true;
  if (action === 'move' && !showingTrash) {
    const placeholder = new Option('Select a notebook', '');
    placeholder.disabled = true;
    batchMoveParent.replaceChildren(placeholder, new Option('No notebook', rootNotebookId));
    for (const notebook of notebooks) {
      if (!notebook.encrypted) batchMoveParent.add(new Option(notebook.title, notebook.id));
    }
    batchMoveParent.value = '';
    batchMoveDialog.showModal();
  } else if (action === 'tags' && !showingTrash) {
    batchTagOptions.replaceChildren();
    for (const tag of tags) {
      if (tag.encrypted) continue;
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = tag.id;
      label.append(input, document.createTextNode(tag.title));
      batchTagOptions.append(label);
    }
    if (!batchTagOptions.children.length) {
      showStatus('Create a tag using Manage tags before assigning it to notes.', true);
      return;
    }
    batchTagsAction.value = 'add';
    batchTagsDialog.showModal();
  } else if (action === 'trash' && !showingTrash) {
    if (window.confirm(`Move ${selected.length} selected note${selected.length === 1 ? '' : 's'} to Trash?`)) {
      void changeSelectedNotes('trash');
    }
  } else if (action === 'restore' && showingTrash) {
    void changeSelectedNotes('restore');
  }
}

for (const container of [selectionToolbar, contextMenu]) {
  container.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('[data-note-action]');
    if (button && !button.disabled) startSelectedAction(button.dataset.noteAction ?? '');
  });
}
byId<HTMLButtonElement>('batch-move-cancel').addEventListener('click', () => batchMoveDialog.close());
byId<HTMLButtonElement>('batch-tags-cancel').addEventListener('click', () => batchTagsDialog.close());
for (const dialog of [batchMoveDialog, batchTagsDialog]) {
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
}
batchMoveForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!busy) void changeSelectedNotes('move', batchMoveParent.value);
});
batchTagsForm.addEventListener('submit', event => {
  event.preventDefault();
  const ids = Array.from(batchTagOptions.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
  if (!ids.length) {
    showStatus('Select at least one tag.', true);
    return;
  }
  if (!busy) void changeSelectedNotes(batchTagsAction.value === 'remove' ? 'remove-tags' : 'add-tags', '', ids);
});

async function changeSelectedNotes(action: 'move' | 'trash' | 'restore' | 'add-tags' | 'remove-tags', parentId = '', tagIds: string[] = []): Promise<void> {
  const client = api;
  if (!client || busy || !batchTargets.length) return;
  if (selectedName && batchTargets.some(target => target.note.name === selectedName) && hasUnsavedChanges()) {
    showStatus('Save the open note before changing the selected notes.', true);
    return;
  }
  const targets = batchTargets;
  const succeeded: string[] = [];
  const failed: string[] = [];
  let tagState: Library | null = null;
  setBusy(true);
  batchMoveForm.inert = true;
  batchTagsForm.inert = true;
  try {
    for (const target of targets) {
      const label = `${target.note.title || 'Untitled note'} (${target.note.jop_id})`;
      try {
        await assertWritable();
        const serialized = await client.getNote(target.note.name);
        if (serialized !== target.snapshot) throw new Error('Note changed on the server; synchronise and try again.');
        const note = parseNote(serialized);
        if (noteUnavailable(note) || note.deleted !== (action === 'restore')) throw new Error('Note is no longer available for this action.');
        if (action === 'add-tags' || action === 'remove-tags') {
          const current = tagState ??= await client.listItems();
          if (tagSignature(current.noteTags, note.id) !== target.tagSnapshot) {
            throw new Error('Tags changed on the server; synchronise and try again.');
          }
          if (tagIds.some(id => !current.tags.some(tag => tag.id === id && !tag.encrypted))) {
            throw new Error('A selected tag is no longer available.');
          }
          if (action === 'remove-tags' && current.noteTags.some(link =>
            link.noteId === note.id && tagIds.includes(link.tagId) && link.encrypted)) {
            throw new Error('Encrypted tag relationships cannot be changed.');
          }
          for (const id of tagIds) {
            const links = current.noteTags.filter(link => link.noteId === note.id && link.tagId === id);
            if (action === 'add-tags' && !links.length) {
              const linkId = newId();
              await client.saveNote(`${linkId}.md`, createMetadataItem(linkId, 6, { note_id: note.id, tag_id: id }));
            } else if (action === 'remove-tags') {
              for (const link of links) await client.deleteItem(link.name);
            }
          }
        } else {
          if (action === 'move' && parentId !== rootNotebookId &&
              !notebooks.some(notebook => notebook.id === parentId && !notebook.encrypted)) {
            throw new Error('Destination notebook is no longer available.');
          }
          if (action === 'restore' && note.parentId !== rootNotebookId && !notebooks.some(item => item.id === note.parentId)) {
            throw new Error('The original notebook is unavailable. Restore it first.');
          }
          const metadata = action === 'move'
            ? updateMetadata(note.metadata, 'parent_id', parentId)
            : setMetadata(note.metadata, 'deleted_time', action === 'trash' ? String(Date.now()) : '0');
          const updated = serializeEditedNote({ ...note, metadata }, note.title, note.body);
          await client.saveNote(target.note.name, updated);
          noteSnapshots.set(target.note.name, updated);
          if (target.note.name === selectedName) {
            if (action === 'move') selectedNote = parseNote(updated);
            else await showEmptyEditor();
          }
        }
        succeeded.push(label);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push(`${label}: ${message}${action.endsWith('tags') ? ' Some tag changes may have been applied.' : ''}`);
      }
    }
    batchMoveDialog.close();
    batchTagsDialog.close();
    try {
      await refreshItems();
    } catch (error) {
      failed.push(`Refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const message = `${succeeded.length} succeeded${succeeded.length ? ` (${succeeded.join(', ')})` : ''}.` +
      (failed.length ? ` ${failed.length} failed: ${failed.join('; ')}` : '');
    showStatus(message, failed.length > 0);
    if (failed.length) window.clearTimeout(statusTimer);
  } finally {
    batchMoveForm.inert = false;
    batchTagsForm.inert = false;
    setBusy(false);
    if (hasUnsavedChanges()) updateEditorStatus();
  }
}

tagsButton.addEventListener('click', () => {
  if (!selectedNote || noteUnavailable(selectedNote) || selectedNote.deleted || busy || !writesAllowed) return;
  tagSnapshot = tagSignature(noteTags, selectedNote.id);
  const attached = new Set(noteTags.filter(link => link.noteId === selectedNote?.id).map(link => link.tagId));
  tagOptions.replaceChildren();
  for (const tag of tags) {
    if (tag.encrypted) continue;
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = tag.id;
    checkbox.checked = attached.has(tag.id);
    label.append(checkbox, document.createTextNode(tag.title));
    tagOptions.append(label);
  }
  newTagName.value = '';
  tagsDialog.showModal();
});
byId<HTMLButtonElement>('tags-cancel').addEventListener('click', () => tagsDialog.close());
tagsDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
tagsForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!api || !selectedNote || busy) return;
  const title = newTagName.value.trim();
  if (/[\r\n]/.test(title)) { showStatus('Use a single-line tag name.', true); return; }
  const desired = new Set(Array.from(tagOptions.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value));
  void runOperation(async () => {
    if (!api || !selectedNote) throw new Error('Select a saved note.');
    await assertWritable();
    const noteId = selectedNote.id;
    tagsForm.inert = true;
    try {
      await checkCurrentNote();
      const current = await api.listItems();
      if (tagSignature(current.noteTags, noteId) !== tagSnapshot) {
        throw new Error('Tags changed on the server. Synchronise and reopen the tag dialog.');
      }
      if (title) {
        const existing = current.tags.find(tag => !tag.encrypted && tag.title.toLocaleLowerCase() === title.toLocaleLowerCase());
        const id = existing?.id ?? newId();
        if (!existing) await api.saveNote(`${id}.md`, `${title.replace(/\\/g, '\\\\')}\n\n${createMetadataItem(id, 5, {})}`);
        desired.add(id);
      }
      const managedTagIds = new Set(current.tags.filter(tag => !tag.encrypted).map(tag => tag.id));
      for (const link of current.noteTags.filter(link => link.noteId === noteId && managedTagIds.has(link.tagId))) {
        if (link.encrypted && !desired.has(link.tagId)) throw new Error('Encrypted tag relationships cannot be changed.');
      }
      for (const link of current.noteTags.filter(link => link.noteId === noteId && managedTagIds.has(link.tagId) && !desired.has(link.tagId))) {
        await api.deleteItem(link.name);
      }
      for (const tagId of desired) {
        if (!current.noteTags.some(link => link.noteId === noteId && link.tagId === tagId)) {
          const id = newId();
          await api.saveNote(`${id}.md`, createMetadataItem(id, 6, { note_id: noteId, tag_id: tagId }));
        }
      }
      tagsDialog.close();
      await refreshItems();
      showStatus('Tags updated.');
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : 'Could not update tags.'} Tag changes are not atomic; synchronise before retrying.`);
    } finally {
      tagsForm.inert = false;
    }
  });
});

function createObjectUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  return url;
}

function resourceSignature(resource: Resource): string {
  return `${resource.name}:${resource.mime}:${resource.size}:${resource.encrypted}:${resource.blobEncrypted}:${resource.version}`;
}

async function getResourceUrl(id: string): Promise<string> {
  const resource = resources.find(item => item.id === id);
  const client = api;
  if (!client || !resource) throw new Error('Attachment not found. Synchronise and try again.');
  if (resource.encrypted) throw new Error('This attachment is encrypted. Unlock encryption to open it.');
  if (resource.size > maxAttachmentSize) throw new Error('Attachments larger than 50 MiB cannot be opened by this prototype.');
  const existing = resourceUrls.get(id);
  if (existing && existing.signature === resourceSignature(resource)) return existing.promise;
  const signature = resourceSignature(resource);
  const request = client.getFile(`.resource/${id}`, resource.blobEncrypted, maxAttachmentSize).then(blob => {
    if (client !== api) throw new Error('The connection changed while downloading the attachment.');
    const mime = supportedImageTypes.has(resource.mime) ? resource.mime : 'application/octet-stream';
    return createObjectUrl(new Blob([blob], { type: mime }));
  }).catch(error => {
    if (resourceUrls.get(id)?.promise === request) resourceUrls.delete(id);
    throw error;
  });
  resourceUrls.set(id, { signature, promise: request });
  return request;
}

async function downloadResource(id: string): Promise<void> {
  try {
    const url = await getResourceUrl(id);
    const resource = resources.find(item => item.id === id);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = resource?.title || id;
    anchor.click();
  } catch (error) {
    showStatus(error instanceof Error ? error.message : 'Could not download attachment.', true);
  }
}

function openInternalLink(href: string): boolean {
  const id = resourceId(href);
  if (!id) return false;
  const note = notes.find(item => item.jop_id === id);
  if (note) void selectNote(note.name);
  else void downloadResource(id);
  return true;
}

function renderAttachments(): void {
  noteAttachments.replaceChildren();
  if (noteForm.hidden || noteUnavailable(selectedNote)) { noteAttachments.hidden = true; return; }
  const ids = new Set(Array.from(editorMarkdown().matchAll(/:\/([a-f\d]{32})/gi), match => match[1].toLowerCase()));
  for (const id of ids) {
    const resource = resources.find(item => item.id === id);
    if (!resource) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = resource.title || id;
    button.addEventListener('click', () => void downloadResource(id));
    noteAttachments.append(button);
  }
  noteAttachments.hidden = noteAttachments.childElementCount === 0;
}

attachButton.addEventListener('click', () => attachmentInput.click());
attachmentInput.addEventListener('change', () => {
  const file = attachmentInput.files?.[0];
  attachmentInput.value = '';
  if (!file || busy || !selectedNote || noteUnavailable(selectedNote) || selectedNote.deleted) return;
  if (file.size > maxAttachmentSize) { showStatus('The maximum attachment size is 50 MiB.', true); return; }
  void runOperation(async () => {
    if (!api || !selectedNote) throw new Error('Save this note before attaching a file.');
    await assertWritable();
    await checkCurrentNote();
    const id = newId();
    const mime = file.type || 'application/octet-stream';
    const title = file.name.replace(/[\r\n]/g, ' ');
    if (metadataValue(selectedNote.metadata, 'share_id')) {
      throw new Error('Uploading attachments to shared notebooks is not supported yet.');
    }
    const metadata = createMetadataItem(id, 4, {
      mime, file_extension: title.split('.').length > 1 ? title.split('.').at(-1) ?? '' : '',
      size: String(file.size), encryption_blob_encrypted: api.encrypting ? '1' : '0',
      blob_updated_time: String(Date.now()), share_id: metadataValue(selectedNote.metadata, 'share_id'),
      is_shared: metadataValue(selectedNote.metadata, 'is_shared') || '0',
    });
    await api.saveNote(`${id}.md`, `${title.replace(/\\/g, '\\\\')}\n\n${metadata}`);
    try {
      await api.saveFile(`.resource/${id}`, file);
    } catch (error) {
      try { await api.deleteItem(`${id}.md`); } catch (cleanupError) {
        throw new Error(`Upload failed and attachment metadata could not be removed: ${String(error)}; ${String(cleanupError)}`);
      }
      throw error;
    }
    resources.push({ name: `${id}.md`, id, title, mime, encrypted: false, blobEncrypted: api.encrypting, size: file.size, version: metadataValue(metadata, 'updated_time') + ':' + metadataValue(metadata, 'blob_updated_time') });
    const markdown = `${supportedImageTypes.has(mime) ? '!' : ''}[${escapeMarkdownLabel(title)}](:/${id})`;
    try {
      if (editorMode === 'wysiwyg' && wysiwygEditor) {
        wysiwygEditor.insertMarkdown(markdown);
      } else {
        const start = noteBody.selectionStart;
        noteBody.setRangeText(markdown, start, noteBody.selectionEnd, 'end');
      }
    } catch (error) {
      throw new Error(`Attachment uploaded but could not be inserted. Add [${escapeMarkdownLabel(title)}](:/${id}) manually. ${String(error)}`);
    }
    renderAttachments();
    updateEditorStatus();
    showStatus(autosaveBlocked || autosaveSuppressed || !autosaveDelay
      ? 'Attachment uploaded. Use Synchronise to save its reference.'
      : 'Attachment uploaded. The note will autosave.');
  });
});

exportButton.addEventListener('click', () => {
  if (busy || noteUnavailable(selectedNote) || noteForm.hidden) return;
  const url = createObjectUrl(new Blob([`${noteTitle.value}\n\n${editorMarkdown()}`], { type: 'text/markdown;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${noteTitle.value.replace(/[\\/:*?"<>|]/g, '_') || 'Untitled'}.md`;
  anchor.click();
  window.setTimeout(() => { URL.revokeObjectURL(url); objectUrls.delete(url); }, 1000);
});

window.addEventListener('beforeunload', event => {
  if (hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = '';
  }
});
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !noteForm.hidden && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    if (!busy && !selectedNote?.deleted) noteForm.requestSubmit();
  }
});
