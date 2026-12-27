export type SyncConfig = {
  e2ee: boolean;
  version: number;
  appMinVersion: string;
  revisionServiceEnabled: boolean;
};

const latestSupportedMinVersion = [3, 7, 0];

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
  return {
    e2ee: payload.e2ee.value,
    version: payload.version,
    appMinVersion,
    revisionServiceEnabled,
  };
}

export function syncConfigSupportsWrites(config: SyncConfig): boolean {
  if (config.e2ee || config.version !== 3 || !/^\d+\.\d+\.\d+$/.test(config.appMinVersion)) return false;
  const version = config.appMinVersion.split('.').map(Number);
  if (!version.every(Number.isSafeInteger)) return false;
  for (let i = 0; i < latestSupportedMinVersion.length; i++) {
    if (version[i] !== latestSupportedMinVersion[i]) return version[i] < latestSupportedMinVersion[i];
  }
  return true;
}
