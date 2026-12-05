import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';

import { plugins as registeredPlugins } from '../index';
import { CURRENT_SDK_VERSION, type PluginContext } from '../sdk';
import { createMusicGoPlugin } from './index';
import { MusicGoConfigSchema, type MusicGoPluginConfig } from './types';
import {
  AGENT_ID,
  TEST_CHAT,
  TEST_ROOM,
  TEST_TOKEN,
  makeCapabilities,
  makeSnapshot,
  makeTestLogger,
  startFakeMusicGo,
  type FakeServer,
} from './test-utils';

const SERVER_URL = 'http://127.0.0.1:8870';

const makeContext = (
  config: Record<string, unknown>,
  options: { isEnabledForChat?: (chatId: string) => boolean } = {},
): { ctx: PluginContext<MusicGoPluginConfig>; log: ReturnType<typeof makeTestLogger> } => {
  const log = makeTestLogger();
  const ctx: PluginContext<MusicGoPluginConfig> = {
    config: v.parse(MusicGoConfigSchema, config),
    capabilities: makeCapabilities({ log, isEnabledForChat: options.isEnabledForChat }),
    ...(options.isEnabledForChat === undefined ? {} : { isEnabledForChat: options.isEnabledForChat }),
  };
  return { ctx, log };
};

const ENABLED_CHAT = { enabled: true };

beforeEach(() => {
  // Keep the developer's real environment out of these tests.
  vi.stubEnv('MUSICGO_TOKEN', '');
  vi.stubEnv('MUSICGO_SERVER_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('musicgo plugin definition', () => {
  it('is a version 1 plugin named musicgo', () => {
    const plugin = createMusicGoPlugin();
    expect(plugin.id).toBe('musicgo');
    expect(plugin.sdkVersion).toBe(CURRENT_SDK_VERSION);
    expect(plugin.configSchema).toBe(MusicGoConfigSchema);
  });

  it('is part of the repository plugin registry', () => {
    expect(registeredPlugins.map(plugin => plugin.id)).toContain('musicgo');
  });

  it('is inert before setup', () => {
    const plugin = createMusicGoPlugin();
    expect(plugin.contributes?.tools).toBeTypeOf('function');
    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
    expect(plugin.contributes?.promptHints?.(TEST_CHAT)).toEqual([]);
  });
});

describe('musicgo plugin setup', () => {
  it('stays inactive without a token and contributes no tools or hints', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx, log } = makeContext({ server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
    expect(plugin.contributes?.promptHints?.(TEST_CHAT)).toEqual([]);
    expect(log.entries.some(entry => entry.level === 'warn' && entry.message.includes('stays inactive'))).toBe(true);
  });

  it('stays inactive when disabled globally', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx, log } = makeContext({ enabled: false, token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
    expect(log.entries.some(entry => entry.level === 'debug' && entry.message.includes('disabled'))).toBe(true);
  });

  it('stays inactive with an invalid server address', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx, log } = makeContext({ token: TEST_TOKEN, server_url: 'ftp://example.test' });
    await plugin.setup(ctx);
    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
    expect(log.entries.some(entry => entry.level === 'warn' && entry.message.includes('server_url'))).toBe(true);
  });

  it('binds all six tools to an enabled chat and logs no token', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx, log } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (
      chatId: string,
      chatConfig?: unknown,
    ) => Array<{ name: string }>;
    const names = tools(TEST_CHAT, ENABLED_CHAT).map(tool => tool.name).sort();
    expect(names).toEqual([
      'musicgo_edit_queue',
      'musicgo_enqueue',
      'musicgo_now_playing',
      'musicgo_retract',
      'musicgo_search',
      'musicgo_vote_skip',
    ]);

    const hints = plugin.contributes?.promptHints?.(TEST_CHAT) ?? [];
    expect(hints).toHaveLength(1);
    expect(hints[0]?.placement).toBe('system');
    expect(hints[0]?.text).toMatch(/does not count toward the human skip threshold/);

    const serialised = JSON.stringify(log.entries);
    expect(serialised).not.toContain(TEST_TOKEN);
    expect(log.entries.some(entry => entry.message === 'MusicGo plugin ready')).toBe(true);
  });

  it('gives no tools to a chat that is not explicitly enabled', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, { enabled: false })).toEqual([]);
    expect(tools(TEST_CHAT, undefined)).toEqual([]);
    expect(tools(TEST_CHAT, {})).toEqual([]);
  });

  it('gives no tools when the host says the chat is disabled', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx } = makeContext(
      { token: TEST_TOKEN, server_url: SERVER_URL },
      { isEnabledForChat: chatId => chatId !== TEST_CHAT },
    );
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
  });

  it('rejects an invalid per-chat room override and keeps the chat closed', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx, log } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (
      chatId: string,
      chatConfig?: unknown,
    ) => Array<{ name: string }>;
    expect(tools(TEST_CHAT, { enabled: true, room_id: '../etc/shadow' })).toEqual([]);
    expect(log.entries.some(entry => entry.level === 'warn' && entry.message.includes('chat config invalid'))).toBe(true);
  });

  it('accepts a per-chat room override', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);

    const tools = plugin.contributes?.tools as (
      chatId: string,
      chatConfig?: unknown,
    ) => Array<{ name: string }>;
    expect(tools(TEST_CHAT, { enabled: true, room_id: TEST_ROOM })).toHaveLength(6);
  });

  it('forgets its state on stop', async () => {
    const plugin = createMusicGoPlugin();
    const { ctx } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await plugin.setup(ctx);
    const tools = plugin.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toHaveLength(6);

    await plugin.stop?.();
    expect(tools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
    expect(plugin.contributes?.promptHints?.(TEST_CHAT)).toEqual([]);
  });

  it('runs a tool end-to-end from setup through the per-chat room override', async () => {
    const servers: FakeServer[] = [];
    const server = await startFakeMusicGo([
      { method: 'GET', path: /^\/v1\/me$/, handler: () => ({ json: { id: AGENT_ID, kind: 'agent', name: 'LuckyBot' } }) },
      { method: 'GET', path: new RegExp(`^/v1/rooms/${TEST_ROOM}$`), handler: () => ({ json: { room: makeSnapshot() } }) },
    ]);
    servers.push(server);
    try {
      const plugin = createMusicGoPlugin();
      const { ctx } = makeContext({ token: TEST_TOKEN, server_url: server.baseUrl });
      await plugin.setup(ctx);
      const tools = plugin.contributes?.tools as (
        chatId: string,
        chatConfig?: unknown,
      ) => Array<{ name: string; execute: (input: unknown) => Promise<{ content: string }> | { content: string } }>;
      const tool = tools(TEST_CHAT, { enabled: true, room_id: TEST_ROOM }).find(candidate => candidate.name === 'musicgo_now_playing');
      expect(tool).toBeDefined();
      const result = await tool!.execute({});
      const json = JSON.parse(result.content) as { room: { id: string } };
      expect(json.room.id).toBe(TEST_ROOM);
      expect(server.requests.map(request => request.path).sort()).toEqual(['/v1/me', `/v1/rooms/${TEST_ROOM}`]);
    } finally {
      await Promise.all(servers.map(item => item.close()));
    }
  });

  it('keeps two plugin instances independent', async () => {
    const first = createMusicGoPlugin();
    const second = createMusicGoPlugin();
    const { ctx } = makeContext({ token: TEST_TOKEN, server_url: SERVER_URL });
    await first.setup(ctx);

    const firstTools = first.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    const secondTools = second.contributes?.tools as (chatId: string, chatConfig?: unknown) => unknown[];
    expect(firstTools(TEST_CHAT, ENABLED_CHAT)).toHaveLength(6);
    expect(secondTools(TEST_CHAT, ENABLED_CHAT)).toEqual([]);
  });
});
