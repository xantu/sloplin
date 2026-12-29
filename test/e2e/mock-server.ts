import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';

export const noteId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const notebookId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const time = '2025-01-01T00:00:00.000Z';

export function noteContent(body: string, title = 'Example note'): string {
  return `${title}\n\n${body}\n\nid: ${noteId}
parent_id: ${notebookId}
created_time: ${time}
updated_time: ${time}
user_created_time: ${time}
user_updated_time: ${time}
is_todo: 0
todo_completed: 0
todo_due: 0
encryption_applied: 0
type_: 1`;
}

export class MockJoplinServer {
  readonly items = new Map<string, string>([
    [`${notebookId}.md`, `Notebook\n\n\n\nid: ${notebookId}\nparent_id:\ncreated_time: ${time}\nupdated_time: ${time}\nencryption_applied: 0\ntype_: 2`],
    [`${noteId}.md`, noteContent('Original text')],
  ]);
  syncInfo: Record<string, unknown> = {
    version: 3, e2ee: { value: false }, appMinVersion: '3.7.0', revisionServiceEnabled: { value: true },
  };
  failNextNoteWrite = false;
  forbidNextNoteWrite = false;
  repeatCursor = false;
  loginCount = 0;
  listCount = 0;
  userId = 'test-user';
  failSync = false;
  url = '';
  private writeGate: Promise<void> | null = null;
  private releaseWrite: (() => void) | null = null;
  private notifyWriteStarted: (() => void) | null = null;
  private server = createServer((request, response) => {
    void this.handle(request, response).catch(error => {
      response.writeHead(500);
      response.end(String(error));
    });
  });

  holdNextNoteWrite(): { started: Promise<void>; release: () => void } {
    const started = new Promise<void>(resolve => { this.notifyWriteStarted = resolve; });
    this.writeGate = new Promise<void>(resolve => { this.releaseWrite = resolve; });
    return { started, release: () => this.releaseWrite?.() };
  }

  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.releaseWrite?.();
    await new Promise<void>((resolve, reject) => {
      this.server.close(error => error ? reject(error) : resolve());
      this.server.closeAllConnections();
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.url);
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-headers', '*');
    response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
    const respond = (status: number, body: string, contentType = 'application/json') => {
      response.writeHead(status, { 'content-type': contentType });
      response.end(body);
    };
    if (request.method === 'OPTIONS') return respond(204, '');
    if (url.pathname === '/api/sessions') {
      this.loginCount++;
      return respond(200, JSON.stringify({ id: 'test-session', user_id: this.userId }));
    }
    if (url.pathname === '/api/items/root:/info.json:/content') {
      if (this.failSync) return respond(503, '{"error":"Server unavailable"}');
      return respond(200, JSON.stringify(this.syncInfo));
    }
    if (url.pathname === '/api/items/root:/:/children') {
      this.listCount++;
      const entries = [...this.items.keys()].sort();
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const names = entries.slice(offset, offset + 1);
      const hasMore = offset + names.length < entries.length;
      return respond(200, JSON.stringify({
        items: names.map(name => ({ id: name, name, updated_time: time })),
        has_more: hasMore,
        ...(hasMore ? { cursor: this.repeatCursor ? '0' : String(offset + names.length) } : {}),
      }));
    }

    const match = url.pathname.match(/^\/api\/items\/root:\/(.+):(?:\/content)?$/);
    if (!match) return respond(404, JSON.stringify({ error: `Unexpected request: ${url.pathname}` }));
    const name = decodeURIComponent(match[1]);
    if (request.method === 'GET') {
      const item = this.items.get(name);
      return item === undefined ? respond(404, '{"error":"Not found"}') : respond(200, item, 'text/plain');
    }
    if (request.method === 'DELETE') {
      this.items.delete(name);
      return respond(200, '{}');
    }
    if (request.method === 'PUT') {
      if (name === `${noteId}.md` && this.forbidNextNoteWrite) {
        this.forbidNextNoteWrite = false;
        return respond(403, '{"error":"Uploading content is disabled"}');
      }
      if (name === `${noteId}.md` && this.failNextNoteWrite) {
        this.failNextNoteWrite = false;
        return respond(503, '{"error":"Simulated write failure"}');
      }
      if (name === `${noteId}.md` && this.writeGate) {
        const gate = this.writeGate;
        this.writeGate = null;
        this.notifyWriteStarted?.();
        await gate;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const content = Buffer.concat(chunks).toString().match(/\r\n\r\n([\s\S]*)\r\n--[^\r\n]+--(?:\r\n)?$/)?.[1];
      if (content === undefined) return respond(400, '{"error":"Invalid multipart upload"}');
      this.items.set(name, content);
      return respond(200, '{}');
    }
    return respond(405, '{"error":"Method not allowed"}');
  }
}

export async function connect(page: Page, server: MockJoplinServer): Promise<void> {
  await page.goto('/');
  await page.locator('#server-url').fill(server.url);
  await page.locator('#email').fill('test@example.com');
  await page.locator('#password').fill('test-password');
  await page.locator('#connect-button').click();
  await page.locator('#workspace').waitFor({ state: 'visible' });
}

export async function openMarkdownNote(page: Page): Promise<void> {
  await page.locator('#notes-list').getByRole('button', { name: /Example note/ }).click();
  await page.locator('#markdown-mode-button').click();
  await page.locator('#note-body').waitFor({ state: 'visible' });
}
