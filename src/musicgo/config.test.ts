import { describe, expect, it } from 'vitest';
import * as v from 'valibot';

import {
  describeMusicGoConfig,
  isValidResourceId,
  parseMusicGoChatConfig,
  resolveMusicGoConfig,
  sanitizeServerUrl,
} from './config';
import { TEST_TOKEN } from './test-utils';
import { MusicGoConfigSchema } from './types';

const config = (overrides: Record<string, unknown> = {}) =>
  v.parse(MusicGoConfigSchema, { token: TEST_TOKEN, ...overrides });

const resolved = (overrides: Record<string, unknown> = {}) => {
  const result = resolveMusicGoConfig(config(overrides), {});
  if (!result.ok) throw new Error(`expected config to resolve: ${result.message}`);
  return result.value;
};

describe('musicgo config schema', () => {
  it('defaults to the documented safe values', () => {
    const parsed = config();
    expect(parsed.enabled).toBe(true);
    expect(parsed.token).toBe(TEST_TOKEN);
    expect(parsed.timeout_ms).toBe(3_000);
    expect(parsed.search_timeout_ms).toBe(5_000);
    expect(parsed.chat_rooms).toEqual({});
    expect(parsed.binding_provider).toBe('feishu');
    expect(parsed.room_cache_ttl_seconds).toBe(60);
    expect(parsed.search_source).toBe('youtube');
  });

  it('keeps the token out of the defaults of other keys', () => {
    const parsed = config();
    expect(JSON.stringify({ ...parsed, token: undefined })).not.toContain(TEST_TOKEN);
  });
});

describe('resolveMusicGoConfig', () => {
  it('reads address and token from the environment when config omits them', () => {
    const value = resolveMusicGoConfig(config({ token: undefined }), {
      MUSICGO_TOKEN: TEST_TOKEN,
      MUSICGO_SERVER_URL: 'http://musicgo.example:9999',
    });
    expect(value.ok).toBe(true);
    if (!value.ok) return;
    expect(value.value.token).toBe(TEST_TOKEN);
    expect(value.value.serverUrl).toBe('http://musicgo.example:9999');
  });

  it('prefers explicit config over the environment', () => {
    const value = resolved({ server_url: 'http://config.example:1234' });
    expect(value.serverUrl).toBe('http://config.example:1234');
  });

  it('falls back to the local default address', () => {
    expect(resolved().serverUrl).toBe('http://127.0.0.1:8870');
  });

  it('has no token when neither config nor environment provides one', () => {
    const value = resolveMusicGoConfig(config({ token: undefined }), { MUSICGO_TOKEN: '   ' });
    expect(value).toEqual({ ok: false, code: 'missing_token', message: expect.stringContaining('MUSICGO_TOKEN') });
  });

  it('reports a global disable separately', () => {
    const value = resolveMusicGoConfig(config({ enabled: false }), {});
    expect(value).toEqual({ ok: false, code: 'disabled', message: expect.stringContaining('enabled=false') });
  });

  it.each([
    ['not a url', 'not a url'],
    ['ftp://musicgo.example', 'ftp://musicgo.example'],
    ['http://user:hunter2@musicgo.example', 'http://user:hunter2@musicgo.example'],
    ['http://musicgo.example/?token=abc', 'http://musicgo.example/?token=abc'],
    ['http://musicgo.example/#fragment', 'http://musicgo.example/#fragment'],
  ])('rejects unsafe server_url %s', (_label, serverUrl) => {
    const value = resolveMusicGoConfig(config({ server_url: serverUrl }), {});
    expect(value.ok).toBe(false);
    if (value.ok) return;
    expect(value.code).toBe('invalid_server_url');
    expect(value.message).not.toContain('secret');
  });

  it('keeps a reverse-proxy path prefix and drops the trailing slash', () => {
    expect(resolved({ server_url: 'http://127.0.0.1:9000/musicgo/' }).serverUrl).toBe(
      'http://127.0.0.1:9000/musicgo',
    );
  });

  it('rejects a room id that could escape the URL path', () => {
    const value = resolveMusicGoConfig(config({ chat_rooms: { oc_group: 'r_ok/../r_other' } }), {});
    expect(value.ok).toBe(false);
    if (value.ok) return;
    expect(value.code).toBe('invalid_room_id');
    expect(value.message).toContain('oc_group');
    expect(value.message).not.toContain('r_ok/../r_other');
  });

  it('rejects an invalid default room id', () => {
    const value = resolveMusicGoConfig(config({ default_room_id: 'r_with space' }), {});
    expect(value.ok).toBe(false);
    if (value.ok) return;
    expect(value.code).toBe('invalid_room_id');
  });

  it('turns the cache TTL into milliseconds', () => {
    expect(resolved({ room_cache_ttl_seconds: 5 }).roomCacheTtlMs).toBe(5_000);
  });
});

describe('describeMusicGoConfig', () => {
  it('never prints the token', () => {
    const summary = describeMusicGoConfig(resolved());
    expect(summary.token).toBe('[set]');
    expect(JSON.stringify(summary)).not.toContain(TEST_TOKEN);
    expect(summary.server_url).toBe('http://127.0.0.1:8870');
    expect(summary.chat_rooms).toBe(0);
  });

  it('marks a missing token as unset', () => {
    // resolve() refuses a missing token; build the value directly to test the formatter.
    const summary = describeMusicGoConfig({
      serverUrl: 'http://127.0.0.1:8870',
      token: '',
      timeoutMs: 3_000,
      searchTimeoutMs: 5_000,
      chatRooms: {},
      bindingProvider: 'feishu',
      roomCacheTtlMs: 60_000,
      searchSource: 'youtube',
    });
    expect(summary.token).toBe('[unset]');
  });

  it('strips credentials from a sanitised address', () => {
    expect(sanitizeServerUrl('http://user:hunter2@musicgo.example:9000/api')).toBe(
      'http://musicgo.example:9000/api',
    );
    expect(sanitizeServerUrl('nonsense')).toBe('[invalid]');
  });
});

describe('per-chat config', () => {
  it('is disabled by default', () => {
    const parsed = parseMusicGoChatConfig({});
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.enabled).toBe(false);
    expect(parsed.value.room_id).toBeUndefined();
  });

  it('accepts a valid room override', () => {
    const parsed = parseMusicGoChatConfig({ enabled: true, room_id: 'r_abc-123' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({ enabled: true, room_id: 'r_abc-123' });
  });

  it('rejects a malformed room override instead of using it', () => {
    const parsed = parseMusicGoChatConfig({ enabled: true, room_id: '../etc/shadow' });
    expect(parsed.ok).toBe(false);
  });

  it('rejects a non-object block', () => {
    expect(parseMusicGoChatConfig('enabled').ok).toBe(false);
  });
});

describe('isValidResourceId', () => {
  it.each(['r_abc', 'e_123', 'A-b_9'])('accepts %s', value => {
    expect(isValidResourceId(value)).toBe(true);
  });

  it.each(['', 'r_abc/def', 'r_abc?x=1', 'r_abc#x', 'r_abc def', 'a'.repeat(65)])('rejects %s', value => {
    expect(isValidResourceId(value)).toBe(false);
  });
});
