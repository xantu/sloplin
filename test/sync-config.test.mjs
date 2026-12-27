import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSyncConfig, syncConfigSupportsWrites } from '../src/sync-config.ts';

const config = overrides => JSON.stringify({
  version: 3, e2ee: { value: false }, appMinVersion: '3.7.0', ...overrides,
});

test('requires a supported sync format and minimum client version for writes', () => {
  for (const [overrides, writable] of [
    [{}, true],
    [{ appMinVersion: '3.6.10' }, true],
    [{ appMinVersion: '3.7.1' }, false],
    [{ appMinVersion: '4.0.0' }, false],
    [{ appMinVersion: '3.7.0-beta' }, false],
    [{ version: 4 }, false],
    [{ e2ee: { value: true } }, false],
  ]) assert.equal(syncConfigSupportsWrites(parseSyncConfig(config(overrides))), writable);
});

test('honors history settings and rejects malformed sync configuration', () => {
  assert.equal(parseSyncConfig(config({ revisionServiceEnabled: { value: false } })).revisionServiceEnabled, false);
  assert.equal(parseSyncConfig(config({})).revisionServiceEnabled, true);
  assert.throws(() => parseSyncConfig(config({ revisionServiceEnabled: { value: 'false' } })));
  assert.throws(() => parseSyncConfig(config({ appMinVersion: 3 })));
  assert.throws(() => parseSyncConfig('not json'));
});
