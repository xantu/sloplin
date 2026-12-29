import type { MasterKey } from './e2ee.ts';

export type SyncConfig = {
  e2ee: boolean;
  version: number;
  appMinVersion: string;
  revisionServiceEnabled: boolean;
  activeMasterKeyId: string;
  masterKeys: MasterKey[];
};

const latestSupportedMinVersion = [3, 7, 0];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseMasterKeys(value: unknown): MasterKey[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid Joplin encryption key list.');
  return value.map(key => {
    if (!isRecord(key) || typeof key.id !== 'string' || !/^[0-9a-f]{32}$/.test(key.id) ||
        typeof key.encryption_method !== 'number' || typeof key.content !== 'string') {
      throw new Error('Invalid Joplin encryption key.');
    }
    return {
      id: key.id,
      created_time: Number(key.created_time) || 0,
      updated_time: Number(key.updated_time) || 0,
      encryption_method: key.encryption_method,
      checksum: typeof key.checksum === 'string' ? key.checksum : '',
      content: key.content,
      enabled: !('enabled' in key) || Boolean(key.enabled),
    };
  });
}

export function parseSyncConfig(text: string): SyncConfig {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Joplin sync configuration is invalid. Changes are disabled.');
  }
  if (!payload || typeof payload !== 'object' || !('e2ee' in payload) ||
      typeof payload.e2ee !== 'object' || payload.e2ee === null ||
      !('value' in payload.e2ee) || typeof payload.e2ee.value !== 'boolean' ||
      !('version' in payload) || typeof payload.version !== 'number') {
    throw new Error('Joplin sync configuration is invalid or unsupported. Changes are disabled.');
  }
  const appMinVersion = 'appMinVersion' in payload ? payload.appMinVersion : '0.0.0';
  if (typeof appMinVersion !== 'string') throw new Error('Invalid minimum Joplin client version.');
  let revisionServiceEnabled = true;
  if ('revisionServiceEnabled' in payload) {
    const setting = payload.revisionServiceEnabled;
    if (typeof setting !== 'object' || setting === null || !('value' in setting) ||
        typeof setting.value !== 'boolean') {
      throw new Error('Invalid Joplin note history setting.');
    }
    revisionServiceEnabled = setting.value;
  }
  let activeMasterKeyId = '';
  if ('activeMasterKeyId' in payload) {
    const setting = payload.activeMasterKeyId;
    if (!isRecord(setting) || typeof setting.value !== 'string') throw new Error('Invalid Joplin active encryption key.');
    activeMasterKeyId = setting.value;
  }
  return {
    e2ee: payload.e2ee.value,
    version: payload.version,
    appMinVersion,
    revisionServiceEnabled,
    activeMasterKeyId,
    masterKeys: parseMasterKeys('masterKeys' in payload ? payload.masterKeys : undefined),
  };
}

export function syncConfigSupportsWrites(config: SyncConfig): boolean {
  if (config.version !== 3 || !/^\d+\.\d+\.\d+$/.test(config.appMinVersion)) return false;
  const version = config.appMinVersion.split('.').map(Number);
  if (!version.every(Number.isSafeInteger)) return false;
  for (let i = 0; i < latestSupportedMinVersion.length; i++) {
    if (version[i] !== latestSupportedMinVersion[i]) return version[i] < latestSupportedMinVersion[i];
  }
  return true;
}

// The key used for new encrypted data, or null when Joplin has no usable active key.
export function activeMasterKey(config: SyncConfig): MasterKey | null {
  return config.masterKeys.find(key => key.id === config.activeMasterKeyId && key.enabled) ?? null;
}

// Identifies the encryption settings, so any change to them can be detected before writing.
export function encryptionFingerprint(config: SyncConfig): string {
  return JSON.stringify([
    config.e2ee, config.activeMasterKeyId,
    config.masterKeys.map(key => [key.id, key.updated_time, key.encryption_method, key.enabled, key.content])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
}
