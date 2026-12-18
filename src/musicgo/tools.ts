import { randomUUID } from 'node:crypto';

import * as v from 'valibot';

import type { PluginTool, PluginToolResult } from '../sdk';
import type { Entry, MusicGoClient } from './client';
import { isValidResourceId } from './config';
import { MusicGoError } from './errors';
import { clip, formatNowPlayingBrief, formatRoomStatus, formatTrack } from './format';
import type { RoomResolution } from './rooms';
import { QUEUE_PREVIEW_LIMIT, SEARCH_RESULT_LIMIT } from './types';

const USER_ID = /^u_[A-Za-z0-9_-]{1,64}$/;
const SOURCE_NAME = /^[A-Za-z0-9_-]{1,32}$/;

const unboundMessage = (provider: string): string =>
  `This chat is not bound to a MusicGo room. A room owner or admin must bind this chat to the room in MusicGo (provider "${provider}", external id = this chat id), or the deployment can map it under plugins.musicgo.chat_rooms. Until then no room action is possible.`;

/** A tool-level problem that should be reported to the model as-is. */
class ToolFailure extends Error {}

const INVALID_INPUT = 'Invalid input: ';

const parseInput = <T>(schema: v.GenericSchema<unknown, T>, input: unknown): T => {
  const parsed = v.safeParse(schema, input ?? {});
  if (!parsed.success) {
    throw new ToolFailure(`${INVALID_INPUT}${parsed.issues.map(issue => issue.message).join('; ')}`);
  }
  return parsed.output;
};

const RoomHintSchema = v.optional(v.string());
const EntryInputSchema = v.object({
  entry_id: v.pipe(v.string(), v.minLength(1)),
  // Not advertised in the JSON schema: a chat may only act on its own room.
  room_id: RoomHintSchema,
});
const StatusInputSchema = v.object({ room_id: RoomHintSchema });
const SearchInputSchema = v.object({
  query: v.optional(v.string()),
  queries: v.optional(v.array(v.string())),
  source: v.optional(v.string()),
});
const MAX_QUERIES = 10;
const MAX_BATCH_OPS = 50;
const EditOpSchema = v.object({
  op: v.picklist(['add', 'remove', 'reorder', 'move']),
  url: v.optional(v.string()),
  source: v.optional(v.string()),
  track_id: v.optional(v.string()),
  on_behalf_of: v.optional(v.string()),
  set: v.optional(v.string()),
  entry_id: v.optional(v.string()),
  entry_ids: v.optional(v.array(v.string())),
  position: v.optional(v.number()),
});
const EditInputSchema = v.object({
  ops: v.pipe(v.array(EditOpSchema), v.minLength(1), v.maxLength(MAX_BATCH_OPS)),
  if_queue_version: v.optional(v.string()),
  dry_run: v.optional(v.boolean()),
  room_id: RoomHintSchema,
});
const EnqueueInputSchema = v.object({
  url: v.optional(v.string()),
  source: v.optional(v.string()),
  track_id: v.optional(v.string()),
  on_behalf_of: v.optional(v.string()),
  room_id: RoomHintSchema,
});

export interface MusicGoToolDeps {
  chatId: string;
  client: MusicGoClient;
  /** The room bound to this chat, or undefined when there is none. */
  resolveRoom: () => Promise<RoomResolution | undefined>;
  /** Defence in depth: the host already hides tools for disabled chats. */
  isEnabledForChat?: (chatId: string) => boolean;
  redact: (text: string) => string;
  /** Configured default source; unset means "ask the server". */
  searchSource?: string;
  /** Provider name used by MusicGo room bindings (for the unbound hint). */
  bindingProvider: string;
  /** Injectable for tests; defaults to a random UUID. */
  generateIdempotencyKey?: () => string;
}

const existingEntryOf = (details: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  const value = details?.existing_entry;
  if (typeof value !== 'object' || value === null) return undefined;
  const entry = value as Partial<Entry>;
  const title = entry.track?.title;
  if (typeof entry.id !== 'string' || typeof title !== 'string') return undefined;
  return { entry_id: entry.id, title: clip(title), artist: clip(entry.track?.artist ?? '') };
};

/** Turns a server error code into a short explanation the model can act on. */
const hintFor = (error: MusicGoError): string | undefined => {
  const limit = error.details?.limit;
  switch (error.code) {
    case 'unauthorized':
      return 'The MusicGo agent token is missing, invalid or revoked. An operator must install a valid agent token; do not retry.';
    case 'forbidden':
      return 'The agent is not allowed to do that: it must be a member of the room, and may only retract songs it queued itself (room admins may retract anyone’s).';
    case 'not_found':
      return 'That room or entry does not exist, or the agent cannot see it.';
    case 'stale_entry':
      return 'That entry is no longer pending or current: it may already be playing, or it was removed. Use musicgo_now_playing for the current entry id; use musicgo_vote_skip or an admin to skip a playing song.';
    case 'duplicate_track':
      return 'That track is already waiting in the pending queue. Retract it first if you want to queue it again, or pick another track.';
    case 'queue_limit_exceeded':
      return `The room allows this agent at most ${typeof limit === 'number' ? limit : 2} pending songs. Wait for one to start playing (or retract one) before queueing more. A room owner or admin can make the bot DJ for a while, which raises the limit.`;
    case 'stale_queue':
      return 'The queue changed after you read it, so nothing was applied. Call musicgo_now_playing again and resubmit with the new queue_version.';
    case 'rate_limited': {
      const retry = error.details?.retry_after_seconds;
      return `Searches are rate limited per user${typeof retry === 'number' ? `; try again in about ${retry} seconds` : ''}.`;
    }
    case 'youtube_api_key_missing':
      return 'The server has no YouTube API key configured, so YouTube search is unavailable; other sources may still work.';
    case 'not_embeddable':
      return 'The source refuses embedded playback for that track, so it cannot be queued.';
    case 'unsupported_url':
      return 'No configured source recognises that link. Use a link the server supports, or search and queue by source + track_id.';
    case 'idempotency_in_progress':
      return 'The previous identical request is still being processed; do not send it again.';
    case 'source_error':
      return 'The upstream music source failed; try again later or with another source.';
    case 'invalid_request':
      return 'The server rejected the request; check the inputs.';
    case 'timeout':
      return 'The MusicGo server did not answer within the tool time limit. Do not retry in a loop; report that the music service is slow.';
    case 'network':
      return 'The MusicGo server could not be reached. Report that the music service is unavailable; do not retry in a loop.';
    case 'bad_response':
      return 'The MusicGo server returned data this plugin could not read. Report the problem rather than guessing the state.';
    default:
      return undefined;
  }
};

export const createMusicGoTools = (deps: MusicGoToolDeps): PluginTool[] => {
  const { client } = deps;

  const generateKey = (): string => deps.generateIdempotencyKey?.() ?? randomUUID();

  const success = (payload: Record<string, unknown>): PluginToolResult => ({
    content: deps.redact(JSON.stringify(payload)),
    requiresFollowUp: true,
  });

  const failure = (message: string, extra: Record<string, unknown> = {}): PluginToolResult => ({
    content: deps.redact(JSON.stringify({ error: message, ...extra })),
    requiresFollowUp: true,
  });

  const errorResult = (error: unknown): PluginToolResult => {
    if (error instanceof ToolFailure) return failure(error.message);
    if (error instanceof MusicGoError) {
      const extra: Record<string, unknown> = { code: error.code };
      const hint = hintFor(error);
      if (hint !== undefined) extra.hint = hint;
      const existing = existingEntryOf(error.details);
      if (existing !== undefined) extra.existing_entry = existing;
      if (typeof error.details?.limit === 'number') extra.limit = error.details.limit;
      if (typeof error.details?.retry_after_seconds === 'number') {
        extra.retry_after_seconds = error.details.retry_after_seconds;
      }
      return failure(error.message, extra);
    }
    const message = error instanceof Error ? error.message : String(error);
    return failure(`MusicGo tool failed: ${message}`);
  };

  const guard = async (run: () => Promise<PluginToolResult>): Promise<PluginToolResult> => {
    try {
      if (deps.isEnabledForChat !== undefined && !deps.isEnabledForChat(deps.chatId)) {
        return failure('MusicGo is not enabled for this chat.');
      }
      return await run();
    } catch (error) {
      return errorResult(error);
    }
  };

  /**
   * The room always comes from the chat binding. A `room_id` the model happens to
   * pass is only accepted when it names the same room; anything else is refused,
   * so one chat can never act on another chat's room.
   */
  const roomFor = async (roomHint: string | undefined): Promise<RoomResolution> => {
    const room = await deps.resolveRoom();
    if (room === undefined) throw new ToolFailure(unboundMessage(deps.bindingProvider));
    const hint = roomHint?.trim();
    if (hint !== undefined && hint !== '' && hint !== room.roomId) {
      throw new ToolFailure(
        'The MusicGo room is fixed by this chat. A different room_id cannot be used from here; only this chat’s own room is available.',
      );
    }
    return room;
  };

  const entryIdFor = (raw: string): string => {
    const entryId = raw.trim();
    if (!isValidResourceId(entryId)) throw new ToolFailure('`entry_id` is not a valid MusicGo entry id.');
    return entryId;
  };

  const nowPlayingTool: PluginTool = {
    name: 'musicgo_now_playing',
    description:
      'Show the MusicGo room bound to this chat: what is playing (title, artist, elapsed/total time, who queued it, whether it is this bot’s), the skip-vote progress, and the next pending songs with their entry ids (up to 10). One room snapshot request. Use the entry ids from here for musicgo_retract and musicgo_vote_skip; use it to answer "what is playing" or "what is next".',
    parameters: { type: 'object', properties: {} },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(StatusInputSchema, input);
        const room = await roomFor(parsed.room_id);
        const [me, snapshot] = await Promise.all([client.getMe(), client.getRoom(room.roomId)]);
        return success({ ...formatRoomStatus(snapshot, me, QUEUE_PREVIEW_LIMIT) });
      }),
  };

  const searchTool: PluginTool = {
    name: 'musicgo_search',
    description:
      'Search the MusicGo music sources (max 5 results per query) when someone names a song instead of pasting a link. Returns title, artist, duration, source and track_id. Queue a result with musicgo_enqueue, or several at once with musicgo_edit_queue. Pass `queries` to search up to 10 songs in one call (each counts against the per-user search rate limit).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Song title, artist, or both.' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several songs to look up at once (up to 10), e.g. when building a DJ set. Use instead of `query`.',
        },
        source: { type: 'string', description: 'Optional source id; leave it out to use the deployment’s default. A search without it may list `available_sources` to try next.' },
      },
    },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(SearchInputSchema, input);
        const many = (parsed.queries ?? []).map(q => q.trim()).filter(q => q !== '');
        const query = parsed.query?.trim() ?? '';
        if (many.length === 0 && query === '') throw new ToolFailure('Give `query`, or `queries` with at least one song.');
        if (many.length > MAX_QUERIES) throw new ToolFailure(`At most ${MAX_QUERIES} queries per call.`);
        if ([query, ...many].some(q => q.length > 200)) throw new ToolFailure('A query is too long (limit 200 characters).');
        const requested = (parsed.source ?? deps.searchSource)?.trim();
        // Deployments enable different sources, so without a choice ask the server.
        const available = requested === undefined ? await client.listSources() : undefined;
        const source = requested ?? available?.[0];
        if (source === undefined) throw new ToolFailure('The MusicGo server has no music source enabled.');
        if (!SOURCE_NAME.test(source)) throw new ToolFailure('`source` is not a valid source name.');

        if (many.length > 0) {
          const groups = await client.searchMany(source, many, SEARCH_RESULT_LIMIT);
          return success({
            source,
            ...(available === undefined ? {} : { available_sources: available }),
            results: groups.map(g => ({
              query: g.query,
              tracks: g.tracks.slice(0, SEARCH_RESULT_LIMIT).map(formatTrack),
              ...(g.error === undefined ? {} : { error: `${g.error.code}: ${g.error.message}` }),
            })),
            note: 'Pick one track per query and queue them together with musicgo_edit_queue (op "add" with source + track_id).',
          });
        }

        const tracks = await client.searchTracks(source, query, SEARCH_RESULT_LIMIT);
        const results = tracks.slice(0, SEARCH_RESULT_LIMIT).map(track => ({
          ...formatTrack(track),
          ...(track.url === '' ? {} : { url: clip(track.url, 300) }),
        }));
        return success({
          source,
          ...(available === undefined ? {} : { available_sources: available }),
          query,
          tracks: results,
          note:
            results.length === 0
              ? `No results for this query on ${source}. Try a different query or paste a direct link; an empty result does not prove the track does not exist.`
              : 'Queue one with musicgo_enqueue using its `source` and `track_id` (a direct `url` also works).',
        });
      }),
  };

  const enqueueTool: PluginTool = {
    name: 'musicgo_enqueue',
    description:
      'Queue a song in the MusicGo room bound to this chat, as the bot agent. Give either `url` (a direct link, no search quota used) or `source` + `track_id` from musicgo_search. Optional `on_behalf_of` is a MusicGo user id (u_...) recorded for display only, e.g. when someone asks you to queue a song for them; it grants no permission. The room limits how many songs this agent may have pending (usually 2) and rejects duplicate tracks.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Direct track URL from a source the server has enabled.' },
        source: { type: 'string', description: 'Track source from musicgo_search.' },
        track_id: { type: 'string', description: 'Source-specific track id from musicgo_search.' },
        on_behalf_of: {
          type: 'string',
          description: 'Optional MusicGo user id (u_...) to record as the person this song is for; display only.',
        },
      },
    },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(EnqueueInputSchema, input);
        const url = parsed.url?.trim() ?? '';
        const source = parsed.source?.trim() ?? '';
        const trackId = parsed.track_id?.trim() ?? '';
        const onBehalfOf = parsed.on_behalf_of?.trim() ?? '';

        const hasUrl = url !== '';
        const hasSearchPair = source !== '' || trackId !== '';
        if (hasUrl && hasSearchPair) throw new ToolFailure('Give either `url` or `source` + `track_id`, not both.');
        if (!hasUrl && (source === '' || trackId === '')) {
          throw new ToolFailure('Give `url`, or both `source` and `track_id` from musicgo_search.');
        }
        if (url.length > 2_048) throw new ToolFailure('`url` is too long.');
        if (source !== '' && !SOURCE_NAME.test(source)) throw new ToolFailure('`source` is not a valid source name.');
        if (trackId.length > 256) throw new ToolFailure('`track_id` is too long.');
        if (onBehalfOf !== '' && !USER_ID.test(onBehalfOf)) {
          throw new ToolFailure('`on_behalf_of` must be a MusicGo user id such as "u_abc123" (display only).');
        }

        const body: Record<string, string> = {};
        if (hasUrl) body.url = url;
        else {
          body.source = source;
          body.track_id = trackId;
        }
        if (onBehalfOf !== '') body.on_behalf_of = onBehalfOf;

        const room = await roomFor(parsed.room_id);
        const response = await client.enqueue(room.roomId, body, generateKey());
        const started = response.playback?.entry_id === response.entry.id;
        return success({
          room: { id: room.roomId },
          status: started ? 'playing' : 'queued',
          entry: {
            entry_id: response.entry.id,
            title: clip(response.entry.track.title),
            artist: clip(response.entry.track.artist),
            duration_sec: response.entry.track.duration_sec,
            ...(response.entry.on_behalf_of === undefined
              ? {}
              : { on_behalf_of: response.entry.on_behalf_of }),
          },
          ...(started ? {} : { now_playing: formatNowPlayingBrief(response.playback) }),
          note: started
            ? 'The room was idle, so this song started immediately.'
            : 'Added to the pending queue. Check musicgo_now_playing for its position.',
        });
      }),
  };

  const retractTool: PluginTool = {
    name: 'musicgo_retract',
    description:
      'Remove a song from the MusicGo pending queue (not the song currently playing) by its entry_id. The agent can retract songs it queued itself; retracting someone else’s entry is refused unless the agent is a room admin, and retracting the playing song is refused (use musicgo_vote_skip instead).',
    parameters: {
      type: 'object',
      properties: {
        entry_id: {
          type: 'string',
          description: 'Entry id from musicgo_now_playing (queue entry or now_playing).',
        },
      },
      required: ['entry_id'],
    },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(EntryInputSchema, input);
        const entryId = entryIdFor(parsed.entry_id);
        const room = await roomFor(parsed.room_id);
        await client.retract(room.roomId, entryId, generateKey());
        return success({
          retracted: entryId,
          note: 'Removed from the pending queue. A song that is already playing cannot be retracted; vote to skip it or ask a room admin.',
        });
      }),
  };

  const voteSkipTool: PluginTool = {
    name: 'musicgo_vote_skip',
    description:
      'Vote to skip the current track in the MusicGo room bound to this chat (entry_id comes from musicgo_now_playing). IMPORTANT: this bot is an agent, so the server records its vote but does NOT count it toward the human skip threshold (`counted: false`). Never tell people the bot’s vote helps skip the song; only humans voting can reach the threshold. The result reports the current human vote count and threshold.',
    parameters: {
      type: 'object',
      properties: {
        entry_id: { type: 'string', description: 'Current entry id (see now_playing.entry_id).' },
      },
      required: ['entry_id'],
    },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(EntryInputSchema, input);
        const entryId = entryIdFor(parsed.entry_id);
        const room = await roomFor(parsed.room_id);
        const response = await client.voteSkip(room.roomId, entryId, generateKey());
        const humanVotes = `${response.count}/${response.threshold}`;
        const note = response.counted
          ? response.skipped
            ? `Your vote counted and the threshold (${humanVotes}) was reached; playback is advancing.`
            : `Your vote counted: ${humanVotes} human votes toward the skip threshold.`
          : `Vote submitted, but this bot is an AI agent and its vote does NOT count toward the human skip threshold (human votes: ${humanVotes}). Do not claim it helps skip the song; humans who want to skip must vote themselves.`;
        return success({
          submitted: true,
          counted: response.counted,
          human_votes: { count: response.count, threshold: response.threshold },
          skipped: response.skipped,
          ...(response.skipped ? {} : { now_playing: formatNowPlayingBrief(response.playback) }),
          note,
        });
      }),
  };

  const editQueueTool: PluginTool = {
    name: 'musicgo_edit_queue',
    description:
      'Edit the MusicGo queue in one batch: add several songs, remove your own pending songs, reorder your own songs, all at once. Either every op succeeds or nothing changes; a rejected batch lists why each op failed. Rules are the same as single actions (duplicates and the pending limit still apply; you can never remove or move other people’s songs). ' +
      'Workflow: musicgo_now_playing (take queue_version) → optional dry_run → submit with if_queue_version. ' +
      'If you are DJ (musicgo_now_playing shows you_are_dj), give adds a `set` label to make a DJ segment: songs with the same label play back to back and nobody else’s request lands inside the segment; others’ songs go between segments. Put removes before adds to free pending slots.',
    parameters: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: 'Operations in order (max 20, or 50 while DJ).',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['add', 'remove', 'reorder', 'move'], description: 'add a song; remove your own pending entry; reorder your own entries within the slots they occupy; move (admins only).' },
              url: { type: 'string', description: 'add: direct track link (or use source + track_id).' },
              source: { type: 'string', description: 'add: source from musicgo_search.' },
              track_id: { type: 'string', description: 'add: track_id from musicgo_search.' },
              on_behalf_of: { type: 'string', description: 'add: optional MusicGo user id (u_...), display only.' },
              set: { type: 'string', description: 'add, DJ only: a label for a new segment (same label = same segment, max 12 songs), or an existing set_id (s_...) to append to that segment.' },
              entry_id: { type: 'string', description: 'remove / move: the entry id.' },
              entry_ids: { type: 'array', items: { type: 'string' }, description: 'reorder: your entries in the order you want; they fill the positions they already hold, others stay put.' },
              position: { type: 'number', description: 'move: new 0-based pending index (admins only).' },
            },
            required: ['op'],
          },
        },
        if_queue_version: { type: 'string', description: 'queue_version from musicgo_now_playing; if the queue changed since, nothing is applied (stale_queue).' },
        dry_run: { type: 'boolean', description: 'Preview only: shows the resulting queue without changing anything (entry ids in a preview are temporary).' },
      },
      required: ['ops'],
    },
    execute: input =>
      guard(async () => {
        const parsed = parseInput(EditInputSchema, input);
        const ops = parsed.ops.map((o, index) => {
          const op: Record<string, unknown> = { op: o.op };
          const str = (key: 'url' | 'source' | 'track_id' | 'on_behalf_of' | 'set' | 'entry_id'): void => {
            const value = o[key]?.trim();
            if (value !== undefined && value !== '') op[key] = value;
          };
          str('url');
          str('source');
          str('track_id');
          str('on_behalf_of');
          str('set');
          str('entry_id');
          if (o.op === 'add') {
            const hasUrl = op.url !== undefined;
            const hasPair = op.source !== undefined && op.track_id !== undefined;
            if (hasUrl === hasPair) throw new ToolFailure(`op ${index}: add needs either url or source + track_id.`);
            if (typeof op.source === 'string' && !SOURCE_NAME.test(op.source)) throw new ToolFailure(`op ${index}: invalid source.`);
            if (typeof op.on_behalf_of === 'string' && !USER_ID.test(op.on_behalf_of)) {
              throw new ToolFailure(`op ${index}: on_behalf_of must be a MusicGo user id (u_...).`);
            }
          }
          if ((o.op === 'remove' || o.op === 'move') && (typeof op.entry_id !== 'string' || !isValidResourceId(op.entry_id))) {
            throw new ToolFailure(`op ${index}: ${o.op} needs a valid entry_id.`);
          }
          if (o.op === 'reorder') {
            const ids = (o.entry_ids ?? []).map(id => id.trim());
            if (ids.length < 2 || ids.some(id => !isValidResourceId(id))) {
              throw new ToolFailure(`op ${index}: reorder needs at least two valid entry_ids.`);
            }
            op.entry_ids = ids;
          }
          if (o.op === 'move') {
            if (o.position === undefined || !Number.isInteger(o.position) || o.position < 0) {
              throw new ToolFailure(`op ${index}: move needs a non-negative integer position.`);
            }
            op.position = o.position;
          }
          return op;
        });
        const room = await roomFor(parsed.room_id);
        const dryRun = parsed.dry_run === true;
        const body: Record<string, unknown> = { ops };
        if (dryRun) body.dry_run = true;
        const version = parsed.if_queue_version?.trim();
        if (version !== undefined && version !== '') body.if_queue_version = version;
        const [me, result] = await Promise.all([
          client.getMe(),
          client.editQueue(room.roomId, body, dryRun ? undefined : generateKey()),
        ]);
        const results = result.results.map(r => ({
          index: r.index,
          op: r.op,
          ok: r.ok,
          ...(r.entry === undefined
            ? {}
            : { entry_id: r.entry.id, title: clip(r.entry.track.title), ...(r.entry.set_id === undefined ? {} : { set_id: r.entry.set_id }) }),
          ...(r.error === undefined ? {} : { error: `${r.error.code}: ${clip(r.error.message)}` }),
        }));
        const queue = result.queue.slice(0, MAX_BATCH_OPS).map((entry, i) => ({
          position: i + 1,
          entry_id: entry.id,
          title: clip(entry.track.title),
          artist: clip(entry.track.artist),
          queued_by_me: entry.requested_by === me.id,
          ...(entry.set_id === undefined ? {} : { set_id: entry.set_id }),
        }));
        if (!result.applied && !dryRun) {
          return failure('The batch was rejected; nothing changed. Fix or drop the failed ops and submit the whole batch again.', {
            code: 'batch_rejected',
            results,
            queue,
            queue_version: result.queue_version,
          });
        }
        return success({
          applied: result.applied,
          dry_run: dryRun,
          results,
          queue,
          queue_version: result.queue_version,
          note: dryRun
            ? 'Preview only; nothing changed. Submit again without dry_run (same if_queue_version) to apply.'
            : 'Applied. Tell the room briefly what you queued; next edit, pass the new queue_version.',
        });
      }),
  };

  return [nowPlayingTool, searchTool, enqueueTool, retractTool, voteSkipTool, editQueueTool];
};
