import * as v from 'valibot';

import { MusicGoChatConfigSchema, DEFAULT_SERVER_URL, type MusicGoChatConfig, type MusicGoPluginConfig } from './types';

/** Room ids and entry ids are opaque, but never contain path separators. */
const RESOURCE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const isValidResourceId = (value: string): boolean => RESOURCE_ID.test(value);

export interface ResolvedMusicGoConfig {
  serverUrl: string;
  token: string;
  timeoutMs: number;
  searchTimeoutMs: number;
  chatRooms: Record<string, string>;
  defaultRoomId?: string;
  bindingProvider: string;
  roomCacheTtlMs: number;
  searchSource?: string;
}

export type ConfigResolution =
  | { ok: true; value: ResolvedMusicGoConfig }
  | { ok: false; code: 'disabled' | 'missing_token' | 'invalid_server_url' | 'invalid_room_id'; message: string };

/**
 * Normalises the server address. A path prefix is kept (reverse proxies), while
 * credentials, query strings and fragments are rejected so a token can never be
 * smuggled into the base URL or into later error messages.
 */
const normalizeServerUrl = (raw: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
};

/** Safe for logs and config summaries: no credentials, no query, no token. */
export const sanitizeServerUrl = (raw: string): string => {
  try {
    const url = new URL(raw);
    const port = url.port === '' ? '' : `:${url.port}`;
    return `${url.protocol}//${url.hostname}${port}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '[invalid]';
  }
};

export const resolveMusicGoConfig = (
  config: MusicGoPluginConfig,
  env: Record<string, string | undefined> = process.env,
): ConfigResolution => {
  if (config.enabled === false) {
    return { ok: false, code: 'disabled', message: 'MusicGo is disabled by plugins.musicgo.enabled=false' };
  }

  const token = (config.token ?? env.MUSICGO_TOKEN ?? '').trim();
  if (token === '') {
    return {
      ok: false,
      code: 'missing_token',
      message: 'MusicGo agent token is not configured (plugins.musicgo.token or MUSICGO_TOKEN); the plugin stays inactive',
    };
  }

  const rawUrl = (config.server_url ?? env.MUSICGO_SERVER_URL ?? DEFAULT_SERVER_URL).trim();
  const serverUrl = normalizeServerUrl(rawUrl);
  if (serverUrl === undefined) {
    return {
      ok: false,
      code: 'invalid_server_url',
      message: 'plugins.musicgo.server_url must be a plain http(s) URL without credentials, query or fragment',
    };
  }

  for (const [chatId, roomId] of Object.entries(config.chat_rooms ?? {})) {
    if (!isValidResourceId(roomId)) {
      return {
        ok: false,
        code: 'invalid_room_id',
        message: `plugins.musicgo.chat_rooms[${JSON.stringify(chatId)}] is not a valid room id`,
      };
    }
  }
  if (config.default_room_id !== undefined && !isValidResourceId(config.default_room_id)) {
    return { ok: false, code: 'invalid_room_id', message: 'plugins.musicgo.default_room_id is not a valid room id' };
  }

  return {
    ok: true,
    value: {
      serverUrl,
      token,
      timeoutMs: config.timeout_ms ?? 3_000,
      searchTimeoutMs: config.search_timeout_ms ?? 5_000,
      chatRooms: { ...(config.chat_rooms ?? {}) },
      ...(config.default_room_id === undefined ? {} : { defaultRoomId: config.default_room_id }),
      bindingProvider: config.binding_provider ?? 'feishu',
      roomCacheTtlMs: (config.room_cache_ttl_seconds ?? 60) * 1_000,
      ...(config.search_source === undefined ? {} : { searchSource: config.search_source }),
    },
  };
};

/**
 * Config summary for logs and tests. The token is reported as a boolean-ish
 * marker, never as text; it must never be serialised through this path.
 */
export const describeMusicGoConfig = (config: ResolvedMusicGoConfig): Record<string, unknown> => ({
  server_url: sanitizeServerUrl(config.serverUrl),
  token: config.token === '' ? '[unset]' : '[set]',
  timeout_ms: config.timeoutMs,
  search_timeout_ms: config.searchTimeoutMs,
  chat_rooms: Object.keys(config.chatRooms).length,
  default_room_id: config.defaultRoomId === undefined ? null : config.defaultRoomId,
  binding_provider: config.bindingProvider,
  room_cache_ttl_seconds: config.roomCacheTtlMs / 1_000,
  search_source: config.searchSource ?? null,
});

export type ChatConfigResolution =
  | { ok: true; value: MusicGoChatConfig }
  | { ok: false; message: string };

/** Validates a per-chat block; invalid config closes the tools for that chat. */
export const parseMusicGoChatConfig = (raw: unknown): ChatConfigResolution => {
  const parsed = v.safeParse(MusicGoChatConfigSchema, raw ?? {});
  if (!parsed.success) {
    return { ok: false, message: parsed.issues.map(issue => issue.message).join('; ') };
  }
  const roomId = parsed.output.room_id;
  if (roomId !== undefined && !isValidResourceId(roomId)) {
    return { ok: false, message: 'room_id is not a valid MusicGo room id' };
  }
  return { ok: true, value: parsed.output };
};
