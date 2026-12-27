import { expect, test as base } from '@playwright/test';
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
