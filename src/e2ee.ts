// Joplin end-to-end encryption format, compatible with packages/lib/services/e2ee/EncryptionService.ts.

export const EncryptionMethod = {
  SJCL: 1,
  SJCL2: 2,
  SJCL3: 3,
  SJCL4: 4,
  SJCL1a: 5,
  Custom: 6,
  SJCL1b: 7,
  KeyV1: 8,
  FileV1: 9,
  StringV1: 10,
  StringKeyV1: 11,
} as const;

export type MasterKey = {
  id: string;
  created_time: number;
  updated_time: number;
  encryption_method: number;
  checksum: string;
  content: string;
  enabled: boolean;
};

const sjclMethods: readonly number[] = [
  EncryptionMethod.SJCL, EncryptionMethod.SJCL1a, EncryptionMethod.SJCL1b,
  EncryptionMethod.SJCL2, EncryptionMethod.SJCL3, EncryptionMethod.SJCL4,
];
const masterKeyMethods: readonly number[] = [EncryptionMethod.KeyV1, EncryptionMethod.StringKeyV1, ...sjclMethods];
const itemMethods: readonly number[] = [EncryptionMethod.StringV1, EncryptionMethod.FileV1, ...sjclMethods];

const stringChunkLength = 65536;
const fileChunkBytes = 98304; // Joplin reads 131072 base64 characters per FileV1 chunk.
const headerIdentifier = 'JED01';
const emptyBytes = new Uint8Array(0);

type SjclModule = typeof import('sjcl');
let sjclPromise: Promise<SjclModule> | null = null;
function loadSjcl(): Promise<SjclModule> {
  sjclPromise ??= import('sjcl').then(module => ('default' in module ? module.default : module) as SjclModule);
  return sjclPromise;
}

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Encrypted notes require a secure connection (HTTPS or localhost) in this browser.');
  }
  return globalThis.crypto.subtle;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function utf16leBytes(value: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(value.length * 2);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = code >> 8;
  }
  return bytes;
}

function utf16leString(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i + 1 < bytes.length; i += 0x8000) {
    const end = Math.min(bytes.length - 1, i + 0x8000);
    const codes: number[] = [];
    for (let j = i; j < end; j += 2) codes.push(bytes[j] | (bytes[j + 1] << 8));
    output += String.fromCharCode(...codes);
  }
  return output;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

type AesGcmPayload = { salt: string; iv: string; ct: string };

function parsePayload(text: string): AesGcmPayload {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Encrypted data is malformed.');
  }
  if (!payload || typeof payload !== 'object' || !('salt' in payload) || typeof payload.salt !== 'string' ||
      !('iv' in payload) || typeof payload.iv !== 'string' || !('ct' in payload) || typeof payload.ct !== 'string') {
    throw new Error('Encrypted data is malformed.');
  }
  return { salt: payload.salt, iv: payload.iv, ct: payload.ct };
}

async function deriveAesKey(password: CryptoKey, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  return subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-512' }, password,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function importPassword(password: string): Promise<CryptoKey> {
  return subtle().importKey('raw', new TextEncoder().encode(password), { name: 'PBKDF2' }, false, ['deriveKey']);
}

async function aesGcmDecrypt(
  password: CryptoKey, text: string, iterations: number, additionalData: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const payload = parsePayload(text);
  const key = await deriveAesKey(password, base64ToBytes(payload.salt), iterations);
  try {
    return new Uint8Array(await subtle().decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(payload.iv), additionalData, tagLength: 128 }, key, base64ToBytes(payload.ct),
    ));
  } catch {
    throw new Error('Encrypted data could not be decrypted.');
  }
}

async function aesGcmEncrypt(password: CryptoKey, data: Uint8Array<ArrayBuffer>, iterations: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt, iterations);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: emptyBytes, tagLength: 128 }, key, data));
  return JSON.stringify({ salt: bytesToBase64(salt), iv: bytesToBase64(iv), ct: bytesToBase64(ct) });
}

async function sjclDecrypt(password: string, method: number, text: string): Promise<string> {
  const sjcl = await loadSjcl();
  let output: string;
  try {
    output = sjcl.decrypt(password, text);
  } catch {
    throw new Error('Encrypted data could not be decrypted.');
  }
  return method === EncryptionMethod.SJCL1a || method === EncryptionMethod.SJCL1b ? unescape(output) : output;
}

export function masterKeyMethodSupported(method: number): boolean {
  return masterKeyMethods.includes(method);
}

export async function decryptMasterKey(masterKey: MasterKey, password: string): Promise<string> {
  const method = masterKey.encryption_method;
  if (!masterKeyMethodSupported(method)) throw new Error(`Unsupported master key encryption method: ${method}`);
  let plainText: string;
  if (method === EncryptionMethod.KeyV1 || method === EncryptionMethod.StringKeyV1) {
    const additionalData = method === EncryptionMethod.KeyV1 ? emptyBytes : new Uint8Array([method]);
    const bytes = await aesGcmDecrypt(await importPassword(password), masterKey.content, 220000, additionalData);
    plainText = method === EncryptionMethod.KeyV1 ? bytesToHex(bytes) : utf16leString(bytes);
  } else {
    plainText = await sjclDecrypt(password, method, masterKey.content);
    if (method === EncryptionMethod.SJCL2) {
      const sjcl = await loadSjcl();
      if (sjcl.codec.hex.fromBits(sjcl.hash.sha256.hash(plainText)) !== masterKey.checksum) {
        throw new Error('Master key checksum failed.');
      }
    }
  }
  if (!/^[0-9a-f]+$/i.test(plainText)) throw new Error('Master key content is invalid.');
  return plainText;
}

export type LoadedKey = { plainText: string; password: CryptoKey };

export async function loadKey(plainText: string): Promise<LoadedKey> {
  return { plainText, password: await importPassword(plainText) };
}

export type Header = { method: number; masterKeyId: string; length: number };

export function decodeHeader(text: string): Header {
  if (!text.startsWith(headerIdentifier)) throw new Error('Data is not in Joplin encrypted format.');
  const sizeHex = text.slice(5, 11);
  if (!/^[0-9a-f]{6}$/i.test(sizeHex)) throw new Error('Encrypted data header is malformed.');
  const size = parseInt(sizeHex, 16);
  const metadata = text.slice(11, 11 + size);
  if (size < 34 || metadata.length !== size || !/^[0-9a-f]{2}[0-9a-f]{32}/i.test(metadata)) {
    throw new Error('Encrypted data header is malformed.');
  }
  return { method: parseInt(metadata.slice(0, 2), 16), masterKeyId: metadata.slice(2, 34).toLowerCase(), length: 11 + size };
}

function encodeHeader(method: number, masterKeyId: string): string {
  if (!/^[0-9a-f]{32}$/.test(masterKeyId)) throw new Error('Invalid master key ID.');
  const metadata = method.toString(16).padStart(2, '0') + masterKeyId;
  return `${headerIdentifier}${metadata.length.toString(16).padStart(6, '0')}${metadata}`;
}

function* chunks(text: string, offset: number): Generator<string> {
  let index = offset;
  while (index < text.length) {
    const lengthHex = text.slice(index, index + 6);
    if (!/^[0-9a-f]{6}$/i.test(lengthHex)) throw new Error('Encrypted data block is malformed.');
    const length = parseInt(lengthHex, 16);
    index += 6;
    if (!length) continue;
    if (index + length > text.length) throw new Error('Encrypted data is truncated.');
    yield text.slice(index, index + length);
    index += length;
  }
}

export type KeyLookup = (masterKeyId: string) => LoadedKey | undefined;

function keyFor(header: Header, keys: KeyLookup): LoadedKey {
  if (!itemMethods.includes(header.method)) throw new Error(`Unsupported encryption method: ${header.method}`);
  const key = keys(header.masterKeyId);
  if (!key) throw new Error(`Master key ${header.masterKeyId} is not unlocked.`);
  return key;
}

export async function decryptString(cipherText: string, keys: KeyLookup): Promise<string> {
  const header = decodeHeader(cipherText);
  const key = keyFor(header, keys);
  if (header.method === EncryptionMethod.FileV1) throw new Error('Unexpected attachment encryption in item data.');
  let output = '';
  for (const block of chunks(cipherText, header.length)) {
    output += header.method === EncryptionMethod.StringV1
      ? utf16leString(await aesGcmDecrypt(key.password, block, 3, emptyBytes))
      : await sjclDecrypt(key.plainText, header.method, block);
  }
  return output;
}

export async function encryptString(plainText: string, masterKeyId: string, key: LoadedKey): Promise<string> {
  let output = encodeHeader(EncryptionMethod.StringV1, masterKeyId);
  for (let i = 0; i < plainText.length; i += stringChunkLength) {
    const block = await aesGcmEncrypt(key.password, utf16leBytes(plainText.slice(i, i + stringChunkLength)), 3);
    output += block.length.toString(16).padStart(6, '0') + block;
  }
  return output;
}

export async function decryptBytes(cipherText: string, keys: KeyLookup): Promise<Uint8Array<ArrayBuffer>> {
  const header = decodeHeader(cipherText);
  const key = keyFor(header, keys);
  if (header.method === EncryptionMethod.StringV1) throw new Error('Unexpected text encryption in attachment data.');
  const parts: Uint8Array[] = [];
  for (const block of chunks(cipherText, header.length)) {
    parts.push(header.method === EncryptionMethod.FileV1
      ? await aesGcmDecrypt(key.password, block, 3, emptyBytes)
      : base64ToBytes(await sjclDecrypt(key.plainText, header.method, block)));
  }
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export async function encryptBytes(bytes: Uint8Array, masterKeyId: string, key: LoadedKey): Promise<string> {
  let output = encodeHeader(EncryptionMethod.FileV1, masterKeyId);
  for (let i = 0; i < bytes.length; i += fileChunkBytes) {
    const block = await aesGcmEncrypt(key.password, bytes.slice(i, i + fileChunkBytes), 3);
    output += block.length.toString(16).padStart(6, '0') + block;
  }
  return output;
}

// Fields Joplin leaves readable on encrypted items so the sync target can link and order them.
const plainFields = new Set([
  'id', 'note_id', 'tag_id', 'parent_id', 'share_id', 'updated_time', 'deleted_time', 'type_', 'is_locked',
  'extracted_resource_ids',
]);

function metadataStart(serialized: string): number {
  const matches = Array.from(serialized.matchAll(/(?:^|\n\n)id: ([a-f\d]{32})(?=\n)/gi));
  const match = matches.at(-1);
  if (!match) throw new Error('Could not locate the Joplin item metadata.');
  return match.index + (match[0].startsWith('\n\n') ? 2 : 0);
}

function metadataLines(serialized: string): [string, string][] {
  return serialized.slice(metadataStart(serialized)).split('\n').map(line => {
    const separator = line.indexOf(':');
    if (separator < 0) throw new Error('Joplin item metadata is malformed.');
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  });
}

export function itemFields(serialized: string): Map<string, string> {
  return new Map(metadataLines(serialized));
}

export function itemCipherText(serialized: string): string | null {
  const fields = new Map(metadataLines(serialized));
  if (fields.get('encryption_applied') !== '1') return null;
  const cipherText = fields.get('encryption_cipher_text');
  if (!cipherText) throw new Error('Encrypted item has no encrypted content.');
  return cipherText;
}

export async function decryptItem(serialized: string, keys: KeyLookup): Promise<string> {
  const outer = new Map(metadataLines(serialized));
  const cipherText = itemCipherText(serialized);
  if (cipherText === null) return serialized;
  const plainText = await decryptString(cipherText, keys);
  const inner = new Map(metadataLines(plainText));
  if (inner.get('id') !== outer.get('id') || inner.get('type_') !== outer.get('type_')) {
    throw new Error('Decrypted item does not match its server record.');
  }
  if (inner.get('encryption_applied') === '1') throw new Error('Decrypted item is still marked as encrypted.');
  return plainText;
}

export async function encryptItem(serialized: string, masterKeyId: string, key: LoadedKey): Promise<string> {
  const fields = metadataLines(serialized);
  const values = new Map(fields);
  if (values.get('encryption_applied') === '1') throw new Error('Cannot encrypt an item that is already encrypted.');
  if (!values.get('type_') || !values.get('id')) throw new Error('Joplin item metadata is incomplete.');
  const cipherText = await encryptString(serialized, masterKeyId, key);
  const lines = fields.filter(([name]) => name !== 'type_').map(([name, value]) => {
    if (name === 'encryption_cipher_text') return `${name}: ${cipherText}`;
    if (name === 'encryption_applied') return `${name}: 1`;
    return `${name}: ${plainFields.has(name) ? value : ''}`;
  });
  if (!values.has('encryption_cipher_text')) lines.push(`encryption_cipher_text: ${cipherText}`);
  if (!values.has('encryption_applied')) lines.push('encryption_applied: 1');
  lines.push(`type_: ${values.get('type_')}`);
  return lines.join('\n');
}
