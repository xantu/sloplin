import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  decryptBytes, decryptItem, decryptMasterKey, encryptBytes, encryptItem, loadKey,
} from '../src/e2ee.ts';
import { parseNote, metadataValue } from '../src/joplin-items.ts';

const password = 'fixture-password';
const fixtureRoot = new URL('./fixtures/e2ee/', import.meta.url);
const fixtures = readdirSync(fixtureRoot);
const expectedBlob = Buffer.from('\x00\x01\x02binary\xff\xfe attachment', 'latin1');

async function unlock(dir) {
  const info = JSON.parse(readFileSync(new URL(`${dir}/info.json`, fixtureRoot), 'utf8'));
  const keys = new Map();
  for (const masterKey of info.masterKeys) {
    keys.set(masterKey.id, await loadKey(await decryptMasterKey(masterKey, password)));
  }
  return { info, keys, lookup: id => keys.get(id) };
}

function items(dir) {
  return readdirSync(new URL(dir, fixtureRoot)).filter(name => name.endsWith('.md'))
    .map(name => readFileSync(new URL(`${dir}/${name}`, fixtureRoot), 'utf8'));
}

for (const dir of fixtures) {
  test(`decrypts notes, notebooks, tags and attachments from official ${dir}`, async () => {
    const { lookup } = await unlock(dir);
    const decrypted = await Promise.all(items(dir).map(item => decryptItem(item, lookup)));
    const parsed = decrypted.map(parseNote);
    assert.ok(parsed.every(item => !item.encrypted));
    const note = parsed.find(item => item.type === 1);
    assert.equal(note.title, 'Secret note');
    assert.match(note.body, /Hello ünïcödé 🔐\nline two/);
    assert.equal(parsed.find(item => item.type === 2).title, 'Secret book');
    assert.equal(parsed.find(item => item.type === 5).title, 'secret-tag');
    const resource = parsed.find(item => item.type === 4);
    assert.equal(metadataValue(resource.metadata, 'encryption_blob_encrypted'), '1');
    const blob = readFileSync(new URL(`${dir}/resource/${resource.id}`, fixtureRoot), 'latin1');
    assert.deepEqual(Buffer.from(await decryptBytes(blob, lookup)), expectedBlob);
  });
}

test('rejects a wrong master password', async () => {
  const info = JSON.parse(readFileSync(new URL(`${fixtures[0]}/info.json`, fixtureRoot), 'utf8'));
  await assert.rejects(decryptMasterKey(info.masterKeys[0], 'wrong'));
});

test('round-trips items and attachments without exposing plaintext', async () => {
  const { info, lookup } = await unlock(fixtures.at(-1));
  const keyId = info.activeMasterKeyId.value;
  const note = await decryptItem(items(fixtures.at(-1)).find(item => /^type_: 1$/m.test(item)), lookup);
  const body = `${'x'.repeat(70000)}\ud83d`;
  const plain = note.replace(/^Secret note\n\n/, `Changed\n\n${body}`);
  const encrypted = await encryptItem(plain, keyId, lookup(keyId));
  assert.doesNotMatch(encrypted, /Changed|xxxx/);
  assert.equal(metadataValue(encrypted, 'encryption_applied'), '1');
  assert.equal(metadataValue(encrypted, 'parent_id'), metadataValue(plain, 'parent_id'));
  assert.equal(metadataValue(encrypted, 'is_todo'), '');
  assert.match(encrypted, /\ntype_: 1$/);
  assert.equal(await decryptItem(encrypted, lookup), plain);
  await assert.rejects(encryptItem(encrypted, keyId, lookup(keyId)));

  const bytes = new Uint8Array(250000).map((_, index) => index % 251);
  const blob = await encryptBytes(bytes, keyId, lookup(keyId));
  assert.match(blob, /^JED0100002209/);
  assert.deepEqual(await decryptBytes(blob, lookup), bytes);
});

test('refuses items whose decrypted identity differs from the server record', async () => {
  const { info, lookup } = await unlock(fixtures.at(-1));
  const keyId = info.activeMasterKeyId.value;
  const [first, second] = items(fixtures.at(-1));
  const forged = await encryptItem(await decryptItem(second, lookup), keyId, lookup(keyId));
  const swapped = first.replace(/^encryption_cipher_text: .*$/m, () => `encryption_cipher_text: ${metadataValue(forged, 'encryption_cipher_text')}`);
  await assert.rejects(decryptItem(swapped, lookup), /does not match/);
  await assert.rejects(decryptItem(first, () => undefined), /not unlocked/);
});
