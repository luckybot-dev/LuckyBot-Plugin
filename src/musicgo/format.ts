import type { Entry, Me, PlaybackView, RoomSnapshot, Track } from './client';

const MAX_TEXT = 200;

/** Keeps a track title from swallowing context; 200 characters is far above any real title. */
export const clip = (text: string, max = MAX_TEXT): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const round1 = (value: number): number => Math.round(value * 10) / 10;

export interface TrackSummary {
  title: string;
  artist: string;
  duration_sec: number | null;
  source: string;
  track_id: string;
}

export const formatTrack = (track: Track): TrackSummary => ({
  title: clip(track.title),
  artist: clip(track.artist),
  duration_sec: track.duration_sec,
  source: track.source,
  track_id: track.source_id,
});

export interface EntrySummary extends TrackSummary {
  entry_id: string;
  requested_by: string;
  requested_by_name: string | null;
  on_behalf_of?: string;
  on_behalf_of_name?: string | null;
  queued_by_me: boolean;
  set_id?: string;
}

const namesOf = (snapshot: RoomSnapshot): Map<string, string> =>
  new Map(snapshot.members.map(member => [member.user_id, member.name]));

export const formatEntry = (entry: Entry, meId: string, names: Map<string, string>): EntrySummary => {
  const onBehalfOf = entry.on_behalf_of;
  return {
    entry_id: entry.id,
    ...formatTrack(entry.track),
    requested_by: entry.requested_by,
    requested_by_name: names.get(entry.requested_by) ?? null,
    ...(onBehalfOf === undefined
      ? {}
      : { on_behalf_of: onBehalfOf, on_behalf_of_name: names.get(onBehalfOf) ?? null }),
    queued_by_me: entry.requested_by === meId,
    ...(entry.set_id === undefined ? {} : { set_id: entry.set_id }),
  };
};

const formatPlayback = (
  playback: PlaybackView,
  meId: string,
  names: Map<string, string>,
): Record<string, unknown> | null => {
  if (playback.entry === null) return null;
  const remaining =
    playback.duration_sec === null
      ? undefined
      : Math.max(0, round1(playback.duration_sec - playback.position_sec));
  return {
    status: playback.status,
    ...formatEntry(playback.entry, meId, names),
    position_sec: round1(playback.position_sec),
    duration_sec: playback.duration_sec,
    ...(remaining === undefined ? {} : { remaining_sec: remaining }),
  };
};

export interface RoomStatus {
  room: { id: string; name: string; status: string; revision: number };
  agent: { user_id: string; name: string; role: string | null };
  now_playing: Record<string, unknown> | null;
  votes: { count: number; threshold: number };
  queue: Array<{ position: number } & EntrySummary>;
  queue_length: number;
  queue_truncated?: true;
  your_pending: { count: number; limit: number | null };
  /** Pass to musicgo_edit_queue as if_queue_version. */
  queue_version?: string;
  djs?: Array<{ user_id: string; name: string | null; until: string; max_pending: number }>;
  /** Present when this bot is DJ right now. */
  you_are_dj?: { until: string; max_pending: number };
}

/**
 * One snapshot becomes one compact tool result: current track, vote progress,
 * the first `queueLimit` pending entries and this agent's own pending count.
 * History, invite codes, member lists and bindings never leave the plugin.
 */
export const formatRoomStatus = (
  snapshot: RoomSnapshot,
  me: Me,
  queueLimit: number,
): RoomStatus => {
  const names = namesOf(snapshot);
  const queue = snapshot.queue.slice(0, queueLimit).map((entry, index) => ({
    position: index + 1,
    ...formatEntry(entry, me.id, names),
  }));
  const myPending = snapshot.queue.filter(entry => entry.requested_by === me.id).length;
  const myDJ = snapshot.djs.find(g => g.user_id === me.id);
  const baseLimit = snapshot.settings.max_pending_agent ?? null;
  const limit = myDJ === undefined ? baseLimit : Math.max(baseLimit ?? 0, myDJ.max_pending);
  return {
    room: {
      id: snapshot.id,
      name: snapshot.name,
      status: snapshot.playback.status,
      revision: snapshot.revision,
    },
    agent: {
      user_id: me.id,
      name: me.name,
      role: snapshot.members.find(member => member.user_id === me.id)?.role ?? null,
    },
    now_playing: formatPlayback(snapshot.playback, me.id, names),
    votes: { count: snapshot.votes.count, threshold: snapshot.votes.threshold },
    queue,
    queue_length: snapshot.queue.length,
    ...(snapshot.queue.length > queue.length ? { queue_truncated: true as const } : {}),
    your_pending: { count: myPending, limit },
    ...(snapshot.queue_version === '' ? {} : { queue_version: snapshot.queue_version }),
    ...(snapshot.djs.length === 0
      ? {}
      : { djs: snapshot.djs.map(g => ({ user_id: g.user_id, name: names.get(g.user_id) ?? null, until: g.until, max_pending: g.max_pending })) }),
    ...(myDJ === undefined ? {} : { you_are_dj: { until: myDJ.until, max_pending: myDJ.max_pending } }),
  };
};

/** Small summary of the playback state after a write, used by enqueue and vote results. */
export const formatNowPlayingBrief = (playback: PlaybackView | undefined): Record<string, unknown> | null => {
  if (playback === undefined || playback.entry === null) return null;
  return {
    entry_id: playback.entry.id,
    status: playback.status,
    title: clip(playback.entry.track.title),
    artist: clip(playback.entry.track.artist),
  };
};
