import type { PluginLogger } from '../sdk';
import type { MusicGoClient, RoomSummary } from './client';
import { MusicGoError } from './errors';
import type { ResolvedMusicGoConfig } from './config';

export type RoomSource = 'chat_config' | 'chat_rooms' | 'default_room' | 'binding';

export interface RoomResolution {
  roomId: string;
  source: RoomSource;
}

export interface RoomResolver {
  /** Returns the room bound to a chat, or undefined when the chat has no room. */
  resolve(chatId: string, chatRoomId?: string): Promise<RoomResolution | undefined>;
  clear(): void;
}

export interface RoomResolverDeps {
  client: Pick<MusicGoClient, 'listRooms' | 'listBindings'>;
  config: ResolvedMusicGoConfig;
  log?: PluginLogger;
  now?: () => number;
}

interface CacheEntry {
  roomId: string | undefined;
  expiresAt: number;
}

/** Rooms checked in parallel while looking for a chat binding. */
const BINDING_LOOKUP_CONCURRENCY = 4;
/** A "not bound" answer is cached only briefly, so a new binding is picked up soon. */
const NEGATIVE_CACHE_MAX_MS = 10_000;
/** Upper bound on rooms inspected in one discovery, so a huge account cannot stall a tool call. */
const MAX_ROOMS_TO_SCAN = 25;

const mapInBatches = async <T>(
  items: readonly T[],
  batchSize: number,
  visit: (item: T) => Promise<string | undefined>,
  beforeBatch: () => void,
): Promise<string | undefined> => {
  for (let index = 0; index < items.length; index += batchSize) {
    beforeBatch();
    const batch = items.slice(index, index + batchSize);
    const found = (await Promise.all(batch.map(visit))).find(result => result !== undefined);
    if (found !== undefined) return found;
  }
  return undefined;
};

export const createRoomResolver = ({ client, config, log, now = Date.now }: RoomResolverDeps): RoomResolver => {
  const cache = new Map<string, CacheEntry>();

  const cacheKey = (chatId: string): string => `${config.bindingProvider}:${chatId}`;

  const remember = (chatId: string, roomId: string | undefined, ttlMs: number): void => {
    if (ttlMs <= 0) return;
    cache.set(cacheKey(chatId), { roomId, expiresAt: now() + ttlMs });
  };

  const findBoundRoom = async (chatId: string): Promise<string | undefined> => {
    const rooms = await client.listRooms();
    if (rooms.length > MAX_ROOMS_TO_SCAN) {
      log?.withFields({ rooms: rooms.length, scanned: MAX_ROOMS_TO_SCAN }).debug('Only scanning the first rooms for a chat binding');
    }
    // The whole discovery shares one request timeout: a slow server must not turn
    // a single tool call into a long chain of serial lookups.
    const deadline = now() + config.timeoutMs;
    return await mapInBatches(
      rooms.slice(0, MAX_ROOMS_TO_SCAN),
      BINDING_LOOKUP_CONCURRENCY,
      async (room: RoomSummary) => {
        try {
          const bindings = await client.listBindings(room.id);
          return bindings.some(
            binding => binding.provider === config.bindingProvider && binding.external_id === chatId,
          )
            ? room.id
            : undefined;
        } catch (error) {
          // A room the agent cannot inspect (or that vanished) simply cannot match.
          if (error instanceof MusicGoError && (error.status === 403 || error.status === 404)) return undefined;
          throw error;
        }
      },
      () => {
        if (now() > deadline) {
          throw new MusicGoError('timeout', `MusicGo room binding lookup timed out after ${config.timeoutMs} ms`);
        }
      },
    );
  };

  const resolve = async (chatId: string, chatRoomId?: string): Promise<RoomResolution | undefined> => {
    // Explicit configuration always wins; a chat never reaches a room by guessing.
    if (chatRoomId !== undefined) return { roomId: chatRoomId, source: 'chat_config' };
    const staticRoom = config.chatRooms[chatId];
    if (staticRoom !== undefined) return { roomId: staticRoom, source: 'chat_rooms' };
    if (config.defaultRoomId !== undefined) return { roomId: config.defaultRoomId, source: 'default_room' };

    const key = cacheKey(chatId);
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) {
      return cached.roomId === undefined ? undefined : { roomId: cached.roomId, source: 'binding' };
    }

    const roomId = await findBoundRoom(chatId);
    if (roomId !== undefined) {
      remember(chatId, roomId, config.roomCacheTtlMs);
      return { roomId, source: 'binding' };
    }
    remember(chatId, undefined, Math.min(config.roomCacheTtlMs, NEGATIVE_CACHE_MAX_MS));
    log?.withFields({ plugin: 'musicgo' }).debug('No MusicGo room binding found for this chat');
    return undefined;
  };

  return { resolve, clear: () => cache.clear() };
};
