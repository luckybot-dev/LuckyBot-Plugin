import { afterEach, describe, expect, it } from 'vitest';
import * as v from 'valibot';

import type { PluginTool } from '../sdk';
import { createMusicGoClient } from './client';
import { resolveMusicGoConfig } from './config';
import { createRedactor } from './errors';
import { createRoomResolver } from './rooms';
import { createMusicGoTools } from './tools';
import {
  ALICE_ID,
  AGENT_ID,
  OTHER_CHAT,
  OTHER_ROOM,
  TEST_CHAT,
  TEST_ROOM,
  TEST_TOKEN,
  makeEntry,
  makePlayingSnapshot,
  makeSnapshot,
  makeTrack,
  startFakeMusicGo,
  type FakeRoute,
  type FakeServer,
} from './test-utils';
import { MusicGoConfigSchema } from './types';

// Tool results are JSON; tests read them loosely to assert the exact shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const serves: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(serves.splice(0).map(server => server.close()));
});

const meRoute = (body: Record<string, unknown> = {}): FakeRoute => ({
  method: 'GET',
  path: /^\/v1\/me$/,
  handler: () => ({ json: { id: AGENT_ID, kind: 'agent', name: 'LuckyBot', identities: [], ...body } }),
});

const roomRoute = (snapshot: unknown, roomId = TEST_ROOM): FakeRoute => ({
  method: 'GET',
  path: new RegExp(`^/v1/rooms/${roomId}$`),
  handler: () => ({ json: { room: snapshot } }),
});

interface Harness {
  server: FakeServer;
  tools: PluginTool[];
  keys: () => string[];
  run: (name: string, input?: unknown) => Promise<{ content: string; json: Json; requiresFollowUp?: boolean | undefined }>;
}

const makeHarness = async (options: {
  routes: FakeRoute[];
  chatRooms?: Record<string, string>;
  isEnabled?: (chatId: string) => boolean;
  timeoutMs?: number;
  searchSource?: string;
  token?: string;
  env?: Record<string, string | undefined>;
}): Promise<Harness> => {
  const server = await startFakeMusicGo(options.routes);
  serves.push(server);
  const parsed = v.parse(MusicGoConfigSchema, {
    token: options.token ?? TEST_TOKEN,
    server_url: server.baseUrl,
    timeout_ms: options.timeoutMs ?? 1_000,
    search_timeout_ms: options.timeoutMs ?? 1_000,
    chat_rooms: options.chatRooms ?? { [TEST_CHAT]: TEST_ROOM },
    ...(options.searchSource === undefined ? {} : { search_source: options.searchSource }),
  });
  const resolved = resolveMusicGoConfig(parsed, options.env ?? {});
  if (!resolved.ok) throw new Error(resolved.message);
  const config = resolved.value;
  const client = createMusicGoClient({
    serverUrl: config.serverUrl,
    token: config.token,
    timeoutMs: config.timeoutMs,
    searchTimeoutMs: config.searchTimeoutMs,
  });
  const resolver = createRoomResolver({ client, config });

  const generated: string[] = [];
  const tools = createMusicGoTools({
    chatId: TEST_CHAT,
    client,
    resolveRoom: () => resolver.resolve(TEST_CHAT),
    isEnabledForChat: options.isEnabled ?? (() => true),
    redact: createRedactor([config.token]),
    ...(config.searchSource === undefined ? {} : { searchSource: config.searchSource }),
    bindingProvider: config.bindingProvider,
    generateIdempotencyKey: () => {
      const key = `test-idem-${generated.length + 1}`;
      generated.push(key);
      return key;
    },
  });

  return {
    server,
    tools,
    keys: () => generated,
    run: async (name, input = {}) => {
      const tool = tools.find(candidate => candidate.name === name);
      if (tool === undefined) throw new Error(`missing tool ${name}`);
      const result = await tool.execute(input);
      return { ...result, json: JSON.parse(result.content) as Json };
    },
  };
};

describe('musicgo_now_playing', () => {
  it('returns playing, votes and a capped queue from one snapshot request', async () => {
    const h = await makeHarness({
      routes: [meRoute(), roomRoute(makePlayingSnapshot())],
    });
    const result = await h.run('musicgo_now_playing');
    const json = result.json;

    const paths = h.server.requests.map(request => request.path).sort();
    expect(paths).toEqual(['/v1/me', `/v1/rooms/${TEST_ROOM}`]);
    // History must not be fetched, even though the snapshot contains it.
    expect(paths.some(path => path.includes('history') || path.includes('/queue') || path.includes('/playback'))).toBe(false);

    expect(json.room).toEqual({ id: TEST_ROOM, name: 'Test Room', status: 'playing', revision: 7 });
    expect(json.agent).toMatchObject({ user_id: AGENT_ID, name: 'LuckyBot', role: 'member' });
    expect(json.now_playing).toMatchObject({
      entry_id: 'e_playing',
      title: 'Playing Now',
      artist: 'The Artists',
      status: 'playing',
      position_sec: 37.5,
      duration_sec: 210,
      remaining_sec: 172.5,
      requested_by: AGENT_ID,
      queued_by_me: true,
    });
    expect(json.votes).toEqual({ count: 1, threshold: 2 });
    expect(json.queue).toHaveLength(10);
    expect(json.queue_length).toBe(11);
    expect(json.queue_truncated).toBe(true);
    expect(json.queue[0]).toMatchObject({ position: 1, entry_id: 'e_alice_1', queued_by_me: false });
    expect(json.queue[1]).toMatchObject({
      position: 2,
      entry_id: 'e_agent_1',
      queued_by_me: true,
      on_behalf_of: ALICE_ID,
      on_behalf_of_name: 'Alice',
    });
    expect(json.your_pending).toEqual({ count: 1, limit: 2 });

    expect(result.content).not.toContain('History Secret');
    expect(result.content).not.toContain('invite_code');
    expect(result.content).not.toContain('ABCD1234');
    expect(result.content).not.toContain(TEST_TOKEN);
    expect(result.requiresFollowUp).toBe(true);
  });

  it('reports an idle room with no current track', async () => {
    const h = await makeHarness({ routes: [meRoute(), roomRoute(makeSnapshot())] });
    const { json } = await h.run('musicgo_now_playing');
    expect(json.room.status).toBe('idle');
    expect(json.now_playing).toBeNull();
    expect(json.queue).toEqual([]);
    expect(json.queue_length).toBe(0);
    expect(json.queue_truncated).toBeUndefined();
  });
});

describe('musicgo_search', () => {
  const searchRoute = (tracks: unknown[]): FakeRoute => ({
    method: 'GET',
    path: /^\/v1\/tracks\/search$/,
    handler: () => ({ json: { tracks } }),
  });

  it('limits results to five and passes source/query/limit', async () => {
    const tracks = Array.from({ length: 7 }, (_, index) =>
      makeTrack({ source_id: `t${index}`, title: `Title ${index}` }),
    );
    const h = await makeHarness({ routes: [searchRoute(tracks)] });
    const { json } = await h.run('musicgo_search', { query: 'hello world', source: 'fake' });
    expect(json.source).toBe('fake');
    expect(json.query).toBe('hello world');
    expect(json.tracks).toHaveLength(5);
    expect(json.tracks[0]).toMatchObject({ title: 'Title 0', source: 'fake', track_id: 't0' });
    expect(json.note).toMatch(/musicgo_enqueue/);
    const request = h.server.requests[0];
    expect(request?.query.get('q')).toBe('hello world');
    expect(request?.query.get('source')).toBe('fake');
    expect(request?.query.get('limit')).toBe('5');
  });

  it('uses the configured default source', async () => {
    const h = await makeHarness({
      routes: [searchRoute([makeTrack()])],
      searchSource: 'youtube',
    });
    const { json } = await h.run('musicgo_search', { query: 'song' });
    expect(json.source).toBe('youtube');
    expect(h.server.requests[0]?.query.get('source')).toBe('youtube');
  });

  it('asks the server for its first enabled source when none is configured', async () => {
    const h = await makeHarness({
      routes: [
        { method: 'GET', path: /^\/v1\/sources$/, handler: () => ({ json: { sources: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] } }) },
        searchRoute([makeTrack()]),
      ],
    });
    const { json } = await h.run('musicgo_search', { query: 'song' });
    expect(json.source).toBe('one');
    expect(json.available_sources).toEqual(['one', 'two']);
    expect(h.server.requests.at(-1)?.query.get('source')).toBe('one');
  });

  it('says so when the server has no source enabled', async () => {
    const h = await makeHarness({
      routes: [{ method: 'GET', path: /^\/v1\/sources$/, handler: () => ({ json: { sources: [] } }) }],
    });
    const { content } = await h.run('musicgo_search', { query: 'song' });
    expect(content).toMatch(/no music source enabled/);
  });

  it('explains that no results is not proof of absence', async () => {
    const h = await makeHarness({ routes: [searchRoute([])], searchSource: 'youtube' });
    const { json } = await h.run('musicgo_search', { query: 'nothing' });
    expect(json.tracks).toEqual([]);
    expect(json.note).toMatch(/does not prove/);
  });

  it('translates rate limiting with its retry hint', async () => {
    const h = await makeHarness({
      searchSource: 'youtube',
      routes: [
        {
          method: 'GET',
          path: /^\/v1\/tracks\/search$/,
          handler: () => ({
            status: 429,
            json: {
              error: {
                code: 'rate_limited',
                message: '搜索过于频繁，请稍后再试',
                details: { retry_after_seconds: 12 },
              },
            },
          }),
        },
      ],
    });
    const { json } = await h.run('musicgo_search', { query: 'song' });
    expect(json.code).toBe('rate_limited');
    expect(json.retry_after_seconds).toBe(12);
    expect(json.hint).toMatch(/rate limited/);
    expect(json.hint).toContain('12 seconds');
  });

  it('rejects an empty query before any request', async () => {
    const h = await makeHarness({ routes: [] });
    const { json } = await h.run('musicgo_search', { query: '   ' });
    expect(json.error).toMatch(/Give `query`/);
    expect(h.server.requests).toHaveLength(0);
  });
});

describe('musicgo_enqueue', () => {
  const queueRoute = (response: () => { status?: number; json: unknown }): FakeRoute => ({
    method: 'POST',
    path: new RegExp(`^/v1/rooms/${TEST_ROOM}/queue$`),
    handler: () => response(),
  });

  it('queues a direct url with an Idempotency-Key and reports immediate playback', async () => {
    const h = await makeHarness({
      routes: [
        meRoute(),
        queueRoute(() => ({
          json: {
            entry: makeEntry('e_new', AGENT_ID),
            playback: {
              entry_id: 'e_new',
              entry: makeEntry('e_new', AGENT_ID),
              status: 'playing',
              position_sec: 0,
              duration_sec: 200,
            },
          },
        })),
      ],
    });
    const { json } = await h.run('musicgo_enqueue', { url: 'https://example.test/watch/x' });
    expect(json.status).toBe('playing');
    expect(json.entry).toMatchObject({ entry_id: 'e_new', title: 'Song One', duration_sec: 200 });
    expect(json.note).toMatch(/started immediately/);
    const request = h.server.requests[0];
    expect(request?.headers['idempotency-key']).toBe('test-idem-1');
    expect(request?.body).toEqual({ url: 'https://example.test/watch/x' });
    expect(h.keys()).toEqual(['test-idem-1']);
  });

  it('queues by source + track_id with on_behalf_of', async () => {
    const h = await makeHarness({
      routes: [
        queueRoute(() => ({
          json: {
            entry: makeEntry('e_new', AGENT_ID, { on_behalf_of: ALICE_ID }),
            playback: {
              entry_id: 'e_playing',
              entry: makeEntry('e_playing', ALICE_ID),
              status: 'playing',
              position_sec: 10,
              duration_sec: 100,
            },
          },
        })),
      ],
    });
    const { json } = await h.run('musicgo_enqueue', {
      source: 'fake',
      track_id: 'track_one',
      on_behalf_of: ALICE_ID,
    });
    expect(json.status).toBe('queued');
    expect(json.entry.on_behalf_of).toBe(ALICE_ID);
    expect(json.now_playing).toMatchObject({ entry_id: 'e_playing', title: 'Song One' });
    expect(h.server.requests[0]?.body).toEqual({
      source: 'fake',
      track_id: 'track_one',
      on_behalf_of: ALICE_ID,
    });
  });

  it('uses a fresh idempotency key for every call', async () => {
    const h = await makeHarness({
      routes: [queueRoute(() => ({ json: { entry: makeEntry('e_new', AGENT_ID) } }))],
    });
    await h.run('musicgo_enqueue', { url: 'https://example.test/1' });
    await h.run('musicgo_enqueue', { url: 'https://example.test/2' });
    const keys = h.server.requests.map(request => request.headers['idempotency-key']);
    expect(keys).toEqual(['test-idem-1', 'test-idem-2']);
  });

  it.each([
    ['neither a url nor a source pair', {}],
    ['both a url and a source pair', { url: 'https://example.test/x', source: 'fake', track_id: 't1' }],
    ['only a source', { source: 'fake' }],
    ['a malformed on_behalf_of', { url: 'https://example.test/x', on_behalf_of: 'Alice' }],
  ])('rejects %s without a request', async (_label, input) => {
    const h = await makeHarness({ routes: [] });
    const { json } = await h.run('musicgo_enqueue', input);
    expect(json.error).toBeDefined();
    expect(h.server.requests).toHaveLength(0);
  });

  it('explains duplicate_track with the existing entry', async () => {
    const existing = makeEntry('e_existing', ALICE_ID, { track: makeTrack({ title: 'Already Queued' }) });
    const h = await makeHarness({
      routes: [
        queueRoute(() => ({
          status: 409,
          json: {
            error: { code: 'duplicate_track', message: '这首歌已在队列中', details: { existing_entry: existing } },
          },
        })),
      ],
    });
    const { json } = await h.run('musicgo_enqueue', { url: 'https://example.test/x' });
    expect(json.code).toBe('duplicate_track');
    expect(json.existing_entry).toEqual({ entry_id: 'e_existing', title: 'Already Queued', artist: 'The Artists' });
    expect(json.hint).toMatch(/already waiting/);
    expect(json.error).toContain('已在队列中');
  });

  it('explains the agent queue limit', async () => {
    const h = await makeHarness({
      routes: [
        queueRoute(() => ({
          status: 422,
          json: { error: { code: 'queue_limit_exceeded', message: '点歌数量达到上限', details: { limit: 2 } } },
        })),
      ],
    });
    const { json } = await h.run('musicgo_enqueue', { url: 'https://example.test/x' });
    expect(json.code).toBe('queue_limit_exceeded');
    expect(json.limit).toBe(2);
    expect(json.hint).toContain('at most 2 pending songs');
  });

  it('passes through embed and source errors with a useful hint', async () => {
    const h = await makeHarness({
      routes: [
        queueRoute(() => ({
          status: 503,
          json: { error: { code: 'youtube_api_key_missing', message: 'YouTube 音源不可用' } },
        })),
      ],
    });
    const { json } = await h.run('musicgo_enqueue', { url: 'https://youtube.test/x' });
    expect(json.code).toBe('youtube_api_key_missing');
    expect(json.hint).toMatch(/YouTube API key/);
  });
});

describe('musicgo_retract', () => {
  const deleteRoute = (response: { status?: number; json: unknown }): FakeRoute => ({
    method: 'DELETE',
    path: new RegExp(`^/v1/rooms/${TEST_ROOM}/queue/(?<entry>[A-Za-z0-9_-]+)$`),
    handler: () => response,
  });

  it('retracts a pending entry with an idempotency key', async () => {
    const h = await makeHarness({ routes: [deleteRoute({ json: { retracted: 'e_agent_1' } })] });
    const { json } = await h.run('musicgo_retract', { entry_id: 'e_agent_1' });
    expect(json.retracted).toBe('e_agent_1');
    expect(json.note).toMatch(/Removed from the pending queue/);
    const request = h.server.requests[0];
    expect(request?.path).toBe(`/v1/rooms/${TEST_ROOM}/queue/e_agent_1`);
    expect(request?.headers['idempotency-key']).toBe('test-idem-1');
  });

  it('explains a refused retraction of someone else’s entry', async () => {
    const h = await makeHarness({
      routes: [
        deleteRoute({ status: 403, json: { error: { code: 'forbidden', message: '只能撤回自己点的歌' } } }),
      ],
    });
    const { json } = await h.run('musicgo_retract', { entry_id: 'e_alice_1' });
    expect(json.code).toBe('forbidden');
    expect(json.hint).toMatch(/only retract songs it queued itself/);
  });

  it('explains that the playing entry cannot be retracted', async () => {
    const h = await makeHarness({
      routes: [
        deleteRoute({ status: 409, json: { error: { code: 'stale_entry', message: '该条目正在播放' } } }),
      ],
    });
    const { json } = await h.run('musicgo_retract', { entry_id: 'e_playing' });
    expect(json.code).toBe('stale_entry');
    expect(json.hint).toMatch(/may already be playing/);
  });

  it('rejects an invalid entry id without a request', async () => {
    const h = await makeHarness({ routes: [] });
    const { json } = await h.run('musicgo_retract', { entry_id: '../etc/shadow' });
    expect(json.error).toMatch(/not a valid MusicGo entry id/);
    expect(h.server.requests).toHaveLength(0);
  });
});

describe('musicgo_vote_skip', () => {
  const voteRoute = (response: { status?: number; json: unknown }): FakeRoute => ({
    method: 'POST',
    path: new RegExp(`^/v1/rooms/${TEST_ROOM}/playback/vote-skip$`),
    handler: () => response,
  });

  it('states plainly that an agent vote does not count toward the human threshold', async () => {
    const h = await makeHarness({
      routes: [
        voteRoute({
          json: {
            counted: false,
            count: 1,
            threshold: 2,
            skipped: false,
            playback: {
              entry_id: 'e_playing',
              entry: makeEntry('e_playing', ALICE_ID),
              status: 'playing',
              position_sec: 30,
              duration_sec: 100,
            },
          },
        }),
      ],
    });
    const { json } = await h.run('musicgo_vote_skip', { entry_id: 'e_playing' });
    expect(json.submitted).toBe(true);
    expect(json.counted).toBe(false);
    expect(json.human_votes).toEqual({ count: 1, threshold: 2 });
    expect(json.skipped).toBe(false);
    expect(json.note).toMatch(/does NOT count toward the human skip threshold/);
    expect(json.note).toContain('1/2');
    expect(json.note).toMatch(/humans who want to skip must vote/);
    expect(h.server.requests[0]?.body).toEqual({ entry_id: 'e_playing' });
  });

  it('reports a human-style counted vote and an automatic skip', async () => {
    const h = await makeHarness({
      routes: [voteRoute({ json: { counted: true, count: 2, threshold: 2, skipped: true } })],
    });
    const { json } = await h.run('musicgo_vote_skip', { entry_id: 'e_playing' });
    expect(json.counted).toBe(true);
    expect(json.skipped).toBe(true);
    expect(json.note).toMatch(/threshold \(2\/2\) was reached/);
  });

  it('reports a stale entry clearly', async () => {
    const h = await makeHarness({
      routes: [voteRoute({ status: 409, json: { error: { code: 'stale_entry', message: '该条目已不是当前条目' } } })],
    });
    const { json } = await h.run('musicgo_vote_skip', { entry_id: 'e_old' });
    expect(json.code).toBe('stale_entry');
    expect(json.hint).toMatch(/no longer pending or current/);
  });
});

describe('room isolation and gating', () => {
  it('refuses a room id that is not the chat’s own room, without any request', async () => {
    const h = await makeHarness({ routes: [meRoute(), roomRoute(makeSnapshot())] });
    const { json } = await h.run('musicgo_now_playing', { room_id: OTHER_ROOM });
    expect(json.error).toMatch(/room is fixed by this chat/);
    expect(h.server.requests).toHaveLength(0);
  });

  it('accepts the chat’s own room id as a harmless no-op', async () => {
    const h = await makeHarness({ routes: [meRoute(), roomRoute(makeSnapshot())] });
    const { json } = await h.run('musicgo_now_playing', { room_id: TEST_ROOM });
    expect(json.room.id).toBe(TEST_ROOM);
  });

  it('explains an unbound chat and does not call any room endpoint', async () => {
    const h = await makeHarness({
      routes: [{ method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ json: { rooms: [] } }) }],
      chatRooms: {},
    });
    const { json } = await h.run('musicgo_now_playing');
    expect(json.error).toMatch(/not bound to a MusicGo room/);
    expect(h.server.requests.map(request => request.path)).toEqual(['/v1/rooms']);
  });

  it('does nothing when the chat is disabled, even if a tool is called directly', async () => {
    const h = await makeHarness({ routes: [], isEnabled: () => false });
    const { json } = await h.run('musicgo_now_playing');
    expect(json.error).toMatch(/not enabled for this chat/);
    expect(h.server.requests).toHaveLength(0);
  });

  it('does not confuse a binding for another chat with this chat’s room', async () => {
    const h = await makeHarness({
      routes: [
        { method: 'GET', path: /^\/v1\/rooms$/, handler: () => ({ json: { rooms: [{ id: OTHER_ROOM }] } }) },
        {
          method: 'GET',
          path: new RegExp(`^/v1/rooms/${OTHER_ROOM}/bindings$`),
          handler: () => ({ json: { bindings: [{ provider: 'feishu', external_id: OTHER_CHAT }] } }),
        },
      ],
      chatRooms: {},
    });
    const { json } = await h.run('musicgo_now_playing');
    expect(json.error).toMatch(/not bound/);
    expect(h.server.requests.some(request => request.path === `/v1/rooms/${OTHER_ROOM}`)).toBe(false);
  });
});

describe('failure handling', () => {
  it('times out a slow room snapshot without blocking the host', async () => {
    const h = await makeHarness({
      routes: [meRoute(), { method: 'GET', path: new RegExp(`^/v1/rooms/${TEST_ROOM}$`), handler: () => ({ delayMs: 800, json: { room: makeSnapshot() } }) }],
      timeoutMs: 100,
    });
    const started = Date.now();
    const { json } = await h.run('musicgo_now_playing');
    const elapsed = Date.now() - started;
    expect(json.code).toBe('timeout');
    expect(json.error).toMatch(/timed out after 100 ms/);
    expect(elapsed).toBeLessThan(500);
  });

  it('reports an authentication failure without leaking the token', async () => {
    const h = await makeHarness({
      routes: [
        {
          method: 'GET',
          path: /^\/v1\/me$/,
          handler: () => ({
            status: 401,
            json: { error: { code: 'unauthorized', message: `invalid token ${TEST_TOKEN}` } },
          }),
        },
        roomRoute(makeSnapshot()),
      ],
    });
    const { json, content } = await h.run('musicgo_now_playing');
    expect(json.code).toBe('unauthorized');
    expect(json.error).not.toContain(TEST_TOKEN);
    expect(content).not.toContain(TEST_TOKEN);
    expect(json.hint).toMatch(/agent token is missing, invalid or revoked/);
  });

  it('never puts the token in a successful result', async () => {
    const h = await makeHarness({ routes: [meRoute(), roomRoute(makePlayingSnapshot())] });
    const { content } = await h.run('musicgo_now_playing');
    expect(content).not.toContain(TEST_TOKEN);
    expect(content).not.toContain('Bearer');
  });

  it('turns an unreadable response into a clear error', async () => {
    const h = await makeHarness({
      routes: [meRoute(), { method: 'GET', path: new RegExp(`^/v1/rooms/${TEST_ROOM}$`), handler: () => ({ json: { room: null } }) }],
    });
    const { json } = await h.run('musicgo_now_playing');
    expect(json.code).toBe('bad_response');
    expect(json.hint).toMatch(/could not read/);
  });
});

describe('musicgo_edit_queue', () => {
  const batchRoute = (response: { status?: number; json: unknown }): FakeRoute => ({
    method: 'POST',
    path: new RegExp(`^/v1/rooms/${TEST_ROOM}/queue/batch$`),
    handler: () => response,
  });

  it('sends the ops with a key and reports the applied queue with segments', async () => {
    const entry = { ...makeEntry('e_a1', AGENT_ID), set_id: 's_open' };
    const h = await makeHarness({
      routes: [
        meRoute(),
        batchRoute({
          json: {
            applied: true,
            dry_run: false,
            results: [{ index: 0, op: 'add', ok: true, entry }],
            queue: [entry],
            queue_version: 'v2',
          },
        }),
      ],
    });
    const { json } = await h.run('musicgo_edit_queue', {
      ops: [{ op: 'add', source: 'netease', track_id: '123', set: 'open' }],
      if_queue_version: 'v1',
    });
    expect(json.applied).toBe(true);
    expect(json.queue[0]).toMatchObject({ entry_id: 'e_a1', set_id: 's_open', queued_by_me: true });
    expect(json.queue_version).toBe('v2');
    const sent = h.server.requests.find(r => r.path.endsWith('/queue/batch'));
    expect(sent?.body).toEqual({ ops: [{ op: 'add', source: 'netease', track_id: '123', set: 'open' }], if_queue_version: 'v1' });
    expect(sent?.headers['idempotency-key']).toBeDefined();
  });

  it('returns per-op reasons when the server rejects the batch', async () => {
    const h = await makeHarness({
      routes: [
        meRoute(),
        batchRoute({
          status: 422,
          json: {
            error: {
              code: 'batch_rejected',
              message: 'rejected',
              details: {
                applied: false,
                results: [
                  { index: 0, op: 'add', ok: true },
                  { index: 1, op: 'add', ok: false, error: { code: 'queue_limit_exceeded', message: 'limit' } },
                ],
                queue: [],
                queue_version: 'v1',
              },
            },
          },
        }),
      ],
    });
    const { json } = await h.run('musicgo_edit_queue', {
      ops: [
        { op: 'add', url: 'https://example.com/a' },
        { op: 'add', url: 'https://example.com/b' },
      ],
    });
    expect(json.code).toBe('batch_rejected');
    expect(json.results[1].error).toMatch(/queue_limit_exceeded/);
  });

  it('validates ops before any request', async () => {
    const h = await makeHarness({ routes: [] });
    const { json } = await h.run('musicgo_edit_queue', { ops: [{ op: 'add' }] });
    expect(json.error).toMatch(/url or source \+ track_id/);
    expect(h.server.requests).toHaveLength(0);
  });
});
