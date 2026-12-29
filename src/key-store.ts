import { decryptMasterKey, loadKey, masterKeyMethodSupported } from './e2ee.ts';
import type { KeyLookup, LoadedKey } from './e2ee.ts';
import { encryptionFingerprint } from './sync-config.ts';
import type { SyncConfig } from './sync-config.ts';

const databaseName = 'sloplin-keys';
const storeName = 'unlocked';

type StoredKeys = { fingerprint: string; wrappingKey: CryptoKey; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open browser key storage.'));
  });
}

async function withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result as T);
      transaction.onerror = () => reject(transaction.error ?? new Error('Browser key storage failed.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Browser key storage failed.'));
    });
  } finally {
    database.close();
  }
}

export class KeyStore {
  private keys = new Map<string, LoadedKey>();
  private fingerprint = '';
  // Increments on every lock so decryptions that started earlier can be discarded.
  public generation = 0;

  public constructor(private readonly account: string) {}

  public readonly lookup: KeyLookup = id => this.keys.get(id);

  public get unlocked(): boolean {
    return this.keys.size > 0;
  }

  public has(id: string): boolean {
    return this.keys.has(id);
  }

  public matches(config: SyncConfig): boolean {
    return this.unlocked && this.fingerprint === encryptionFingerprint(config);
  }

  public async unlock(config: SyncConfig, password: string, persist: boolean): Promise<void> {
    if (!globalThis.crypto?.subtle) {
      throw new Error('Encrypted notes require a secure connection (HTTPS or localhost) in this browser.');
    }
    const plainTexts = new Map<string, string>();
    for (const key of config.masterKeys) {
      if (!masterKeyMethodSupported(key.encryption_method)) continue;
      try {
        plainTexts.set(key.id, await decryptMasterKey(key, password));
      } catch {
        // Keys may use different passwords; only the ones this password opens are unlocked.
      }
    }
    if (!plainTexts.size) throw new Error('The encryption password is incorrect.');
    await this.setKeys(config, plainTexts);
    await this.forget();
    if (persist) await this.persist(plainTexts);
  }

  // Restores keys saved with "Stay unlocked"; discards them if Joplin's keys have changed.
  public async restore(config: SyncConfig): Promise<boolean> {
    if (!globalThis.crypto?.subtle || typeof indexedDB === 'undefined') return false;
    const stored = await withStore<StoredKeys | undefined>('readonly', store => store.get(this.account));
    if (!stored) return false;
    if (stored.fingerprint !== encryptionFingerprint(config)) {
      await this.forget();
      return false;
    }
    try {
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: stored.iv }, stored.wrappingKey, stored.data);
      const entries: unknown = JSON.parse(new TextDecoder().decode(data));
      if (!Array.isArray(entries) || !entries.every(entry => Array.isArray(entry) && entry.length === 2 &&
          typeof entry[0] === 'string' && typeof entry[1] === 'string')) {
        throw new Error('Invalid stored keys.');
      }
      await this.setKeys(config, new Map(entries as [string, string][]));
      return true;
    } catch {
      await this.forget();
      return false;
    }
  }

  public async lock(): Promise<void> {
    this.clear();
    await this.forget();
  }

  public clear(): void {
    this.keys.clear();
    this.fingerprint = '';
    this.generation++;
  }

  private async setKeys(config: SyncConfig, plainTexts: Map<string, string>): Promise<void> {
    const keys = new Map<string, LoadedKey>();
    for (const [id, plainText] of plainTexts) keys.set(id, await loadKey(plainText));
    this.clear();
    this.keys = keys;
    this.fingerprint = encryptionFingerprint(config);
  }

  private async persist(plainTexts: Map<string, string>): Promise<void> {
    const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, wrappingKey, new TextEncoder().encode(JSON.stringify(Array.from(plainTexts))),
    );
    const record: StoredKeys = { fingerprint: this.fingerprint, wrappingKey, iv, data };
    await withStore('readwrite', store => store.put(record, this.account));
  }

  private async forget(): Promise<void> {
    if (typeof indexedDB === 'undefined') return;
    await withStore('readwrite', store => store.delete(this.account));
  }
}
