import { describe, expect, it, vi } from 'vitest';

import type { Binding, MusicGoClient, RoomSummary } from './client';
import type { ResolvedMusicGoConfig } from './config';
import { MusicGoError } from './errors';
import { createRoomResolver } from './rooms';
import { OTHER_CHAT, TEST_CHAT, TEST_ROOM } from './test-utils';

const config = (overrides: Partial<ResolvedMusicGoConfig> = {}): ResolvedMusicGoConfig => ({
  serverUrl: 'http://127.0.0.1:8870',
  token: 'mgt_test',
  timeoutMs: 3_000,
  searchTimeoutMs: 5_000,
  chatRooms: {},
  bindingProvider: 'feishu',
  roomCacheTtlMs: 60_000,
  searchSource: 'youtube',
  ...overrides,
});

const summary = (id: string): RoomSummary => ({
  id,
  name: id,
  revision: 1,
  role: 'member',
  kind: 'agent',
  playback_status: 'idle',
  current_entry_id: '',
});

const makeClient = (rooms: string[], bindings: Record<string, Binding[] | Error>) => {
  const listRooms = vi.fn(async () => rooms.map(summary));
  const listBindings = vi.fn(async (roomId: string) => {
    const result = bindings[roomId] ?? [];
    if (result instanceof Error) throw result;
    return result;
  });
  return { client: { listRooms, listBindings } as Pick<MusicGoClient, 'listRooms' | 'listBindings'>, listRooms, listBindings };
};

describe('room resolver', () => {
  it('uses the per-chat room override without any HTTP request', async () => {
    const { client, listRooms } = makeClient([], {});
    const resolver = createRoomResolver({ client, config: config() });
    expect(await resolver.resolve(TEST_CHAT, 'r_override')).toEqual({ roomId: 'r_override', source: 'chat_config' });
    expect(listRooms).not.toHaveBeenCalled();
  });

  it('uses the static chat_rooms map without any HTTP request', async () => {
    const { client, listRooms } = makeClient([], {});
    const resolver = createRoomResolver({ client, config: config({ chatRooms: { [TEST_CHAT]: TEST_ROOM } }) });
    expect(await resolver.resolve(TEST_CHAT)).toEqual({ roomId: TEST_ROOM, source: 'chat_rooms' });
    expect(listRooms).not.toHaveBeenCalled();
  });

  it('falls back to default_room_id without any HTTP request', async () => {
    const { client, listRooms } = makeClient([], {});
    const resolver = createRoomResolver({ client, config: config({ defaultRoomId: 'r_default' }) });
    expect(await resolver.resolve(TEST_CHAT)).toEqual({ roomId: 'r_default', source: 'default_room' });
    expect(listRooms).not.toHaveBeenCalled();
  });

  it('finds the room whose binding names the chat', async () => {
    const { client, listBindings } = makeClient(['r_a', 'r_b'], {
      r_a: [{ provider: 'feishu', external_id: OTHER_CHAT }],
      r_b: [{ provider: 'feishu', external_id: TEST_CHAT }],
    });
    const resolver = createRoomResolver({ client, config: config() });
    expect(await resolver.resolve(TEST_CHAT)).toEqual({ roomId: 'r_b', source: 'binding' });
    expect(listBindings).toHaveBeenCalledTimes(2);
  });

  it('caches a positive binding for the configured TTL', async () => {
    const { client, listRooms, listBindings } = makeClient(['r_b'], {
      r_b: [{ provider: 'feishu', external_id: TEST_CHAT }],
    });
    const resolver = createRoomResolver({ client, config: config() });
    expect((await resolver.resolve(TEST_CHAT))?.roomId).toBe('r_b');
    expect((await resolver.resolve(TEST_CHAT))?.roomId).toBe('r_b');
    expect(listRooms).toHaveBeenCalledTimes(1);
    expect(listBindings).toHaveBeenCalledTimes(1);
  });

  it('re-queries after the TTL expires', async () => {
    let clock = 1_000;
    const { client, listRooms } = makeClient(['r_b'], { r_b: [{ provider: 'feishu', external_id: TEST_CHAT }] });
    const resolver = createRoomResolver({ client, config: config(), now: () => clock });
    await resolver.resolve(TEST_CHAT);
    clock += 60_001;
    await resolver.resolve(TEST_CHAT);
    expect(listRooms).toHaveBeenCalledTimes(2);
  });

  it('caches "not bound" only briefly', async () => {
    let clock = 1_000;
    const { client, listRooms } = makeClient(['r_a'], { r_a: [] });
    const resolver = createRoomResolver({ client, config: config(), now: () => clock });
    expect(await resolver.resolve(TEST_CHAT)).toBeUndefined();
    expect(await resolver.resolve(TEST_CHAT)).toBeUndefined();
    expect(listRooms).toHaveBeenCalledTimes(1);
    clock += 10_001;
    expect(await resolver.resolve(TEST_CHAT)).toBeUndefined();
    expect(listRooms).toHaveBeenCalledTimes(2);
  });

  it('honours a custom binding provider', async () => {
    const { client } = makeClient(['r_b'], {
      r_b: [
        { provider: 'feishu', external_id: TEST_CHAT },
        { provider: 'discord', external_id: TEST_CHAT },
      ],
    });
    const resolver = createRoomResolver({ client, config: config({ bindingProvider: 'discord' }) });
    expect(await resolver.resolve(TEST_CHAT)).toEqual({ roomId: 'r_b', source: 'binding' });
  });

  it('skips rooms whose bindings are forbidden', async () => {
    const { client } = makeClient(['r_a', 'r_b'], {
      r_a: new MusicGoError('forbidden', 'not a member', 403),
      r_b: [{ provider: 'feishu', external_id: TEST_CHAT }],
    });
    const resolver = createRoomResolver({ client, config: config() });
    expect(await resolver.resolve(TEST_CHAT)).toEqual({ roomId: 'r_b', source: 'binding' });
  });

  it('propagates an authentication failure instead of pretending there is no room', async () => {
    const { client } = makeClient(['r_a'], { r_a: new MusicGoError('unauthorized', 'bad token', 401) });
    const resolver = createRoomResolver({ client, config: config() });
    await expect(resolver.resolve(TEST_CHAT)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('caps how many rooms one discovery inspects', async () => {
    const rooms = Array.from({ length: 30 }, (_, index) => `r_${index}`);
    const { client, listBindings } = makeClient(rooms, {});
    const resolver = createRoomResolver({ client, config: config() });
    await resolver.resolve(TEST_CHAT);
    expect(listBindings).toHaveBeenCalledTimes(25);
  });

  it('gives up when the binding lookup outlives one request timeout', async () => {
    let clock = 1_000;
    const rooms = ['r_a', 'r_b', 'r_c', 'r_d', 'r_e'];
    const listRooms = vi.fn(async () => rooms.map(summary));
    const listBindings = vi.fn(async (roomId: string) => {
      clock += 5_000;
      return [{ provider: 'feishu', external_id: OTHER_CHAT } satisfies Binding].filter(
        () => roomId === 'never',
      );
    });
    const resolver = createRoomResolver({
      client: { listRooms, listBindings } as Pick<MusicGoClient, 'listRooms' | 'listBindings'>,
      config: config({ timeoutMs: 3_000 }),
      now: () => clock,
    });
    await expect(resolver.resolve(TEST_CHAT)).rejects.toMatchObject({ code: 'timeout' });
    // The first batch (concurrency 4) is already in flight when the deadline passes.
    expect(listBindings).toHaveBeenCalledTimes(4);
  });

  it('does not cache when the TTL is zero', async () => {
    const { client, listRooms } = makeClient(['r_b'], { r_b: [{ provider: 'feishu', external_id: TEST_CHAT }] });
    const resolver = createRoomResolver({ client, config: config({ roomCacheTtlMs: 0 }) });
    await resolver.resolve(TEST_CHAT);
    await resolver.resolve(TEST_CHAT);
    expect(listRooms).toHaveBeenCalledTimes(2);
  });

  it('clear() forgets cached answers', async () => {
    const { client, listRooms } = makeClient(['r_b'], { r_b: [{ provider: 'feishu', external_id: TEST_CHAT }] });
    const resolver = createRoomResolver({ client, config: config() });
    await resolver.resolve(TEST_CHAT);
    resolver.clear();
    await resolver.resolve(TEST_CHAT);
    expect(listRooms).toHaveBeenCalledTimes(2);
  });
});
