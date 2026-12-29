import { expect, test as base } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decryptBytes, decryptItem, decryptMasterKey, loadKey } from '../../src/e2ee';
import type { LoadedKey } from '../../src/e2ee';
import { parseSyncConfig } from '../../src/sync-config';
import { connect, MockJoplinServer } from './mock-server';

const fixture = join(process.cwd(), 'test/fixtures/e2ee/joplin-3.7.1');
const password = 'fixture-password';
const noteName = '2cfbe1deae624b05a93eece5eb1c868d.md';

const test = base.extend<{ server: MockJoplinServer }>({
  server: async ({}, use) => {
    const server = new MockJoplinServer();
    server.items.clear();
    for (const name of readdirSync(fixture).filter(name => name.endsWith('.md'))) {
      server.items.set(name, readFileSync(join(fixture, name), 'utf8'));
    }
    for (const name of readdirSync(join(fixture, 'resource'))) {
      server.items.set(`.resource/${name}`, readFileSync(join(fixture, 'resource', name), 'utf8'));
    }
    server.syncInfo = JSON.parse(readFileSync(join(fixture, 'info.json'), 'utf8'));
    await server.start();
    await use(server);
    await server.close();
  },
});

let fixtureKey: Promise<LoadedKey> | null = null;
function keyLookup(): Promise<() => LoadedKey> {
  fixtureKey ??= (async () => {
    const config = parseSyncConfig(readFileSync(join(fixture, 'info.json'), 'utf8'));
    return loadKey(await decryptMasterKey(config.masterKeys[0], password));
  })();
  return fixtureKey.then(key => () => key);
}

async function unlock(page: import('@playwright/test').Page, persist = false): Promise<void> {
  await expect(page.locator('#unlock-dialog')).toBeVisible();
  await page.locator('#unlock-password').fill(password);
  await page.locator('#unlock-persist').setChecked(persist);
  await page.locator('#unlock-dialog').getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('#unlock-dialog')).toBeHidden();
}

test('unlocks Joplin encrypted notes and attachments and only uploads encrypted data', async ({ page, server }) => {
  const original = new Map(server.items);
  await connect(page, server);
  await expect(page.locator('#new-note-button')).toBeDisabled();
  await page.locator('#unlock-password').fill('wrong password');
  await page.locator('#unlock-dialog').getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('#unlock-error')).toHaveText('The encryption password is incorrect.');
  await unlock(page);

  await expect(page.locator('#read-only-warning')).toBeHidden();
  await page.locator('#notes-list').getByRole('button', { name: /Secret note/ }).click();
  await page.locator('#markdown-mode-button').click();
  await expect(page.locator('#note-body')).toHaveValue(/Hello ünïcödé 🔐\nline two/);

  const download = page.waitForEvent('download');
  await page.locator('#note-attachments').getByRole('button', { name: 'blob.bin' }).click();
  const file = await (await download).path();
  expect(readFileSync(file).toString('latin1')).toBe('\x00\x01\x02binary\xff\xfe attachment');

  await page.locator('#note-body').fill('Edited in the browser');
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#editor-status')).toContainText('Saved');

  const changed = [...server.items].filter(([name, value]) => original.get(name) !== value);
  expect(changed.map(([name]) => name)).toContain(noteName);
  expect(changed.length).toBeGreaterThan(1);
  const lookup = await keyLookup();
  for (const [, value] of changed) {
    expect(value).not.toContain('Edited in the browser');
    expect(value).not.toContain('Hello');
    expect(value).toMatch(/\nencryption_applied: 1\n/);
  }
  expect(await decryptItem(server.items.get(noteName) ?? '', lookup)).toMatch(/^Secret note\n\nEdited in the browser\n\nid: /);

  await page.locator('#encryption-button').click();
  await expect(page.locator('#encryption-button')).toHaveText('Unlock');
  await expect(page.locator('#new-note-button')).toBeDisabled();
  await expect(page.locator('#notes-list')).not.toContainText('Secret note');
});

test('encrypts uploaded attachments', async ({ page, server }) => {
  await connect(page, server);
  await unlock(page);
  await page.locator('#notes-list').getByRole('button', { name: /Secret note/ }).click();
  await page.locator('#markdown-mode-button').click();
  await page.locator('#attachment-input').setInputFiles({ name: 'photo.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment secret') });
  await expect(page.locator('#status-message')).toContainText('Attachment uploaded');
  const [name, blob] = [...server.items].find(([key]) => key.startsWith('.resource/') && !key.includes('42664f')) ?? [];
  expect(blob).toMatch(/^JED01/);
  const lookup = await keyLookup();
  expect(Buffer.from(await decryptBytes(blob ?? '', lookup)).toString()).toBe('attachment secret');
  const metadata = await decryptItem(server.items.get(`${name?.slice(10)}.md`) ?? '', lookup);
  expect(metadata).toContain('\nencryption_blob_encrypted: 1\n');
  expect(server.items.get(`${name?.slice(10)}.md`)).not.toContain('photo.txt');
});

test('stays unlocked across reloads only when requested, until disconnecting', async ({ page, server }) => {
  await connect(page, server);
  await unlock(page);
  await page.reload();
  await expect(page.locator('#unlock-dialog')).toBeVisible();
  await unlock(page, true);
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#notes-list')).toContainText('Secret note');
  await expect(page.locator('#unlock-dialog')).toBeHidden();
  await expect(page.locator('#encryption-button')).toHaveText('Lock');

  await page.locator('#disconnect-button').click();
  await expect(page.locator('#connect-button')).toBeVisible();
  await connect(page, server);
  await expect(page.locator('#unlock-dialog')).toBeVisible();
  await expect(page.locator('#notes-list')).not.toContainText('Secret note');
});

test('disables writes when the encryption keys change after unlocking', async ({ page, server }) => {
  await connect(page, server);
  await unlock(page);
  await page.locator('#notes-list').getByRole('button', { name: /Secret note/ }).click();
  await page.locator('#markdown-mode-button').click();
  const before = server.items.get(noteName);
  (server.syncInfo.masterKeys as { updated_time: number }[])[0].updated_time++;
  await page.locator('#note-body').fill('Should not be saved');
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#status-message')).toContainText('Changes are disabled');
  await expect(page.locator('#read-only-warning')).toBeVisible();
  expect(server.items.get(noteName)).toBe(before);
});
