import * as v from 'valibot';

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8870';
export const DEFAULT_TIMEOUT_MS = 3_000;
export const DEFAULT_SEARCH_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 30_000;
/** The status tool shows at most this many pending entries (the rest are only counted). */
export const QUEUE_PREVIEW_LIMIT = 10;
/** Search results are capped by the server too (limit <= 25). */
export const SEARCH_RESULT_LIMIT = 5;

const TimeoutSchema = (fallback: number) =>
  v.optional(v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(MAX_TIMEOUT_MS)), fallback);

export const MusicGoConfigSchema = v.object({
  /**
   * `false` makes the host skip the plugin entirely. The real default-off gate is
   * per chat: `chats.<id>.plugins.musicgo.enabled` defaults to false.
   */
  enabled: v.optional(v.boolean(), true),
  /** Deployment address. Falls back to `MUSICGO_SERVER_URL`, then to the local default. */
  server_url: v.optional(v.string()),
  /** Agent token (`mgt_*`). Falls back to `MUSICGO_TOKEN`. Never log or echo it. */
  token: v.optional(v.string()),
  timeout_ms: TimeoutSchema(DEFAULT_TIMEOUT_MS),
  search_timeout_ms: TimeoutSchema(DEFAULT_SEARCH_TIMEOUT_MS),
  /** Static chat -> room map; a chat id is the Feishu `oc_...` id luckybot uses. */
  chat_rooms: v.optional(v.record(v.string(), v.string()), {}),
  /** Room used by chats that have no static mapping and no binding. */
  default_room_id: v.optional(v.string()),
  /** Provider name used in MusicGo room bindings. */
  binding_provider: v.optional(v.string(), 'feishu'),
  /** How long a chat -> room lookup (including "not bound") is cached. */
  room_cache_ttl_seconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(3_600)), 60),
  /**
   * Source used by `musicgo_search` when the model does not pass one.
   * Unset: the first source the server has enabled (`GET /v1/sources`).
   */
  search_source: v.optional(v.pipe(v.string(), v.minLength(1))),
});

export type MusicGoPluginConfig = v.InferOutput<typeof MusicGoConfigSchema>;

/**
 * Per-chat config (`chats.<id>.plugins.musicgo`). The host stores it as a loose
 * object, so we validate it ourselves before binding tools to a chat.
 */
export const MusicGoChatConfigSchema = v.object({
  enabled: v.optional(v.boolean(), false),
  /** Optional static room override for this one chat. */
  room_id: v.optional(v.string()),
});

export type MusicGoChatConfig = v.InferOutput<typeof MusicGoChatConfigSchema>;
