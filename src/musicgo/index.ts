import { CURRENT_SDK_VERSION, definePlugin, type PluginDefinition, type PluginLogger } from '../sdk';
import { createMusicGoClient, type MusicGoClient } from './client';
import {
  describeMusicGoConfig,
  parseMusicGoChatConfig,
  resolveMusicGoConfig,
  type ResolvedMusicGoConfig,
} from './config';
import { createRedactor } from './errors';
import { createRoomResolver, type RoomResolver } from './rooms';
import { createMusicGoTools } from './tools';
import { MusicGoConfigSchema, type MusicGoPluginConfig } from './types';

export { MusicGoConfigSchema, MusicGoChatConfigSchema } from './types';
export type { MusicGoChatConfig, MusicGoPluginConfig } from './types';
export { describeMusicGoConfig, resolveMusicGoConfig, sanitizeServerUrl } from './config';
export type { ResolvedMusicGoConfig } from './config';
export { createMusicGoClient } from './client';
export type { MusicGoClient } from './client';
export { createMusicGoTools } from './tools';
export { createRoomResolver } from './rooms';

/**
 * The hint reaches the primary system prompt only for chats where the plugin is
 * enabled. It states the two rules a model tends to get wrong: the room comes
 * from the chat, and an agent vote does not count toward the human threshold.
 */
export const MUSICGO_PROMPT_HINT =
  '**MusicGo:** This chat can be bound to a MusicGo listening room, where you act as your own agent account. Use `musicgo_now_playing` for what is playing, skip-vote progress and the pending queue (with entry ids); `musicgo_search` when someone names a song instead of pasting a link; `musicgo_enqueue` with a link or source + track_id to queue it (optional `on_behalf_of` only records who asked; the room limits your pending songs, usually 2); `musicgo_retract` to remove a song you queued (never the one playing); `musicgo_vote_skip` to vote on the current track; `musicgo_edit_queue` to add, remove or reorder several of your own songs in one all-or-nothing batch (search several songs at once with `musicgo_search` `queries`). When a room owner or admin makes you DJ (`you_are_dj` in `musicgo_now_playing`), you may queue more and group songs into segments with `set`; nobody else’s request lands inside a segment, and other people’s songs play between segments, so never remove or move their songs. Never pass a room id: the room is fixed by the chat. Your vote is recorded but does not count toward the human skip threshold (only humans count), so never tell people your vote helps skip — ask them to vote. Report the state the tools return; if a tool returns an error, say what it says instead of guessing.';

interface MusicGoState {
  config: ResolvedMusicGoConfig;
  client: MusicGoClient;
  resolver: RoomResolver;
  log: PluginLogger;
  redact: (text: string) => string;
  isEnabledForChat: (chatId: string) => boolean;
}

/**
 * A factory so each test (and each host instance) owns its state and cache.
 * The plugin is inert until `setup` succeeds: no token or a bad URL means no
 * tools at all, and tools are only bound to chats with `enabled: true`.
 */
export const createMusicGoPlugin = (): PluginDefinition<MusicGoPluginConfig> => {
  let state: MusicGoState | undefined;

  return definePlugin<MusicGoPluginConfig>({
    id: 'musicgo',
    sdkVersion: CURRENT_SDK_VERSION,
    configSchema: MusicGoConfigSchema,
    contributes: {
      tools: (chatId: string, chatPluginConfig?: unknown) => {
        const current = state;
        if (current === undefined) return [];

        const chatConfig = parseMusicGoChatConfig(chatPluginConfig);
        if (!chatConfig.ok) {
          current.log.withFields({ chatId }).warn(`plugins.musicgo chat config invalid: ${chatConfig.message}`);
          return [];
        }
        // Mirrors the host gate; a chat never gets MusicGo tools by default.
        if (chatConfig.value.enabled !== true) return [];
        if (!current.isEnabledForChat(chatId)) return [];

        const { client, resolver, redact } = current;
        const roomId = chatConfig.value.room_id;
        return createMusicGoTools({
          chatId,
          client,
          resolveRoom: () => resolver.resolve(chatId, roomId),
          isEnabledForChat: current.isEnabledForChat,
          redact,
          ...(current.config.searchSource === undefined ? {} : { searchSource: current.config.searchSource }),
          bindingProvider: current.config.bindingProvider,
        });
      },
      promptHints: () => (state === undefined ? [] : [{ placement: 'system', text: MUSICGO_PROMPT_HINT }]),
    },
    setup(ctx) {
      const log = ctx.capabilities.log;
      const resolved = resolveMusicGoConfig(ctx.config);
      if (!resolved.ok) {
        if (resolved.code === 'disabled') log.debug(`MusicGo inactive: ${resolved.message}`);
        else log.warn(`MusicGo inactive: ${resolved.message}`);
        state = undefined;
        return;
      }

      const config = resolved.value;
      const client = createMusicGoClient({
        serverUrl: config.serverUrl,
        token: config.token,
        timeoutMs: config.timeoutMs,
        searchTimeoutMs: config.searchTimeoutMs,
      });
      const resolver = createRoomResolver({ client, config, log });
      state = {
        config,
        client,
        resolver,
        log,
        redact: createRedactor([config.token]),
        isEnabledForChat: (chatId: string) =>
          ctx.isEnabledForChat?.(chatId) ?? ctx.capabilities.isEnabledForChat?.(chatId) ?? true,
      };
      // Only the summary is logged; the token is reported as '[set]', never printed.
      log.log('MusicGo plugin ready', describeMusicGoConfig(config));
    },
    stop() {
      state?.resolver.clear();
      state = undefined;
    },
  });
};

export const musicgoPlugin = createMusicGoPlugin();
