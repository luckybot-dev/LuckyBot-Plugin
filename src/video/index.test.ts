import { mkdtempSync, rmSync } from 'node:fs';
import { access, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createVideoRuntime, VideoConfigSchema } from './index';
import { bilibili, publicSource } from './sources';
import { AttachmentError, type PluginCapabilities } from '../sdk';

vi.mock('./sources', async importOriginal => ({
  ...await importOriginal<typeof import('./sources')>(),
  bilibili: vi.fn(),
}));

const url = 'https://youtu.be/abcdefghijk?tracking=private';
const question = 'What was on screen?';
const result = { answer: 'A terminal', limitations: [] };
const response = () => Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(result) }] } }] });
const fetchMock = vi.fn<typeof fetch>();
const runtimes: ReturnType<typeof createVideoRuntime>[] = [];
const roots: string[] = [];
const setup = (extra = {}) => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => response());
  const config = v.parse(VideoConfigSchema, { enabled: true, apiKey: 'synthetic-key', ...extra });
  const rootDir = mkdtempSync(join(tmpdir(), 'video-test-'));
  roots.push(rootDir);
  const runtime = createVideoRuntime({
    config, capabilities: {
      storage: { rootDir }, log: { warn: vi.fn() },
      redactModelText: (s: string) => s.replace('secret', 'masked'),
    } as unknown as PluginCapabilities,
  });
  runtimes.push(runtime);
  return runtime;
};

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.stop()));
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('read_video', () => {
  it('keeps invalid key values out of configuration errors', () => {
    const result = v.safeParse(VideoConfigSchema, { enabled: true, apiKey: 987654321 });
    expect(result.success).toBe(false);
    expect(result.issues?.map(issue => issue.message).join(' ')).not.toContain('987654321');
  });

  it('reports attachment size errors without sending data to Gemini', async () => {
    const runtime = setup({ sources: { attachments: true } });
    const tool = runtime.tool('a', async () => { throw new AttachmentError('size_limit'); });
    const output = await tool.execute({ question, message_id: 'om_large' });
    expect(JSON.parse(output.content)).toEqual({ watched: false, error: 'Video exceeds size limit' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses native URL input, limits context and range, and scopes identical answers to one chat', async () => {
    const runtime = setup();
    const tool = runtime.tool('a');
    expect(tool.background).toEqual({ hideArguments: true, afterMs: 3000, timeoutMs: 180000 });
    const input = { url, question, context: 'secret', start: 145, end: 160 };
    const first = await tool.execute(input);
    expect(JSON.parse(first.content)).toMatchObject(result);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.contents[0].parts[0]).toMatchObject({
      fileData: { fileUri: 'https://www.youtube.com/watch?v=abcdefghijk' },
      videoMetadata: { startOffset: '145s', endOffset: '160s' },
    });
    expect(JSON.parse(body.contents[0].parts[1].text)).toEqual({ question, context: 'masked', start: 145, end: 160 });
    await tool.execute({ ...input, url: 'https://www.youtube.com/shorts/abcdefghijk' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tool.execute({ ...input, question: 'Why?' });
    await tool.execute({ ...input, context: 'other' });
    await tool.execute({ ...input, start: 146 });
    await runtime.tool('b').execute(input);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('rejects unsafe, ambiguous or unbounded input before I/O', async () => {
    const tool = setup({ limits: { maxCallsPerMinute: 20 } }).tool('a');
    for (const input of [
      { url: 'https://youtube.com.evil.test/watch?v=abcdefghijk' },
      { url: 'https://example.com@youtu.be/abcdefghijk' },
      { url: 'http://127.0.0.1' }, { url, message_id: 'm' }, { message_id: 'm' },
      { url, start: -1 }, { url, end: 1801 }, { url, start: 12, end: 12 }, { url, history: 'private' },
    ]) expect(JSON.parse((await tool.execute({ question, ...input })).content).watched).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bilibili).not.toHaveBeenCalled();
  });

  it('charges only real requests and lets the model act on an inline failure', async () => {
    const tool = setup({ limits: { maxCallsPerMinute: 1 } }).tool('a');
    const invalid = await tool.execute({ question });
    expect(invalid.requiresFollowUp).toBe(true);
    expect(JSON.parse(invalid.content).watched).toBe(false);
    const first = await tool.execute({ url, question });
    expect(JSON.parse(first.content)).toMatchObject(result);
    expect(await tool.execute({ url: 'https://youtu.be/abcdefghijk/', question })).toEqual(first);
    expect((await tool.execute({ url, question: 'different' })).content).toContain('rate limited');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps valid JSON and useful evidence when output is verbose or timestamps are wrong', async () => {
    const tool = setup().tool('a');
    const long = { answer: 'a'.repeat(5000), highlights: [{ timestamp: 200, description: 'bad' }], limitations: [] };
    fetchMock.mockResolvedValueOnce(Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(long) }] } }] }));
    const output = await tool.execute({ url, question, end: 10 });
    expect(output.content.length).toBeLessThanOrEqual(3800);
    expect(JSON.parse(output.content).answer).toMatch(/^a+$/);
    expect(output.content).not.toContain('bad');
  });

  it('normalizes Bilibili pages and refuses off-platform short link redirects', async () => {
    const sources = { bilibili: true, youtube: true, attachments: false };
    expect(publicSource('https://m.bilibili.com/video/BV1xx411c7mD/?p=2&tracking=x', sources).url)
      .toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=2');
    vi.mocked(bilibili).mockResolvedValueOnce('https://youtu.be/abcdefghijk');
    const res = await setup().tool('a').execute({ url: 'https://b23.tv/xyz', question });
    expect(JSON.parse(res.content).watched).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses downloaded media for new questions and deletes remote files even on provider failure', async () => {
    const long = 'https://www.bilibili.com/video/BV1xx411c7mD';
    vi.mocked(bilibili).mockResolvedValueOnce(long).mockImplementation(async (_url, cwd) => {
      const path = join(cwd, 'video.mp4');
      await writeFile(path, 'video');
      return path;
    });
    const runtime = setup();
    const tool = runtime.tool('a');
    let count = 0;
    fetchMock.mockImplementation(async (target, init) => {
      const endpoint = String(target);
      if (endpoint.endsWith('/upload/v1beta/files'))
        return new Response(null, { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/one' } });
      if (endpoint.endsWith('/upload/one')) return Response.json({ file: { name: 'files/one' } });
      if (init?.method === 'DELETE') return Response.json({});
      if (endpoint.endsWith('/files/one')) return Response.json({ state: 'ACTIVE', uri: endpoint });
      if (count++ === 0) return response();
      throw new Error('provider leaked synthetic-key');
    });
    const first = await tool.execute({ url: 'https://b23.tv/xyz', question });
    expect(JSON.parse(first.content)).toMatchObject(result);
    await tool.execute({ url: 'https://b23.tv/xyz', question });
    const second = await tool.execute({ url: long, question: 'Why?' });
    expect(JSON.parse(second.content).watched).toBe(false);
    expect(second.content).not.toContain('synthetic-key');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(2);
    expect(bilibili).toHaveBeenCalledTimes(2);
    expect(await readdir(roots[0]!)).toHaveLength(1);
    await runtime.stop();
    expect(await readdir(roots[0]!)).toEqual([]);
    await expect(access(vi.mocked(bilibili).mock.calls[1]![1])).rejects.toThrow();
  });

  it('does not cache private uploads or send any bytes to a foreign upload origin', async () => {
    const runtime = setup({ sources: { attachments: true } });
    const open = vi.fn(async () => ({ stream: Readable.from([Buffer.from('private')]), mimeType: 'video/mp4' }));
    const tool = runtime.tool('a', open);
    fetchMock.mockImplementation(async () =>
      new Response(null, { headers: { 'x-goog-upload-url': 'https://example.com/upload' } }));
    for (let i = 0; i < 2; i++) {
      const res = await tool.execute({ message_id: 'm123456789', question });
      expect(JSON.parse(res.content).watched).toBe(false);
    }
    expect(open).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readdir(roots[0]!)).toEqual([]);
  });

  it('aborts a private upload during processing and uses a fresh signal for deletion', async () => {
    const runtime = setup({ sources: { attachments: true } });
    const controller = new AbortController();
    const open = vi.fn(async () => ({ stream: Readable.from([Buffer.from('private')]), mimeType: 'video/mp4' }));
    const tool = runtime.tool('a', open);
    let deleted = false;
    fetchMock.mockImplementation(async (target, init) => {
      if (String(target).endsWith('/upload/v1beta/files'))
        return new Response(null, { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/one' } });
      if (String(target).endsWith('/upload/one')) return Response.json({ file: { name: 'files/one' } });
      if (init?.method === 'DELETE') {
        deleted = !init.signal?.aborted;
        return Response.json({});
      }
      controller.abort();
      return Response.json({ state: 'PROCESSING' });
    });
    const result = await tool.execute({ message_id: 'm123456789', question }, controller.signal);
    expect(JSON.parse(result.content).watched).toBe(false);
    expect(deleted).toBe(true);
  });

  it('bounds private streams and rejects concurrent calls, cancellation and rate excess', async () => {
    const runtime = setup({ sources: { attachments: true }, limits: { maxFileSizeMB: 1, maxCallsPerMinute: 2 } });
    const open = vi.fn(async () => ({ stream: Readable.from([Buffer.alloc(1024 * 1024 + 1)]), mimeType: 'video/mp4' }));
    const tool = runtime.tool('a', open);
    const input = { message_id: 'm123456789', question };
    const job = tool.execute(input);
    expect((await tool.execute(input)).content).toContain('busy');
    expect((await job).content).toContain('size limit');
    expect((await tool.execute(input, AbortSignal.abort())).content).toContain('false');
    expect((await tool.execute(input)).content).toContain('size limit');
    expect((await tool.execute(input)).content).toContain('rate limited');
    expect(open).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
