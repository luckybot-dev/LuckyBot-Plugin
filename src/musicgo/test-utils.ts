import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { PluginCapabilities, PluginLogger } from '../sdk';

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface FakeResponse {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  delayMs?: number;
}

export interface FakeRoute {
  method: string;
  path: RegExp;
  handler: (request: RecordedRequest, match: RegExpMatchArray) => FakeResponse | Promise<FakeResponse>;
}

export interface FakeServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw === '') return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
};

const send = (response: ServerResponse, spec: FakeResponse): void => {
  if (response.writableEnded || response.destroyed) return;
  const status = spec.status ?? 200;
  const headers: Record<string, string> = { ...(spec.headers ?? {}) };
  let payload: string;
  if (spec.text !== undefined) {
    payload = spec.text;
  } else {
    payload = JSON.stringify(spec.json ?? {});
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json; charset=utf-8';
  }
  response.writeHead(status, headers);
  response.end(payload);
};

/** A tiny route-table HTTP server standing in for a real MusicGo deployment. */
export const startFakeMusicGo = async (routes: FakeRoute[]): Promise<FakeServer> => {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const recorded: RecordedRequest = {
        method: request.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body: await readBody(request),
      };
      requests.push(recorded);

      const route = routes.find(candidate => candidate.method === recorded.method && candidate.path.test(recorded.path));
      if (route === undefined) {
        send(response, {
          status: 404,
          json: { error: { code: 'not_found', message: `fake server: no route for ${recorded.method} ${recorded.path}` } },
        });
        return;
      }
      const match = recorded.path.match(route.path);
      const spec = await route.handler(recorded, match as RegExpMatchArray);
      if (spec.delayMs !== undefined && spec.delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, spec.delayMs));
      }
      send(response, spec);
    })();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
};

// ---- Fixtures ----

export const TEST_TOKEN = 'mgt_test_agent_token_0123456789abcdef';
export const TEST_CHAT = 'oc_test_group';
export const OTHER_CHAT = 'oc_other_group';
export const TEST_ROOM = 'r_test_room';
export const OTHER_ROOM = 'r_other_room';
export const AGENT_ID = 'u_test_agent';
export const ALICE_ID = 'u_alice';

export const makeTrack = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  source: 'fake',
  source_id: 'track_one',
  title: 'Song One',
  artist: 'The Artists',
  duration_sec: 200,
  cover_url: '',
  url: 'https://example.test/watch/track_one',
  capabilities: { background_playback: true },
  ...overrides,
});

export const makeEntry = (
  id: string,
  requestedBy: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  track: makeTrack(),
  requested_by: requestedBy,
  queued_at: '2026-12-02T10:00:00Z',
  ...overrides,
});

export interface SnapshotOverrides {
  id?: string;
  name?: string;
  queue?: Record<string, unknown>[];
  playback?: Record<string, unknown>;
  members?: Record<string, unknown>[];
  votes?: Record<string, unknown>;
  bindings?: Record<string, unknown>[];
  settings?: Record<string, unknown>;
}

export const makeSnapshot = (overrides: SnapshotOverrides = {}): Record<string, unknown> => ({
  id: overrides.id ?? TEST_ROOM,
  name: overrides.name ?? 'Test Room',
  revision: 7,
  created_at: '2026-12-02T09:00:00Z',
  invite_code: 'ABCD1234',
  settings: {
    vote_ratio: 0.5,
    max_pending_human: 5,
    max_pending_agent: 2,
    order_mode: 'fair',
    auto_advance_grace_seconds: 3,
    ...(overrides.settings ?? {}),
  },
  members: overrides.members ?? [
    { user_id: AGENT_ID, kind: 'agent', name: 'LuckyBot', role: 'member', joined_at: '2026-12-02T09:00:00Z' },
    { user_id: ALICE_ID, kind: 'human', name: 'Alice', role: 'owner', joined_at: '2026-12-02T09:00:01Z' },
  ],
  queue: overrides.queue ?? [],
  playback: overrides.playback ?? {
    entry_id: null,
    entry: null,
    status: 'idle',
    position_sec: 0,
    duration_sec: null,
    base_position_sec: 0,
    base_at: null,
    started_at: null,
  },
  votes: overrides.votes ?? { count: 0, threshold: 1, voters: [] },
  online: [ALICE_ID],
  bindings: overrides.bindings ?? [{ provider: 'feishu', external_id: TEST_CHAT }],
  history: [{ entry_id: 'e_hidden_history', track: makeTrack({ title: 'History Secret' }), requested_by: ALICE_ID }],
});

export const makePlayingSnapshot = (): Record<string, unknown> =>
  makeSnapshot({
    queue: [
      makeEntry('e_alice_1', ALICE_ID, { track: makeTrack({ source_id: 'alice_one', title: 'Alice Song' }) }),
      makeEntry('e_agent_1', AGENT_ID, {
        track: makeTrack({ source_id: 'agent_one', title: 'Agent Song' }),
        on_behalf_of: ALICE_ID,
      }),
      ...Array.from({ length: 9 }, (_, index) =>
        makeEntry(`e_extra_${index + 1}`, ALICE_ID, {
          track: makeTrack({ source_id: `extra_${index + 1}`, title: `Extra ${index + 1}` }),
        }),
      ),
    ],
    playback: {
      entry_id: 'e_playing',
      entry: makeEntry('e_playing', AGENT_ID, {
        track: makeTrack({ source_id: 'playing', title: 'Playing Now', duration_sec: 210 }),
      }),
      status: 'playing',
      position_sec: 37.5,
      duration_sec: 210,
      base_position_sec: 30,
      base_at: '2026-12-02T10:00:00Z',
      started_at: '2026-12-02T09:59:30Z',
    },
    votes: { count: 1, threshold: 2, voters: [ALICE_ID] },
  });

// ---- Plugin context fixtures ----

export interface TestLogger extends PluginLogger {
  entries: Array<{ level: string; message: string; fields?: Record<string, unknown> }>;
}

export const makeTestLogger = (): TestLogger => {
  const entries: TestLogger['entries'] = [];
  const logger: TestLogger = {
    entries,
    log: (message, fields) => entries.push({ level: 'log', message, fields }),
    warn: (message, fields) => entries.push({ level: 'warn', message, fields }),
    error: (message, fields) => entries.push({ level: 'error', message, fields }),
    debug: (message, fields) => entries.push({ level: 'debug', message, fields }),
    withFields: () => logger,
    withError: () => logger,
  };
  return logger;
};

export const makeCapabilities = (options: {
  log?: TestLogger;
  isEnabledForChat?: (chatId: string) => boolean;
} = {}): PluginCapabilities => {
  const log = options.log ?? makeTestLogger();
  return {
    callModel: () => Promise.resolve(''),
    ask: () => Promise.resolve({ choice: '' }),
    isEnabledForChat: options.isEnabledForChat,
    http: { route: () => {} },
    chat: { publish: () => {} },
    scene: { enter: () => {}, exit: () => {}, note: () => {} },
    storage: { rootDir: '/tmp/musicgo-test-storage' },
    log,
    media: { send: () => Promise.resolve() },
  } as PluginCapabilities;
};
