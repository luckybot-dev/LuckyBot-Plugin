import { MusicGoError, createRedactor, describeThrown } from './errors';

// ---- Wire shapes of the MusicGo /v1 API (only what this plugin reads) ----

export interface Me {
  id: string;
  kind: string;
  name: string;
}

export interface Track {
  source: string;
  source_id: string;
  title: string;
  artist: string;
  duration_sec: number | null;
  url: string;
}

export interface Entry {
  id: string;
  track: Track;
  requested_by: string;
  on_behalf_of?: string;
}

export interface PlaybackView {
  entry_id: string | null;
  entry: Entry | null;
  status: 'playing' | 'paused' | 'idle';
  position_sec: number;
  duration_sec: number | null;
}

export interface Member {
  user_id: string;
  name: string;
  kind: string;
  role: string;
}

export interface RoomSnapshot {
  id: string;
  name: string;
  revision: number;
  settings: { max_pending_agent?: number; max_pending_human?: number; vote_ratio?: number };
  members: Member[];
  queue: Entry[];
  playback: PlaybackView;
  votes: { count: number; threshold: number };
}

export interface RoomSummary {
  id: string;
  name: string;
  revision: number;
  role: string;
  kind: string;
  playback_status: string;
  current_entry_id: string;
}

export interface Binding {
  provider: string;
  external_id: string;
}

export interface EnqueueResponse {
  entry: Entry;
  playback?: PlaybackView;
}

export interface VoteSkipResponse {
  counted: boolean;
  count: number;
  threshold: number;
  skipped: boolean;
  playback?: PlaybackView;
}

export interface MusicGoClient {
  getMe(): Promise<Me>;
  listRooms(): Promise<RoomSummary[]>;
  getRoom(roomId: string): Promise<RoomSnapshot>;
  listBindings(roomId: string): Promise<Binding[]>;
  /** Ids of the sources the server has enabled, in server order. */
  listSources(): Promise<string[]>;
  searchTracks(source: string, query: string, limit: number): Promise<Track[]>;
  enqueue(roomId: string, body: Record<string, string>, idempotencyKey: string): Promise<EnqueueResponse>;
  retract(roomId: string, entryId: string, idempotencyKey: string): Promise<string>;
  voteSkip(roomId: string, entryId: string, idempotencyKey: string): Promise<VoteSkipResponse>;
  /** Removes the agent token from arbitrary text. */
  redact(text: string): string;
}

export interface MusicGoClientOptions {
  serverUrl: string;
  token: string;
  timeoutMs: number;
  searchTimeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const ME_CACHE_MS = 10 * 60_000;

// ---- Response parsing ----

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const badResponse = (field: string): MusicGoError =>
  new MusicGoError('bad_response', `MusicGo returned an unexpected response (${field})`);

const asRecord = (value: unknown, field: string): Record<string, unknown> => {
  if (!isRecord(value)) throw badResponse(field);
  return value;
};

const asString = (value: unknown, field: string): string => {
  if (typeof value === 'string') return value;
  throw badResponse(field);
};

const asNumber = (value: unknown, field: string): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw badResponse(field);
};

const asArray = (value: unknown, field: string): unknown[] => {
  if (Array.isArray(value)) return value;
  throw badResponse(field);
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const optionalNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const parseTrack = (value: unknown): Track => {
  const record = asRecord(value, 'track');
  return {
    source: asString(record.source, 'track.source'),
    source_id: asString(record.source_id, 'track.source_id'),
    title: asString(record.title, 'track.title'),
    artist: typeof record.artist === 'string' ? record.artist : '',
    duration_sec: optionalNumber(record.duration_sec),
    url: typeof record.url === 'string' ? record.url : '',
  };
};

const parseEntry = (value: unknown): Entry => {
  const record = asRecord(value, 'entry');
  const onBehalfOf = optionalString(record.on_behalf_of);
  return {
    id: asString(record.id, 'entry.id'),
    track: parseTrack(record.track),
    requested_by: asString(record.requested_by, 'entry.requested_by'),
    ...(onBehalfOf === undefined ? {} : { on_behalf_of: onBehalfOf }),
  };
};

const parsePlayback = (value: unknown): PlaybackView => {
  const record = isRecord(value) ? value : {};
  const status = record.status === 'playing' || record.status === 'paused' ? record.status : 'idle';
  return {
    entry_id: optionalString(record.entry_id) ?? null,
    entry: isRecord(record.entry) ? parseEntry(record.entry) : null,
    status,
    position_sec: optionalNumber(record.position_sec) ?? 0,
    duration_sec: optionalNumber(record.duration_sec),
  };
};

const parseMe = (value: unknown): Me => {
  const record = asRecord(value, 'me');
  return {
    id: asString(record.id, 'me.id'),
    kind: typeof record.kind === 'string' ? record.kind : 'agent',
    name: typeof record.name === 'string' ? record.name : '',
  };
};

const parseRoomSnapshot = (value: unknown): RoomSnapshot => {
  const record = asRecord(value, 'room');
  const settings = isRecord(record.settings) ? record.settings : {};
  const votes = isRecord(record.votes) ? record.votes : {};
  const members = Array.isArray(record.members)
    ? record.members.flatMap(item => {
        if (!isRecord(item) || typeof item.user_id !== 'string') return [];
        return [{
          user_id: item.user_id,
          name: typeof item.name === 'string' ? item.name : '',
          kind: typeof item.kind === 'string' ? item.kind : '',
          role: typeof item.role === 'string' ? item.role : '',
        }];
      })
    : [];
  return {
    id: asString(record.id, 'room.id'),
    name: typeof record.name === 'string' ? record.name : '',
    revision: optionalNumber(record.revision) ?? 0,
    settings: {
      ...(typeof settings.max_pending_agent === 'number' ? { max_pending_agent: settings.max_pending_agent } : {}),
      ...(typeof settings.max_pending_human === 'number' ? { max_pending_human: settings.max_pending_human } : {}),
      ...(typeof settings.vote_ratio === 'number' ? { vote_ratio: settings.vote_ratio } : {}),
    },
    members,
    queue: asArray(record.queue, 'room.queue').map(parseEntry),
    playback: parsePlayback(record.playback),
    votes: {
      count: typeof votes.count === 'number' ? votes.count : 0,
      threshold: typeof votes.threshold === 'number' ? votes.threshold : 1,
    },
  };
};

export const createMusicGoClient = (options: MusicGoClientOptions): MusicGoClient => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const redact = createRedactor([options.token]);

  let meCache: { value: Me; expiresAt: number } | undefined;
  let meInFlight: Promise<Me> | undefined;

  const apiError = (method: string, path: string, status: number, text: string): MusicGoError => {
    let code = `http_${status}`;
    let message = `MusicGo ${method} ${path} returned HTTP ${status}`;
    let details: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
      if (error) {
        if (typeof error.code === 'string' && error.code !== '') code = error.code;
        if (typeof error.message === 'string' && error.message !== '') {
          message = `${error.message} (MusicGo ${method} ${path}, HTTP ${status})`;
        }
        if (isRecord(error.details)) details = error.details;
      }
    } catch {
      // A non-JSON error body is not worth surfacing; keep the generic message.
    }
    return new MusicGoError(code, redact(message), status, details);
  };

  const request = async (
    method: string,
    path: string,
    init: { body?: unknown; timeoutMs?: number; idempotencyKey?: string } = {},
  ): Promise<unknown> => {
    const timeoutMs = init.timeoutMs ?? options.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // The request is short; never keep the host process alive just for it.
    timer.unref();

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${options.token}`,
    };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body);
    }
    if (init.idempotencyKey !== undefined) headers['Idempotency-Key'] = init.idempotencyKey;

    let text: string;
    try {
      const response = await fetchImpl(`${options.serverUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
      text = await response.text();
      if (!response.ok) throw apiError(method, path, response.status, text);
    } catch (error) {
      if (error instanceof MusicGoError) throw error;
      if (timedOut) throw new MusicGoError('timeout', `MusicGo ${method} ${path} timed out after ${timeoutMs} ms`);
      throw new MusicGoError('network', redact(`MusicGo ${method} ${path} failed before a response (${describeThrown(error)})`));
    } finally {
      clearTimeout(timer);
    }

    if (text.trim() === '') return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new MusicGoError('bad_response', `MusicGo ${method} ${path} returned invalid JSON`);
    }
  };

  const getMe = async (): Promise<Me> => {
    const cached = meCache;
    if (cached && cached.expiresAt > now()) return cached.value;
    if (meInFlight) return meInFlight;
    meInFlight = (async () => {
      try {
        const me = parseMe(await request('GET', '/v1/me'));
        meCache = { value: me, expiresAt: now() + ME_CACHE_MS };
        return me;
      } finally {
        meInFlight = undefined;
      }
    })();
    return meInFlight;
  };

  const listRooms = async (): Promise<RoomSummary[]> => {
    const body = asRecord(await request('GET', '/v1/rooms'), 'rooms response');
    return asArray(body.rooms, 'rooms').flatMap(item => {
      if (!isRecord(item) || typeof item.id !== 'string') return [];
      return [{
        id: item.id,
        name: typeof item.name === 'string' ? item.name : '',
        revision: optionalNumber(item.revision) ?? 0,
        role: typeof item.role === 'string' ? item.role : '',
        kind: typeof item.kind === 'string' ? item.kind : '',
        playback_status: typeof item.playback_status === 'string' ? item.playback_status : '',
        current_entry_id: typeof item.current_entry_id === 'string' ? item.current_entry_id : '',
      }];
    });
  };

  const getRoom = async (roomId: string): Promise<RoomSnapshot> => {
    const body = asRecord(await request('GET', `/v1/rooms/${encodeURIComponent(roomId)}`), 'room response');
    return parseRoomSnapshot(body.room);
  };

  const listBindings = async (roomId: string): Promise<Binding[]> => {
    const body = asRecord(
      await request('GET', `/v1/rooms/${encodeURIComponent(roomId)}/bindings`),
      'bindings response',
    );
    return asArray(body.bindings, 'bindings').flatMap(item => {
      if (!isRecord(item) || typeof item.provider !== 'string' || typeof item.external_id !== 'string') return [];
      return [{ provider: item.provider, external_id: item.external_id }];
    });
  };

  const listSources = async (): Promise<string[]> => {
    const body = asRecord(await request('GET', '/v1/sources'), 'sources response');
    return asArray(body.sources, 'sources').flatMap(item =>
      isRecord(item) && typeof item.id === 'string' && item.id !== '' ? [item.id] : [],
    );
  };

  const searchTracks = async (source: string, query: string, limit: number): Promise<Track[]> => {
    const params = new URLSearchParams({ source, q: query, limit: String(limit) });
    const body = asRecord(
      await request('GET', `/v1/tracks/search?${params.toString()}`, { timeoutMs: options.searchTimeoutMs }),
      'search response',
    );
    return asArray(body.tracks, 'tracks').flatMap(item => {
      try {
        return [parseTrack(item)];
      } catch {
        return [];
      }
    });
  };

  const enqueue = async (
    roomId: string,
    body: Record<string, string>,
    idempotencyKey: string,
  ): Promise<EnqueueResponse> => {
    const response = asRecord(
      await request('POST', `/v1/rooms/${encodeURIComponent(roomId)}/queue`, { body, idempotencyKey }),
      'enqueue response',
    );
    const entry = parseEntry(response.entry);
    const playback = isRecord(response.playback) ? parsePlayback(response.playback) : undefined;
    return { entry, ...(playback === undefined ? {} : { playback }) };
  };

  const retract = async (roomId: string, entryId: string, idempotencyKey: string): Promise<string> => {
    const response = asRecord(
      await request('DELETE', `/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`, {
        idempotencyKey,
      }),
      'retract response',
    );
    return typeof response.retracted === 'string' ? response.retracted : entryId;
  };

  const voteSkip = async (
    roomId: string,
    entryId: string,
    idempotencyKey: string,
  ): Promise<VoteSkipResponse> => {
    const response = asRecord(
      await request('POST', `/v1/rooms/${encodeURIComponent(roomId)}/playback/vote-skip`, {
        body: { entry_id: entryId },
        idempotencyKey,
      }),
      'vote response',
    );
    return {
      counted: response.counted === true,
      count: asNumber(response.count, 'vote.count'),
      threshold: asNumber(response.threshold, 'vote.threshold'),
      skipped: response.skipped === true,
      ...(isRecord(response.playback) ? { playback: parsePlayback(response.playback) } : {}),
    };
  };

  return { getMe, listRooms, getRoom, listBindings, listSources, searchTracks, enqueue, retract, voteSkip, redact };
};
