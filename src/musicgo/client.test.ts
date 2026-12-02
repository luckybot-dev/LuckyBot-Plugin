import { describe, expect, it } from 'vitest';

import { createMusicGoClient, type MusicGoClientOptions } from './client';
import { MusicGoError } from './errors';
import {
  ALICE_ID,
  AGENT_ID,
  TEST_TOKEN,
  makeEntry,
  startFakeMusicGo,
  type FakeServer,
} from './test-utils';

const clientFor = (server: FakeServer, overrides: Partial<MusicGoClientOptions> = {}) =>
  createMusicGoClient({
    serverUrl: server.baseUrl,
    token: TEST_TOKEN,
    timeoutMs: 500,
    searchTimeoutMs: 500,
    ...overrides,
  });

const roomList = {
  rooms: [
    {
      id: 'r_test',
      name: 'Test Room',
      revision: 3,
      role: 'member',
      kind: 'agent',
      playback_status: 'idle',
      current_entry_id: '',
    },
  ],
};

describe('MusicGo client', () => {
  it('sends the bearer token and parses a room list', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ json: roomList }) },
    ]);
    try {
      const client = clientFor(server);
      const rooms = await client.listRooms();
      expect(rooms).toEqual(roomList.rooms);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    } finally {
      await server.close();
    }
  });

  it('wraps an API error and redacts a token echoed by the server', async () => {
    const server = await startFakeMusicGo([
      {
        method: 'GET',
        path: /^\/v1\/rooms$/,
        handler: () => ({
          status: 401,
          json: { error: { code: 'unauthorized', message: `invalid token ${TEST_TOKEN}` } },
        }),
      },
    ]);
    try {
      const client = clientFor(server);
      const error = await client.listRooms().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(MusicGoError);
      const apiError = error as MusicGoError;
      expect(apiError.code).toBe('unauthorized');
      expect(apiError.status).toBe(401);
      expect(apiError.message).not.toContain(TEST_TOKEN);
      expect(apiError.message).toContain('[redacted]');
      expect(apiError.message).toContain('/v1/rooms');
    } finally {
      await server.close();
    }
  });

  it('keeps a non-JSON error body generic', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ status: 502, text: '<html>bad gateway</html>' }) },
    ]);
    try {
      const error = (await clientFor(server).listRooms().catch((thrown: unknown) => thrown)) as MusicGoError;
      expect(error.code).toBe('http_502');
      expect(error.message).toContain('HTTP 502');
      expect(error.message).not.toContain('bad gateway');
    } finally {
      await server.close();
    }
  });

  it('reports a malformed success body instead of crashing', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ json: { rooms: 'nope' } }) },
    ]);
    try {
      const error = (await clientFor(server).listRooms().catch((thrown: unknown) => thrown)) as MusicGoError;
      expect(error.code).toBe('bad_response');
      expect(error.message).toContain('rooms');
    } finally {
      await server.close();
    }
  });

  it('reports invalid JSON as a bad response', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ text: 'not json' }) },
    ]);
    try {
      const error = (await clientFor(server).listRooms().catch((thrown: unknown) => thrown)) as MusicGoError;
      expect(error.code).toBe('bad_response');
    } finally {
      await server.close();
    }
  });

  it('times out quickly instead of hanging the tool call', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/me$/, handler: () => ({ delayMs: 600, json: { id: AGENT_ID, kind: 'agent' } }) },
    ]);
    try {
      const client = clientFor(server, { timeoutMs: 100 });
      const started = Date.now();
      const error = (await client.getMe().catch((thrown: unknown) => thrown)) as MusicGoError;
      const elapsed = Date.now() - started;
      expect(error.code).toBe('timeout');
      expect(error.message).toContain('timed out after 100 ms');
      expect(error.message).not.toContain(TEST_TOKEN);
      expect(elapsed).toBeLessThan(400);
    } finally {
      await server.close();
    }
  });

  it('reports a refused connection without leaking the token', async () => {
    const server = await startFakeMusicGo([]);
    const { baseUrl } = server;
    await server.close();
    const error = (await clientFor({ ...server, baseUrl }).getMe().catch((thrown: unknown) => thrown)) as MusicGoError;
    expect(['network', 'timeout']).toContain(error.code);
    expect(error.message).not.toContain(TEST_TOKEN);
  });

  it('keeps a reverse-proxy path prefix', async () => {
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/musicgo\/v1\/rooms$/, handler: () => ({ json: { rooms: [] } }) },
    ]);
    try {
      const client = clientFor(server, { serverUrl: `${server.baseUrl}/musicgo` });
      expect(await client.listRooms()).toEqual([]);
      expect(server.requests[0]?.path).toBe('/musicgo/v1/rooms');
    } finally {
      await server.close();
    }
  });

  it('caches the agent identity', async () => {
    const server = await startFakeMusicGo([
      {
        method: 'GET',
        path: /^\/v1\/me$/,
        handler: () => ({ json: { id: AGENT_ID, kind: 'agent', name: 'LuckyBot', identities: [] } }),
      },
    ]);
    try {
      const client = clientFor(server);
      expect((await client.getMe()).id).toBe(AGENT_ID);
      expect((await client.getMe()).name).toBe('LuckyBot');
      expect(server.requests.filter(request => request.path === '/v1/me')).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('encodes search parameters and caps the limit it sends', async () => {
    const server = await startFakeMusicGo([
      {
        method: 'GET',
        path: /^\/v1\/tracks\/search$/,
        handler: () => ({ json: { tracks: [] } }),
      },
    ]);
    try {
      const client = clientFor(server);
      await client.searchTracks('youtube', 'a & b', 5);
      const request = server.requests[0];
      expect(request?.query.get('source')).toBe('youtube');
      expect(request?.query.get('q')).toBe('a & b');
      expect(request?.query.get('limit')).toBe('5');
    } finally {
      await server.close();
    }
  });

  it('sends the idempotency key on queue writes', async () => {
    const entry = makeEntry('e_new', AGENT_ID);
    const server = await startFakeMusicGo([
      {
        method: 'POST',
        path: /^\/v1\/rooms\/r_test\/queue$/,
        handler: () => ({ json: { entry, playback: { entry_id: 'e_new', entry, status: 'playing', position_sec: 0, duration_sec: 200 } } }),
      },
      {
        method: 'DELETE',
        path: /^\/v1\/rooms\/r_test\/queue\/e_new$/,
        handler: () => ({ json: { retracted: 'e_new' } }),
      },
      {
        method: 'POST',
        path: /^\/v1\/rooms\/r_test\/playback\/vote-skip$/,
        handler: () => ({ json: { counted: false, count: 0, threshold: 1, skipped: false } }),
      },
    ]);
    try {
      const client = clientFor(server);
      const enqueued = await client.enqueue('r_test', { url: 'https://example.test/x' }, 'idem-enqueue');
      expect(enqueued.entry.id).toBe('e_new');
      expect(server.requests[0]?.headers['idempotency-key']).toBe('idem-enqueue');
      expect(server.requests[0]?.body).toEqual({ url: 'https://example.test/x' });

      expect(await client.retract('r_test', 'e_new', 'idem-retract')).toBe('e_new');
      expect(server.requests[1]?.headers['idempotency-key']).toBe('idem-retract');

      const vote = await client.voteSkip('r_test', 'e_new', 'idem-vote');
      expect(vote).toEqual({ counted: false, count: 0, threshold: 1, skipped: false });
      expect(server.requests[2]?.headers['idempotency-key']).toBe('idem-vote');
      expect(server.requests[2]?.body).toEqual({ entry_id: 'e_new' });
    } finally {
      await server.close();
    }
  });

  it('rejects an enqueue response without an entry', async () => {
    const server = await startFakeMusicGo([
      { method: 'POST', path: /^\/v1\/rooms\/r_test\/queue$/, handler: () => ({ json: { entry: null } }) },
    ]);
    try {
      const error = (await clientFor(server)
        .enqueue('r_test', { url: 'https://example.test/x' }, 'k')
        .catch((thrown: unknown) => thrown)) as MusicGoError;
      expect(error.code).toBe('bad_response');
    } finally {
      await server.close();
    }
  });

  it('parses a room snapshot and ignores history and invite data', async () => {
    const server = await startFakeMusicGo([
      {
        method: 'GET',
        path: /^\/v1\/rooms\/r_test$/,
        handler: () => ({
          json: {
            room: {
              id: 'r_test',
              name: 'Test Room',
              revision: 4,
              invite_code: 'SHOULD_NOT_SURFACE',
              settings: { max_pending_agent: 2 },
              members: [{ user_id: ALICE_ID, name: 'Alice', kind: 'human', role: 'owner' }],
              queue: [makeEntry('e_1', ALICE_ID)],
              playback: { entry_id: null, entry: null, status: 'idle', position_sec: 0, duration_sec: null },
              votes: { count: 0, threshold: 1, voters: [] },
              history: [{ entry_id: 'e_old' }],
            },
          },
        }),
      },
    ]);
    try {
      const snapshot = await clientFor(server).getRoom('r_test');
      expect(snapshot.id).toBe('r_test');
      expect(snapshot.queue).toHaveLength(1);
      expect(snapshot.queue[0]?.id).toBe('e_1');
      expect(snapshot.settings.max_pending_agent).toBe(2);
      // The wire type intentionally drops everything the tools do not need.
      expect(JSON.stringify(snapshot)).not.toContain('SHOULD_NOT_SURFACE');
      expect(JSON.stringify(snapshot)).not.toContain('e_old');
    } finally {
      await server.close();
    }
  });
});
