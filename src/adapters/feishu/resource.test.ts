import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { describe, expect, it, vi } from 'vitest';

import { openResource } from './resource';

const attachment = { type: 'video', fileKey: 'file_clip', fileName: 'clip.MOV' } as const;
const options = { kind: 'video', maxBytes: 5, signal: new AbortController().signal } as const;

describe('Feishu resource stream', () => {
  it('destroys a late response after cancellation', async () => {
    const controller = new AbortController();
    const body = Readable.from(['test']);
    const api = { openMessageResource: async () => ({ getReadableStream: () => body }) };
    const request = openResource(api, 'id', attachment, { ...options, signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toThrow();
    expect(body.destroyed).toBe(true);
  });

  it('checks advertised and actual byte lengths independently', async () => {
    const large = Readable.from([Buffer.alloc(6)]);
    const hidden = Readable.from([Buffer.alloc(3), Buffer.alloc(3)]);
    const openMessageResource = vi.fn()
      .mockResolvedValueOnce({ headers: { 'content-length': '6' }, getReadableStream: () => large })
      .mockResolvedValueOnce({ getReadableStream: () => hidden });
    const api = { openMessageResource };
    await expect(openResource(api, 'id', attachment, options)).rejects.toThrow(/large/);
    expect(large.destroyed).toBe(true);
    const media = await openResource(api, 'id', attachment, options);
    expect(media.mimeType).toBe('video/quicktime');
    await expect(buffer(media.stream)).rejects.toMatchObject({ code: 'size_limit' });
    expect(hidden.destroyed).toBe(true);
  });
});
