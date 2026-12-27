import test from 'node:test';
import assert from 'node:assert/strict';
import { richTextMayChangeMarkdown } from '../src/markdown-risk.ts';

test('requires confirmation for unsupported constructs even if initially round-tripped', () => {
  for (const text of ['<iframe src="x"></iframe>', '[^1]: footnote', '$x^2$', '```mermaid\nx\n```', '==mark==']) {
    assert.equal(richTextMayChangeMarkdown(text, `${text}\n`), true, text);
  }
  assert.equal(richTextMayChangeMarkdown('Hello', 'Hello\n'), false);
  assert.equal(richTextMayChangeMarkdown('- item', '* item\n'), true);
});
