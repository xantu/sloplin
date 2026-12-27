# Sloplin

A static TypeScript client that connects directly from the browser to Joplin Server. The container only serves static files; it does not receive credentials, notes, or sync data.

**Beta, not complete Joplin Desktop parity.** Use backups and test your workflow with disposable notes before relying on it for important data. Notes and attachments remain on Joplin Server; there is no application backend or database.

## Run with Docker

```sh
docker build -t sloplin .
docker run -d --name sloplin --restart unless-stopped -p 8080:8080 sloplin
```

Open [http://localhost:8080](http://localhost:8080) and enter your server URL and Joplin account credentials.

## Develop inside Docker

```sh
docker build --target build -t sloplin-build .
docker run --rm -p 5173:5173 \
  -v "$PWD/src:/app/src" -v "$PWD/index.html:/app/index.html" \
  sloplin-build npm run dev
```

Vite serves the app at `http://localhost:5173`. Dependencies and build tools stay inside the container.

## Verification

All dependency installation, testing, and building can run inside Docker. The lockfile is committed and builds use `npm ci`.

```sh
docker build --target build -t sloplin-build .
docker run --rm sloplin-build npm audit --audit-level=high
docker build --target e2e -t sloplin-e2e .
```

The build target runs unit tests and TypeScript checking. The E2E target builds production assets and tests them in Chromium and WebKit against a disposable HTTP server: pagination, slow autosave with continued typing, conflict comparison/rebase, failed and forbidden writes, history settings/restoration, compatibility changes, WYSIWYG interactions, and mobile navigation. It does not contact a real account. GitHub Actions runs these checks and builds the static runtime image.

An isolated manual interoperability check used Joplin Server 3.8.1, PostgreSQL 16, and the official Joplin terminal client 3.7.1: a CLI-created note was read and edited from both Chromium and WebKit, then synchronized back into the CLI. This verifies the basic note round trip, not every desktop feature or destructive operation.

## Deployment and upgrades

- Serve the app over HTTPS for remote use. Plain HTTP connections to Joplin Server are allowed only for loopback addresses.
- The runtime is unprivileged nginx; Node, npm, browsers, and test dependencies are not included in the final image. No volumes are required.
- Keep development and preview servers private. Use the nginx runtime, not Vite, for deployment.
- Configure Joplin Server's CORS allowlist for the exact app origin. Restrict access to the static app if desired at your reverse proxy; the app itself still requires Joplin login.
- Build a new tagged image, verify it, and retain the previous image/container before replacing the running container. Do not remove the old image until the upgrade is confirmed. Browser reloads disconnect the session; save or export unsaved drafts before reloading.
- Back up Joplin Server and its database using your normal server backup procedure. This app is not a backup solution. Close other clients before history or attachment cleanup.

## Features

- Compact notebook, note list, and editor panes.
- Create, rename, and reparent notebooks. Empty notebooks can be moved to Trash, restored, or permanently deleted.
- Create and edit notes, move them between notebooks, and move them to Trash, restore them, or permanently delete them and their history.
- Search the selected notebook (optionally including sub-notebooks) or All notes. Combine terms, quoted phrases, exclusions (`-`), and the `title:`, `body:`, `notebook:`, `tag:`, `is:`, `created:`, and `updated:` fields. For example, `notebook:work tag:meeting is:todo updated:>=2025-01-01`. Status values are `note`, `todo`, `completed`, and `uncompleted`. Dates are UTC in `YYYY-MM-DD` form, with optional `<`, `<=`, `>` or `>=`. Sort by title, last update, or creation time. **Refresh** reloads the server listing.
- Create to-dos, set completion and due time, and filter by note/to-do status. Changes are saved with the note.
- Assign tags on saved notes, filter by tag, and create or rename tags in **Manage tags**. Only unused tags can be deleted. Tag updates are written immediately and may be partially applied if a server request fails; refresh before retrying.
- **Previous note** and **Next note** navigate within the current filtered, sorted note list and protect unsaved edits.
- On narrow screens, switch between full-width Notebooks, Notes, and Editor panes. Less frequent editor actions are under **More**.
- **More → Note history** shows Joplin revisions, including versions created by desktop clients. Restore copies a version's title and body into the editor as an unsaved draft; save explicitly to apply it.
- **Settings** offers optional history retention and reviewed deletion of unused attachments. History cleanup is off by default.
- Attach files to saved notes and save the note to keep the reference. Existing unencrypted attachments can be downloaded, and PNG, JPEG, GIF, WebP, AVIF, and BMP attachments display in WYSIWYG. Images are loaded from authenticated resource files, not by exposing the session token in a URL. Click Joplin note links to navigate to another loaded note. Export the current note as Markdown.
- Rich-text editing by default, with Markdown source available. Rich-text undo groups typing at word boundaries and pauses; paste, cut, drop, and toolbar formatting have separate history boundaries. Ctrl/Cmd+Z undoes and Ctrl/Cmd+Y or Shift+Ctrl/Cmd+Z redoes. History resets when switching editor modes or notes.
- Valid edits autosave after three seconds of inactivity. Ctrl/Cmd+S saves immediately. Unsaved changes prompt before opening another note, creating a new note, or disconnecting; closing/reloading the page also warns. On save failure, autosave pauses until a manual save succeeds.

## Joplin Server requirements

The browser calls Joplin Server's `/api/sessions` and `/api/items` endpoints directly. Add the exact origin from which the app is served to the server's `CORS_ALLOWED_DOMAINS` setting, for example:

```text
CORS_ALLOWED_DOMAINS=https://joplin-web.example.com
```

For local development, use `http://localhost:5173`. Restart Joplin Server after changing its configuration. The server must also permit email/password API login (`API_EMAIL_LOGIN_ENABLED`); SAML/browser-login-only setups are not supported.

## Supported scope and limits

- Login credentials are cleared after sign-in. The session token exists only in page memory and is cleared on disconnect or reload.
- Failed writes preserve the editor draft and stop autosave until a manual save succeeds. Permission errors show the server's explanation without discarding an otherwise valid session.
- Notes save directly to Joplin Server; there is no offline queue or persistent local note cache. Only history retention settings are stored in the browser, separately for each server and user.
- New notes are created in the selected notebook. Only empty notebooks can be moved to Trash or permanently deleted; move or delete their notes and sub-notebooks first. Permanent deletion is not atomic and can leave related items behind if a request fails.
- WYSIWYG mode is the default for editable notes and new notes; Markdown source editing remains available in a native textarea. The Milkdown editor supports GitHub-Flavored Markdown and a toolbar for text styles, links, lists, headings, quotes, dividers, and tables. Web, email, and phone links open in a separate tab or window when clicked. Task-list checkboxes are interactive. The toolbar can remove a selected divider or the table containing the current cursor, and its **Text** action changes a heading back to a paragraph. WYSIWYG editing supports undo/redo with Ctrl/Cmd+Z and Ctrl/Cmd+Y (or Shift+Ctrl/Cmd+Z). The app requests confirmation when it detects unsupported or changed Markdown before entering WYSIWYG, but detection is not exhaustive; rich-text edits can still normalize unsupported Markdown. Switching modes without editing preserves the original source.
- This is a basic editor, not a full Joplin sync client. It does not encrypt or decrypt items. The app requires a valid sync configuration and only enables writes for sync version 3 with E2EE disabled and a required minimum Joplin client version no higher than 3.7.0; it rechecks before write operations. This version gate does not imply full feature compatibility. Encrypted or locked notes cannot be opened or edited, and encrypted attachments cannot be opened. Test with disposable notes first.
- Attachments are limited to 50 MiB. Saving an attachment uploads its metadata and bytes immediately; discarding the note change or a failed insertion can leave an unreferenced resource on the server. Attachment uploads in shared notebooks are not supported. Markdown export does not bundle attachments.
- Before modifying a saved note, the app checks whether its server content changed since loading and refuses a conflicting write. The comparison dialog keeps the draft; choosing the server as its base requires an explicit save to replace the server's title and body. These checks are not atomic locks: another client can still write between the check and save. Test with disposable notes first.
- When Joplin's note history is enabled, before saving edits to an existing note the app stores its previous version as a standalone Joplin revision on the server, at most once per ten minutes per note in the current session. A conflict rebase captures the server version before the next save. If Joplin's history setting is disabled, no snapshot is created. A failed save can leave an additional revision. History restoration preserves the current note's notebook, tags, and other metadata, and pauses autosave until an explicit save. Missing, damaged, encrypted, or locked revision chains cannot be restored.
- Optional history retention runs in this browser while the app is open. It preserves the newest revision per note, rebases retained descendants before deleting old revisions, and skips chains containing encrypted or locked revisions. It is not coordinated with other clients: **close other Joplin clients during cleanup**, back up important data first, and note that another client writing between checks could still create a race. Desktop Joplin may also clean up history using its own settings.
- Attachment review considers only unshared resources at least seven days old, checks current items and reconstructed history, and requires explicit selection and confirmation. It refuses to run with unsaved edits, encrypted or locked items, or unreadable history. Close other Joplin clients during cleanup: reference checks and deletion are not atomic, and other unsynced or concurrent changes cannot be seen. Failed cleanup can leave metadata or bytes behind.
- Desktop feature parity is not complete. Plugins, advanced search, shared-notebook attachment uploads, and attachment-aware export remain unimplemented. Offline synchronization and end-to-end encryption are out of scope.
- Refresh currently downloads all Markdown sync items in batches of 16; very large libraries are not performance-qualified. Multi-client writes remain optimistic fetch-and-compare followed by an unconditional PUT, not atomic compare-and-swap. Joplin sync locks do not make these writes atomic.
