import { expect, test as base } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getItemType, parseNote } from '../../src/joplin-items';
import { connect, MockJoplinServer, noteContent, noteId, openMarkdownNote } from './mock-server';

const test = base.extend<{ server: MockJoplinServer }>({
  server: async ({}, use) => {
    const server = new MockJoplinServer();
    await server.start();
    await use(server);
    await server.close();
  },
});

const secondNoteId = 'cccccccccccccccccccccccccccccccc';
const thirdNoteId = 'dddddddddddddddddddddddddddddddd';
const batchTagId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function addSelectionFixtures(server: MockJoplinServer): void {
  server.items.set(`${noteId}.md`, noteContent('First body', 'Alpha'));
  server.items.set(`${secondNoteId}.md`, noteContent('Second body', 'Bravo').replaceAll(noteId, secondNoteId));
  server.items.set(`${thirdNoteId}.md`, noteContent('Third body', 'Charlie').replaceAll(noteId, thirdNoteId));
  server.items.set(`${batchTagId}.md`, `Example tag\n\nid: ${batchTagId}\nencryption_applied: 0\ntype_: 5`);
}

test('creates a regular note that can be changed into a to-do', async ({ page, server }) => {
  await connect(page, server);
  const create = page.locator('#new-note-button');
  await expect(create).toHaveText('New');
  await expect(page.getByRole('button', { name: 'New to-do' })).toHaveCount(0);
  await create.click();
  await page.locator('#note-title').fill('New task');
  await expect(page.locator('#note-is-todo')).not.toBeChecked();
  await page.locator('#synchronise-button').click();
  const saved = () => [...server.items.values()].find(item => item.startsWith('New task\n\n'));
  await expect.poll(() => saved()).toContain('is_todo: 0');
  await expect(page.locator('#sync-report')).toContainText('Created remote items: 1.');
  await page.locator('#note-is-todo').check();
  await page.locator('#synchronise-button').click();
  await expect.poll(() => saved()).toContain('is_todo: 1');
});

test('toggles search help beside the input while keeping syntax errors visible', async ({ page, server }) => {
  await connect(page, server);
  const input = page.locator('#note-search');
  const helpButton = page.getByRole('button', { name: 'Search help' });
  const help = page.locator('#search-hint');
  const error = page.locator('#search-error');
  await expect(help).toBeHidden();
  await expect(helpButton).toHaveAttribute('aria-expanded', 'false');
  const inputBox = await input.boundingBox();
  const buttonBox = await helpButton.boundingBox();
  if (!inputBox || !buttonBox) throw new Error('Search controls are not visible');
  expect(buttonBox.width).toBe(32);
  expect(buttonBox.x).toBeGreaterThanOrEqual(inputBox.x + inputBox.width);
  expect(buttonBox.y).toBe(inputBox.y);
  await helpButton.focus();
  await page.keyboard.press('Enter');
  await expect(help).toBeVisible();
  await expect(helpButton).toHaveAttribute('aria-expanded', 'true');
  await helpButton.click();
  await expect(help).toBeHidden();
  await input.fill('title:');
  await expect(error).toHaveText('Enter a value for each search term.');
  await expect(error).toBeVisible();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await helpButton.click();
  await expect(help).toBeVisible();
  await expect(error).toBeVisible();
  await input.fill('title:Example');
  await expect(error).toBeHidden();
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(page.locator('#notes-list')).toContainText('Example note');
});

test('selects notes with modifiers, context menu, and touch-friendly checkboxes', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const rows = page.locator('#notes-list .note-row');
  await rows.filter({ hasText: 'Alpha' }).click();
  await expect(page.locator('#note-title')).toHaveValue('Alpha');
  await expect(rows.filter({ hasText: 'Alpha' })).toBeEnabled();
  await expect(page.locator('#selection-toolbar')).toBeHidden();
  const firstRowTop = await rows.first().evaluate(row => row.getBoundingClientRect().top);
  await rows.filter({ hasText: 'Charlie' }).click({ modifiers: ['Shift'] });
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await expect(page.locator('#selection-count')).toHaveText('3 notes selected');
  expect(await rows.first().evaluate(row => row.getBoundingClientRect().top)).toBe(firstRowTop);
  const listBottom = await page.locator('#notes-list').evaluate(list => list.getBoundingClientRect().bottom);
  const toolbarTop = await page.locator('#selection-toolbar').evaluate(toolbar => toolbar.getBoundingClientRect().top);
  expect(toolbarTop).toBe(listBottom);
  await expect(page.locator('#note-title')).toHaveValue('Alpha');
  await rows.filter({ hasText: 'Bravo' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('#selection-count')).toHaveText('2 notes selected');
  await rows.filter({ hasText: 'Alpha' }).click({ button: 'right' });
  await expect(page.locator('#note-context-menu')).toBeVisible();
  await expect(page.locator('#selection-count')).toHaveText('2 notes selected');
  await page.keyboard.press('Escape');
  await expect(page.locator('#note-context-menu')).toBeHidden();
  await rows.filter({ hasText: 'Bravo' }).click({ button: 'right' });
  await expect(page.locator('#selection-count')).toHaveText('1 note selected');
  await expect(page.locator('#selection-toolbar')).toBeHidden();
  await expect(rows.filter({ hasText: 'Bravo' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await rows.filter({ hasText: 'Bravo' }).press('Shift+F10');
  await expect(page.locator('#note-context-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('#select-notes-button').click();
  await page.getByRole('checkbox', { name: 'Select Charlie' }).check();
  await expect(page.locator('#selection-count')).toHaveText('2 notes selected');
  await page.locator('#note-search').fill('Charlie');
  await expect(page.locator('#selection-count')).toHaveText('1 note selected');
});

test('shows padded checkboxes for modifier selections without entering selection mode', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const rows = page.locator('#notes-list .note-row');
  const alpha = rows.filter({ hasText: 'Alpha' });
  const bravo = rows.filter({ hasText: 'Bravo' });
  const alphaCheckbox = page.getByRole('checkbox', { name: 'Select Alpha' });
  const bravoCheckbox = page.getByRole('checkbox', { name: 'Select Bravo' });
  await alpha.click();
  await expect(alphaCheckbox).toHaveCount(0);
  await bravo.click({ modifiers: ['ControlOrMeta'] });
  await expect(alphaCheckbox).toBeChecked();
  await expect(bravoCheckbox).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Select Charlie' })).not.toBeChecked();
  const entryBox = await alpha.locator('..').boundingBox();
  const checkboxBox = await alphaCheckbox.boundingBox();
  const rowBox = await alpha.boundingBox();
  if (!entryBox || !checkboxBox || !rowBox) throw new Error('Selection controls are not visible');
  expect(checkboxBox.x - entryBox.x).toBeGreaterThanOrEqual(8);
  expect(rowBox.x - checkboxBox.x - checkboxBox.width).toBeGreaterThanOrEqual(8);
  await bravoCheckbox.click();
  await expect(alphaCheckbox).toHaveCount(0);
  await bravo.click({ modifiers: ['ControlOrMeta'] });
  await rows.filter({ hasText: 'Charlie' }).click();
  await expect(page.locator('#note-title')).toHaveValue('Charlie');
  await expect(alphaCheckbox).toHaveCount(0);
  await page.locator('#select-notes-button').click();
  await expect(page.getByRole('checkbox', { name: 'Select Charlie' })).toBeChecked();
});

test('Done exits manual and modifier multi-selection', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const alpha = page.locator('#notes-list .note-row').filter({ hasText: 'Alpha' });
  const bravo = page.locator('#notes-list .note-row').filter({ hasText: 'Bravo' });
  const select = page.locator('#select-notes-button');
  const alphaCheckbox = page.getByRole('checkbox', { name: 'Select Alpha' });
  const bravoCheckbox = page.getByRole('checkbox', { name: 'Select Bravo' });
  await alpha.click();
  await select.click();
  await expect(select).toHaveText('Done');
  await bravoCheckbox.check();
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await select.click();
  await expect(select).toHaveText('Select');
  await expect(select).toHaveAttribute('aria-pressed', 'false');
  await expect(alphaCheckbox).toHaveCount(0);
  await expect(page.locator('#selection-toolbar')).toBeHidden();
  await expect(alpha).toHaveAttribute('aria-pressed', 'true');
  await expect(bravo).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#note-title')).toHaveValue('Alpha');

  await bravo.click({ modifiers: ['ControlOrMeta'] });
  await expect(select).toHaveText('Done');
  await expect(select).toHaveAttribute('aria-pressed', 'true');
  await bravoCheckbox.click();
  await expect(select).toHaveText('Select');
  await expect(alphaCheckbox).toHaveCount(0);
  await bravo.click({ modifiers: ['ControlOrMeta'] });
  await select.click();
  await expect(select).toHaveText('Select');
  await expect(alphaCheckbox).toHaveCount(0);
  await expect(page.locator('#selection-toolbar')).toBeHidden();
  await expect(alpha).toHaveAttribute('aria-pressed', 'true');
  await expect(bravo).toHaveAttribute('aria-pressed', 'false');
});

test('reports partial batch move failures without overwriting an unsaved draft', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const rows = page.locator('#notes-list .note-row');
  await rows.filter({ hasText: 'Alpha' }).click();
  await page.locator('#markdown-mode-button').click();
  await page.locator('#note-body').fill('Unsaved draft');
  await rows.filter({ hasText: 'Bravo' }).click({ modifiers: ['ControlOrMeta'] });
  await page.locator('#selection-toolbar [data-note-action="move"]').click();
  await expect(page.locator('#status-message')).toContainText('Save the open note');
  await expect(page.locator('#note-body')).toHaveValue('Unsaved draft');
  await page.locator('#note-body').fill('First body');
  server.failNextNoteWrite = true;
  await page.locator('#selection-toolbar [data-note-action="move"]').click();
  await page.locator('#batch-move-parent').selectOption('000000000000000000000000000000F1');
  await page.locator('#batch-move-form').getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.locator('#status-message')).toContainText('1 succeeded');
  await expect(page.locator('#status-message')).toContainText('1 failed: Alpha');
  expect(server.items.get(`${noteId}.md`)).toContain('parent_id: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  expect(server.items.get(`${secondNoteId}.md`)).toContain('parent_id: 000000000000000000000000000000F1');
});

test('preserves an unrelated draft and refuses to overwrite a remotely changed note', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const rows = page.locator('#notes-list .note-row');
  await rows.filter({ hasText: 'Alpha' }).click();
  await page.locator('#markdown-mode-button').click();
  await page.locator('#note-body').fill('Draft remains here');
  await rows.filter({ hasText: 'Bravo' }).click({ button: 'right' });
  await expect(page.locator('#note-body')).toHaveValue('Draft remains here');
  server.items.set(`${secondNoteId}.md`, noteContent('Changed on server', 'Bravo').replaceAll(noteId, secondNoteId));
  await page.locator('#note-context-menu [data-note-action="move"]').click();
  await page.locator('#batch-move-parent').selectOption('000000000000000000000000000000F1');
  await page.locator('#batch-move-form').getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.locator('#status-message')).toContainText('Note changed on the server');
  expect(server.items.get(`${secondNoteId}.md`)).toContain('Changed on server');
  expect(server.items.get(`${secondNoteId}.md`)).toContain('parent_id: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  await expect(page.locator('#note-body')).toHaveValue('Draft remains here');
});

test('adds and removes tags in batches and trashes and restores selected notes', async ({ page, server }) => {
  addSelectionFixtures(server);
  await connect(page, server);
  const rows = page.locator('#notes-list .note-row');
  await rows.filter({ hasText: 'Alpha' }).click();
  await rows.filter({ hasText: 'Bravo' }).click({ modifiers: ['ControlOrMeta'] });
  await rows.filter({ hasText: 'Alpha' }).click({ button: 'right' });
  await page.locator('#note-context-menu [data-note-action="tags"]').click();
  await page.locator('#batch-tag-options').getByLabel('Example tag').check();
  await page.locator('#batch-tags-form').getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('#status-message')).toContainText('2 succeeded');
  const links = () => [...server.items.values()].filter(item => item.includes(`tag_id: ${batchTagId}`));
  expect(links()).toHaveLength(2);
  await page.locator('#selection-toolbar [data-note-action="tags"]').click();
  await page.locator('#batch-tags-action').selectOption('remove');
  await page.locator('#batch-tag-options').getByLabel('Example tag').check();
  await page.locator('#batch-tags-form').getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => links().length).toBe(0);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#selection-toolbar [data-note-action="trash"]').click();
  await expect(page.locator('#status-message')).toContainText('2 succeeded');
  await expect(rows.filter({ hasText: 'Alpha' })).toHaveCount(0);
  await page.locator('#trash-button').click();
  await page.locator('#select-notes-button').click();
  await page.getByRole('checkbox', { name: 'Select Alpha' }).check();
  await page.getByRole('checkbox', { name: 'Select Bravo' }).check();
  await page.locator('#selection-toolbar [data-note-action="restore"]').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('deleted_time: 0');
  await expect.poll(() => server.items.get(`${secondNoteId}.md`)).toContain('deleted_time: 0');
});

test('a configured server URL is editable unless locked', async ({ page }) => {
  await page.route('**/sloplin-config.txt', route => route.fulfill({ body: 'false\nhttps://joplin.example.com' }));
  await page.goto('/');
  await expect(page.locator('#server-url')).toHaveValue('https://joplin.example.com');
  await expect(page.locator('#server-url-label')).toBeVisible();
  await expect(page.locator('#server-url')).toBeEditable();
  await page.locator('#server-url').fill('https://another.example.com');
  await expect(page.locator('#connect-button')).toBeEnabled();
});

test('a locked server URL is hidden and used for login', async ({ page, server }) => {
  await page.route('**/sloplin-config.txt', route => route.fulfill({ body: `true\n${server.url}` }));
  await page.goto('/');
  const url = page.locator('#server-url');
  await expect(url).toHaveValue(server.url);
  await expect(page.locator('#server-url-label')).toBeHidden();
  await expect(url).toBeHidden();
  await expect(url).not.toBeEditable();
  await url.evaluate(element => { (element as HTMLInputElement).value = 'https://another.example.com'; });
  await page.locator('#email').fill('test@example.com');
  await page.locator('#password').fill('test-password');
  await page.locator('#connect-button').click();
  await expect(page.locator('#workspace')).toBeVisible();
});

test('invalid or unavailable server configuration prevents login', async ({ page }) => {
  await page.route('**/sloplin-config.txt', route => route.fulfill({ body: 'true\n' }));
  await page.goto('/');
  await expect(page.locator('#status-message')).toContainText('requires JOPLIN_SERVER_URL');
  await expect(page.locator('#connect-button')).toBeDisabled();
  await page.unrouteAll();
  await page.route('**/sloplin-config.txt', route => route.fulfill({ status: 503 }));
  await page.reload();
  await expect(page.locator('#status-message')).toContainText('HTTP 503');
  await expect(page.locator('#connect-button')).toBeDisabled();
});

test('rejects an insecure remote preset URL', async ({ page }) => {
  await page.route('**/sloplin-config.txt', route => route.fulfill({ body: 'false\nhttp://joplin.example.com' }));
  await page.goto('/');
  await expect(page.locator('#status-message')).toContainText('Use HTTPS for remote servers');
  await expect(page.locator('#connect-button')).toBeDisabled();
});

test('restores a saved session across pages and clears it on disconnect', async ({ page, context, server }) => {
  await connect(page, server);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sloplin:session') ?? 'null'));
  expect(saved).toEqual({ url: server.url, session: { id: 'test-session', user_id: 'test-user' } });
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  const reopened = await context.newPage();
  await reopened.goto('/');
  await expect(reopened.locator('#workspace')).toBeVisible();
  expect(server.loginCount).toBe(1);
  await reopened.locator('#disconnect-button').click();
  await expect(reopened.locator('#connect-panel')).toBeVisible();
  await reopened.reload();
  await expect(reopened.locator('#connect-panel')).toBeVisible();
  expect(await reopened.evaluate(() => localStorage.getItem('sloplin:session'))).toBeNull();
  expect(server.loginCount).toBe(1);
});

test('does not remember a location by default', async ({ page, server }) => {
  await connect(page, server);
  await page.locator('#settings-button').click();
  await expect(page.locator('#reopen-preference')).toHaveValue('none');
  await page.locator('#settings-close').click();
  await page.getByRole('treeitem', { name: 'Notebook' }).click();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#note-form')).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('sloplin:last-location:')))).toBe(false);
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#notes-heading')).toHaveText('All notes');
  await expect(page.locator('#editor-empty')).toBeVisible();
});

test('reopens the last notebook without opening a note', async ({ page, server }) => {
  await connect(page, server);
  await page.getByRole('treeitem', { name: 'Notebook' }).click();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await page.locator('#settings-button').click();
  await page.locator('#reopen-preference').selectOption('notebook');
  await page.getByRole('button', { name: 'Save settings' }).click();
  const saved = await page.evaluate(() => {
    const key = Object.keys(localStorage).find(item => item.startsWith('sloplin:last-location:'));
    return key ? JSON.parse(localStorage.getItem(key) ?? 'null') : null;
  });
  expect(saved.noteName).toBeNull();
  await page.reload();
  await expect(page.locator('#notes-heading')).toHaveText('Notebook');
  await expect(page.locator('#editor-empty')).toBeVisible();
  await page.locator('#all-notes-button').click();
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#notes-heading')).toHaveText('All notes');
  await expect(page.locator('#editor-empty')).toBeVisible();
});

test('reopens the last note and handles a missing note and disabling the preference', async ({ page, server }) => {
  await connect(page, server);
  await page.getByRole('treeitem', { name: 'Notebook' }).click();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await page.locator('#settings-button').click();
  await page.locator('#reopen-preference').selectOption('note');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.locator('#all-notes-button').click();
  await page.reload();
  await expect(page.locator('#note-title')).toHaveValue('Example note');
  await expect(page.locator('#note-form')).toBeVisible();
  await expect(page.locator('#notes-heading')).toHaveText('Notebook');
  server.items.delete(`${noteId}.md`);
  await page.reload();
  await expect(page.locator('#status-message')).toContainText('previously selected note is no longer available');
  await expect(page.locator('#editor-empty')).toBeVisible();
  await page.locator('#settings-button').click();
  await page.locator('#reopen-preference').selectOption('none');
  await page.getByRole('button', { name: 'Save settings' }).click();
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('sloplin:last-location:')))).toBe(false);
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#notes-heading')).toHaveText('All notes');
  await expect(page.locator('#editor-empty')).toBeVisible();
});

test('keeps remembered locations separate for each server and account', async ({ page, server }) => {
  const otherServer = new MockJoplinServer();
  await otherServer.start();
  try {
    await connect(page, server);
    await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
    await page.locator('#settings-button').click();
    await page.locator('#reopen-preference').selectOption('note');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await page.locator('#disconnect-button').click();
    server.userId = 'another-user';
    await connect(page, server);
    await expect(page.locator('#editor-empty')).toBeVisible();
    await page.locator('#disconnect-button').click();
    await connect(page, otherServer);
    await expect(page.locator('#editor-empty')).toBeVisible();
    await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
    await page.locator('#disconnect-button').click();
    server.userId = 'test-user';
    await connect(page, server);
    await expect(page.locator('#note-form')).toBeVisible();
    await expect(page.locator('#note-title')).toHaveValue('Example note');
    await page.locator('#settings-button').click();
    await page.locator('#reopen-preference').selectOption('none');
    await page.getByRole('button', { name: 'Save settings' }).click();
    expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('sloplin:last-location:')))).toBe(false);
  } finally {
    await otherServer.close();
  }
});

test('reopens a note with its rich-text warning and preserves Markdown when cancelled', async ({ page, server }) => {
  const original = '==highlighted==';
  server.items.set(`${noteId}.md`, noteContent(original));
  await connect(page, server);
  let warnings = 0;
  page.on('dialog', async dialog => { warnings++; await dialog.dismiss(); });
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#note-body')).toBeVisible();
  await page.locator('#settings-button').click();
  await page.locator('#reopen-preference').selectOption('note');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.reload();
  await expect(page.locator('#note-body')).toBeVisible();
  await expect(page.locator('#note-body')).toHaveValue(original);
  await expect.poll(() => warnings).toBe(2);
  expect(parseNote(server.items.get(`${noteId}.md`) ?? '').body).toBe(original);
});

test('reports an invalid saved location without disconnecting', async ({ page, server }) => {
  await connect(page, server);
  await page.locator('#settings-button').click();
  await page.locator('#reopen-preference').selectOption('note');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(item => item.startsWith('sloplin:last-location:'));
    if (!key) throw new Error('Location key was not saved');
    localStorage.setItem(key, '{invalid');
  });
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status-message')).toContainText('Could not restore the last location');
  await expect(page.locator('#editor-empty')).toBeVisible();
});

test('does not show the login form while restoring a saved session', async ({ page, server }) => {
  await connect(page, server);
  let release = () => {};
  let notify = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { notify = resolve; });
  await page.route('**/api/items/root:/info.json:/content', async route => {
    notify();
    await gate;
    await route.continue();
  });
  try {
    await page.reload();
    await started;
    await expect(page.locator('#connection-loading')).toBeVisible();
    await expect(page.locator('#connect-panel')).toBeHidden();
    await expect(page.locator('#workspace')).toBeHidden();
  } finally {
    release();
  }
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#connection-loading')).toBeHidden();
  await expect(page.locator('#connect-panel')).toBeHidden();
});

test('restores the session after restarting the browser', async ({ playwright, browserName, server }) => {
  const profile = await mkdtemp(join(tmpdir(), 'sloplin-browser-'));
  let context = await playwright[browserName].launchPersistentContext(profile, { headless: true, baseURL: 'http://127.0.0.1:5173' });
  try {
    let page = await context.newPage();
    await connect(page, server);
    await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
    await page.locator('#settings-button').click();
    await page.locator('#reopen-preference').selectOption('note');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await context.close();
    context = await playwright[browserName].launchPersistentContext(profile, { headless: true, baseURL: 'http://127.0.0.1:5173' });
    page = await context.newPage();
    await page.goto('http://127.0.0.1:5173/');
    await expect(page.locator('#workspace')).toBeVisible();
    await expect(page.locator('#note-form')).toBeVisible();
    await expect(page.locator('#note-title')).toHaveValue('Example note');
    expect(server.loginCount).toBe(1);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('keeps a saved session for retry after a temporary server failure', async ({ page, server }) => {
  await connect(page, server);
  server.failSync = true;
  await page.reload();
  await expect(page.locator('#status-message')).toContainText('Could not restore the saved session');
  await expect(page.locator('#connect-panel')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('sloplin:session'))).not.toBeNull();
  server.failSync = false;
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  expect(server.loginCount).toBe(1);
});

test('does not restore a saved session for a different locked server', async ({ page, server }) => {
  await connect(page, server);
  await page.route('**/sloplin-config.txt', route => route.fulfill({ body: 'true\nhttps://other.example.com' }));
  await page.reload();
  await expect(page.locator('#status-message')).toContainText('different server');
  await expect(page.locator('#connect-panel')).toBeVisible();
  await expect(page.locator('#server-url-label')).toBeHidden();
  expect(server.loginCount).toBe(1);
});

test('appearance follows the browser unless overridden and persists', async ({ page, server }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await connect(page, server);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(24, 26, 27)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#settings-button').click();
  await expect(page.locator('#theme-preference')).toHaveValue('auto');
  await page.locator('#theme-preference').selectOption('dark');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#settings-button').click();
  await expect(page.locator('#theme-preference')).toHaveValue('dark');
  await page.locator('#theme-preference').selectOption('light');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#settings-button').click();
  await page.locator('#theme-preference').selectOption('auto');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the rich-text warning can be disabled and re-enabled', async ({ page, server }) => {
  server.items.set(`${noteId}.md`, noteContent('==highlighted=='));
  await connect(page, server);
  let warnings = 0;
  page.on('dialog', async dialog => {
    warnings++;
    await dialog.dismiss();
  });
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect.poll(() => warnings).toBe(1);
  await expect(page.locator('#note-body')).toBeVisible();

  await page.locator('#settings-button').click();
  const setting = page.locator('#wysiwyg-warning-setting');
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.locator('#wysiwyg-mode-button').click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(1);

  await page.reload();
  await expect(page.locator('#workspace')).toBeVisible();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(1);
  await page.locator('#settings-button').click();
  await expect(setting).not.toBeChecked();
  await setting.check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.locator('#markdown-mode-button').click();
  await page.locator('#wysiwyg-mode-button').click();
  await expect.poll(() => warnings).toBe(2);
  await expect(page.locator('#note-body')).toBeVisible();
});

test('explicitly saving after the rich-text warning applies the conversion and keeps a revision', async ({ page, server }) => {
  const original = '<span>highlighted</span>\n\n\n\nNext paragraph';
  server.items.set(`${noteId}.md`, noteContent(original));
  await connect(page, server);
  let warnings = 0;
  page.on('dialog', async dialog => { warnings++; await dialog.accept(); });
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(1);
  await page.locator('#markdown-mode-button').click();
  await expect(page.locator('#note-body')).toHaveValue(original);
  await page.locator('#wysiwyg-mode-button').click();
  await expect.poll(() => warnings).toBe(2);
  expect(parseNote(server.items.get(`${noteId}.md`) ?? '').body).toBe(original);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => parseNote(server.items.get(`${noteId}.md`) ?? '').body).not.toBe(original);
  const saved = parseNote(server.items.get(`${noteId}.md`) ?? '').body;
  expect(saved.trimEnd()).not.toBe(original);
  expect([...server.items.values()].some(item => getItemType(item) === 13)).toBe(true);
  await page.locator('#markdown-mode-button').click();
  await expect(page.locator('#note-body')).toHaveValue(saved);
  await page.locator('#wysiwyg-mode-button').click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(3);
});

test('saving in rich-text mode applies the conversion with warnings disabled', async ({ page, server }) => {
  const original = '<span>highlighted</span>\n\n\n\nNext paragraph';
  server.items.set(`${noteId}.md`, noteContent(original));
  await page.addInitScript(() => localStorage.setItem('sloplin:wysiwyg-warning', 'false'));
  await connect(page, server);
  page.on('dialog', dialog => { throw new Error(`Unexpected dialog: ${dialog.message()}`); });
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => parseNote(server.items.get(`${noteId}.md`) ?? '').body).not.toBe(original);
});

test('does not repeat a formatting-only warning after saving the converted Markdown', async ({ page, server }) => {
  const original = 'First paragraph\n\n\n\nSecond paragraph';
  server.items.set(`${noteId}.md`, noteContent(original));
  await connect(page, server);
  let warnings = 0;
  page.on('dialog', async dialog => { warnings++; await dialog.accept(); });
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(1);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => parseNote(server.items.get(`${noteId}.md`) ?? '').body.trimEnd()).not.toBe(original);
  await page.locator('#markdown-mode-button').click();
  await page.locator('#wysiwyg-mode-button').click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  expect(warnings).toBe(1);
});

test('autosaving only a title change keeps the original unedited Markdown', async ({ page, server }) => {
  const original = '<span>highlighted</span>';
  server.items.set(`${noteId}.md`, noteContent(original));
  await connect(page, server);
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#wysiwyg-editor .ProseMirror')).toBeVisible();
  await page.locator('#note-title').fill('Updated title');
  await expect.poll(() => parseNote(server.items.get(`${noteId}.md`) ?? '').title, { timeout: 10_000 }).toBe('Updated title');
  expect(parseNote(server.items.get(`${noteId}.md`) ?? '').body).toBe(original);
});

test('loads paginated items and preserves typing during a slow autosave', async ({ page, server }) => {
  await connect(page, server);
  await expect(page.locator('#notebooks-list')).toContainText('Notebook');
  await openMarkdownNote(page);
  const pending = server.holdNextNoteWrite();
  await page.locator('#note-body').fill('First edit');
  await pending.started;
  await page.locator('#note-body').fill('First edit plus later typing');
  pending.release();
  await expect.poll(() => server.items.get(`${noteId}.md`), { timeout: 10_000 }).toContain('First edit plus later typing');
  await expect(page.locator('#editor-status')).toHaveText('Saved on Joplin Server');
});

test('autosaves after three seconds without listing the library, then reports full sync changes', async ({ page, server }) => {
  server.syncInfo.revisionServiceEnabled = { value: false };
  server.items.set(`${secondNoteId}.md`, noteContent('To remove', 'Old note').replaceAll(noteId, secondNoteId));
  const now = new Date();
  await page.clock.install({ time: now });
  await connect(page, server);
  await openMarkdownNote(page);
  await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  const initialLists = server.listCount;
  await page.locator('#note-body').fill('Browser edit');
  await page.clock.runFor(2999);
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
  await page.clock.runFor(1);
  await expect(page.locator('#editor-status')).toHaveText('Saved on Joplin Server');
  expect(server.items.get(`${noteId}.md`)).toContain('Browser edit');
  expect(server.listCount).toBe(initialLists);

  server.items.set(`${noteId}.md`, noteContent('Remote edit'));
  server.items.set(`${thirdNoteId}.md`, noteContent('New body', 'New remote note').replaceAll(noteId, thirdNoteId));
  server.items.delete(`${secondNoteId}.md`);
  const sync = page.locator('.notebooks-panel').getByRole('button', { name: 'Synchronise' });
  await sync.click();
  const report = page.locator('#sync-report');
  await expect(report).toContainText('Created local items: 1.');
  await expect(report).toContainText('Updated local items: 1.');
  await expect(report).toContainText('Deleted local items: 1.');
  await expect(report).toContainText('Updated remote items: 1.');
  await expect(report).toContainText('Fetched items: 3/3.');
  await expect(report).toContainText('Completed:');
  await expect(page.locator('#note-body')).toHaveValue('Remote edit');
  await expect(page.locator('#notes-list')).toContainText('New remote note');
  await expect(page.locator('#notes-list')).not.toContainText('Old note');
  await sync.click();
  await expect(report).toContainText('No changes.');
});

test('persists the autosave delay and allows disabling it without disabling Synchronise', async ({ page, server }) => {
  const now = new Date();
  await page.clock.install({ time: now });
  await connect(page, server);
  const settings = page.locator('#settings-button');
  const delay = page.locator('#autosave-delay');
  await settings.click();
  await expect(delay).toHaveValue('3');
  await delay.fill('1');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.reload();
  await settings.click();
  await expect(delay).toHaveValue('1');
  await page.locator('#settings-close').click();
  await openMarkdownNote(page);
  await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  await page.locator('#note-body').fill('Short delay');
  await page.clock.runFor(999);
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
  await page.clock.runFor(1);
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Short delay');
  await settings.click();
  await delay.fill('0');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.locator('#note-body').fill('Autosave is off');
  await page.clock.runFor(5000);
  expect(server.items.get(`${noteId}.md`)).toContain('Short delay');
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#sync-report')).toContainText('Completed:');
  expect(server.items.get(`${noteId}.md`)).toContain('Autosave is off');
});

test('hides the last changed timestamp without hiding to-do details', async ({ page, server }) => {
  server.items.set(`${noteId}.md`, noteContent('A task').replace('is_todo: 0', 'is_todo: 1').replace('todo_due: 0', 'todo_due: 1735689600000'));
  await connect(page, server);
  const meta = page.locator('#notes-list .note-row-meta');
  await expect(meta).toHaveText(/^To-do · Due .+ · .+$/);
  const settings = page.locator('#settings-button');
  const timestamp = page.getByLabel('Show last changed timestamp in the note list');
  await settings.click();
  await expect(timestamp).toBeChecked();
  await timestamp.uncheck();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(meta).toHaveText(/^To-do · Due (?!.* · ).+$/);
  await page.reload();
  await expect(meta).toHaveText(/^To-do · Due (?!.* · ).+$/);
  await settings.click();
  await timestamp.check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(meta).toHaveText(/^To-do · Due .+ · .+$/);
});

test('retains the draft on conflict and requires an explicit save after rebase', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('My draft');
  server.items.set(`${noteId}.md`, noteContent('Remote edit'));
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#conflict-dialog')).toBeVisible();
  await expect(page.locator('#conflict-draft')).toHaveValue(/My draft/);
  await expect(page.locator('#conflict-server')).toHaveValue(/Remote edit/);
  await page.locator('#conflict-rebase').click();
  await expect(page.locator('#editor-status')).toContainText('use Synchronise to save');
  expect(server.items.get(`${noteId}.md`)).toContain('Remote edit');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('My draft');
  expect([...server.items.values()].some(value => value.includes('type_: 13'))).toBe(true);
});

test('a failed write keeps the draft and pauses autosave', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  server.failNextNoteWrite = true;
  await page.locator('#note-body').fill('Unsaved draft');
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#status-message')).toContainText('Simulated write failure');
  await expect(page.locator('#editor-status')).toContainText('use Synchronise to save');
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
  await expect(page.locator('#note-body')).toHaveValue('Unsaved draft');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Unsaved draft');
});

test('a permission error does not discard an otherwise valid session', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  server.forbidNextNoteWrite = true;
  await page.locator('#note-body').fill('Retry this draft');
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#status-message')).toContainText('Uploading content is disabled');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Retry this draft');
});

test('does not create revisions when Joplin history is disabled', async ({ page, server }) => {
  server.syncInfo.revisionServiceEnabled = { value: false };
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('Edited text');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Edited text');
  expect([...server.items.values()].some(value => value.includes('type_: 13'))).toBe(false);
});

test('opens a future sync configuration read-only', async ({ page, server }) => {
  server.syncInfo.appMinVersion = '3.7.1';
  await connect(page, server);
  await expect(page.locator('#read-only-warning')).toBeVisible();
  await expect(page.locator('#new-note-button')).toBeDisabled();
});

test('reports repeated pagination cursors rather than hanging', async ({ page, server }) => {
  server.repeatCursor = true;
  await page.goto('/');
  await page.locator('#server-url').fill(server.url);
  await page.locator('#email').fill('test@example.com');
  await page.locator('#password').fill('test-password');
  await page.locator('#connect-button').click();
  await expect(page.locator('#status-message')).toContainText('repeated a pagination cursor');
  await expect(page.locator('#connect-button')).toBeEnabled();
});

test('WYSIWYG checkboxes update Markdown and typing can be undone', async ({ page, server }) => {
  server.items.set(`${noteId}.md`, noteContent('- [ ] Task'));
  await connect(page, server);
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  const editor = page.locator('#wysiwyg-editor .ProseMirror');
  await expect(editor).toBeVisible();
  await editor.getByRole('checkbox').check();
  await page.locator('#markdown-mode-button').click();
  await expect(page.locator('#note-body')).toHaveValue(/- \[x\] Task/);
  await page.locator('#wysiwyg-mode-button').click();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' added');
  await expect(editor).toContainText('Task added');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('added');
  await expect(editor).toContainText('Task');
});

test('disables writes if the sync configuration changes after connecting', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('Protected draft');
  server.syncInfo.appMinVersion = '4.0.0';
  await page.locator('#synchronise-button').click();
  await expect(page.locator('#read-only-warning')).toBeVisible();
  await expect(page.locator('#status-message')).toContainText('Changes are disabled');
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
});

test('restoring history keeps it as an unsaved draft until manual save', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('Edited text');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Edited text');
  await page.locator('#editor-actions summary').click();
  await page.locator('#history-button').click();
  await expect(page.locator('#history-preview')).toHaveValue(/Original text/);
  await page.locator('#history-restore').click();
  await expect(page.locator('#note-body')).toHaveValue('Original text');
  await expect(page.locator('#editor-status')).toContainText('use Synchronise to save');
  await page.waitForTimeout(3500);
  expect(server.items.get(`${noteId}.md`)).toContain('Edited text');
  await page.locator('#synchronise-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Original text');
});

test('mobile panes keep navigation and editor actions usable', async ({ page, server }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await connect(page, server);
  await page.getByRole('button', { name: 'Notebooks', exact: true }).click();
  await expect(page.locator('#new-notebook-button')).toBeVisible();
  const overlaps = await page.locator('#new-notebook-button').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== element;
  });
  expect(overlaps).toBe(false);
  const sync = page.getByRole('button', { name: 'Synchronise', exact: true });
  await expect(sync).toBeInViewport();
  await sync.click();
  await expect(page.locator('#sync-report')).toContainText('Completed:');
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#note-title')).toBeVisible();
  await page.locator('#editor-actions summary').click();
  await expect(page.locator('#history-button')).toBeVisible();
});
