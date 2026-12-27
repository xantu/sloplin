import { expect, test as base } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, MockJoplinServer, noteContent, noteId, openMarkdownNote } from './mock-server';

const test = base.extend<{ server: MockJoplinServer }>({
  server: async ({}, use) => {
    const server = new MockJoplinServer();
    await server.start();
    await use(server);
    await server.close();
  },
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
    await context.close();
    context = await playwright[browserName].launchPersistentContext(profile, { headless: true, baseURL: 'http://127.0.0.1:5173' });
    page = await context.newPage();
    await page.goto('http://127.0.0.1:5173/');
    await expect(page.locator('#workspace')).toBeVisible();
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

test('retains the draft on conflict and requires an explicit save after rebase', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('My draft');
  server.items.set(`${noteId}.md`, noteContent('Remote edit'));
  await page.locator('#save-button').click();
  await expect(page.locator('#conflict-dialog')).toBeVisible();
  await expect(page.locator('#conflict-draft')).toHaveValue(/My draft/);
  await expect(page.locator('#conflict-server')).toHaveValue(/Remote edit/);
  await page.locator('#conflict-rebase').click();
  await expect(page.locator('#editor-status')).toContainText('save manually');
  expect(server.items.get(`${noteId}.md`)).toContain('Remote edit');
  await page.locator('#save-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('My draft');
  expect([...server.items.values()].some(value => value.includes('type_: 13'))).toBe(true);
});

test('a failed write keeps the draft and pauses autosave', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  server.failNextNoteWrite = true;
  await page.locator('#note-body').fill('Unsaved draft');
  await page.locator('#save-button').click();
  await expect(page.locator('#status-message')).toContainText('Simulated write failure');
  await expect(page.locator('#editor-status')).toContainText('save manually');
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
  await expect(page.locator('#note-body')).toHaveValue('Unsaved draft');
  await page.locator('#save-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Unsaved draft');
});

test('a permission error does not discard an otherwise valid session', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  server.forbidNextNoteWrite = true;
  await page.locator('#note-body').fill('Retry this draft');
  await page.locator('#save-button').click();
  await expect(page.locator('#status-message')).toContainText('Uploading content is disabled');
  await page.locator('#save-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Retry this draft');
});

test('does not create revisions when Joplin history is disabled', async ({ page, server }) => {
  server.syncInfo.revisionServiceEnabled = { value: false };
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('Edited text');
  await page.locator('#save-button').click();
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
  await page.locator('#save-button').click();
  await expect(page.locator('#read-only-warning')).toBeVisible();
  await expect(page.locator('#status-message')).toContainText('Changes are disabled');
  expect(server.items.get(`${noteId}.md`)).toContain('Original text');
});

test('restoring history keeps it as an unsaved draft until manual save', async ({ page, server }) => {
  await connect(page, server);
  await openMarkdownNote(page);
  await page.locator('#note-body').fill('Edited text');
  await page.locator('#save-button').click();
  await expect.poll(() => server.items.get(`${noteId}.md`)).toContain('Edited text');
  await page.locator('#editor-actions summary').click();
  await page.locator('#history-button').click();
  await expect(page.locator('#history-preview')).toHaveValue(/Original text/);
  await page.locator('#history-restore').click();
  await expect(page.locator('#note-body')).toHaveValue('Original text');
  await expect(page.locator('#editor-status')).toContainText('save manually');
  await page.waitForTimeout(3500);
  expect(server.items.get(`${noteId}.md`)).toContain('Edited text');
  await page.locator('#save-button').click();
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
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await expect(page.locator('#note-title')).toBeVisible();
  await page.locator('#editor-actions summary').click();
  await expect(page.locator('#history-button')).toBeVisible();
});
