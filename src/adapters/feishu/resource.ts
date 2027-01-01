import { addAbortSignal, Readable } from 'node:stream';

import type { FeishuApi } from './api';
import { AttachmentError, type AttachmentOptions, type OpenAttachment } from '../../sdk';
import type { CanonicalAttachment } from '../../sdk/canonical';

export const openResource = async (
  api: Pick<FeishuApi, 'openMessageResource'>, messageId: string, attachment: CanonicalAttachment,
  { signal, kind, maxBytes }: AttachmentOptions,
): ReturnType<OpenAttachment> => {
  signal.throwIfAborted();
  if (!api.openMessageResource || !attachment.fileKey || kind !== 'video' || attachment.type !== kind)
    throw new Error('Unsupported attachment');
  // The SDK has no cancellation until headers arrive. Release the caller
  // immediately and destroy any late response without exposing its headers.
  const request = api.openMessageResource({ messageId, fileKey: attachment.fileKey, type: 'file' });
  const stream = await new Promise<Readable>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void request.then(response => {
      const body = response.getReadableStream();
      if (signal.aborted || Number(response.headers?.['content-length']) > maxBytes) {
        body.destroy();
        reject(signal.aborted ? signal.reason : new AttachmentError('size_limit'));
      } else resolve(body);
    }).catch(reject).finally(() => signal.removeEventListener('abort', cancel));
  });
  const bounded = async function* () {
    let bytes = 0;
    try {
      for await (const chunk of addAbortSignal(signal, stream)) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new AttachmentError('size_limit');
        yield chunk;
      }
    } catch (error) {
      if (error instanceof AttachmentError) throw error;
      throw new Error('Attachment read failed');
    } finally {
      stream.destroy();
    }
  };
  const name = attachment.fileName ?? '';
  return {
    stream: Readable.from(bounded(), { objectMode: false }),
    duration: attachment.duration,
    mimeType: /\.mov$/i.test(name) ? 'video/quicktime' : /\.webm$/i.test(name) ? 'video/webm' : 'video/mp4',
  };
};
