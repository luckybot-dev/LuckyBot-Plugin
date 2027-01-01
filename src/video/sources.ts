import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import ffmpeg from 'ffmpeg-static';

import { VideoError, type VideoConfig } from './config';
import type { OpenAttachment } from '../sdk';

export interface Media {
  uri: string;
  mimeType: string;
  duration?: number;
}

export const publicSource = (raw: string, sources: VideoConfig['sources']) => {
  const invalid = new VideoError('Unsupported or disabled video URL');
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) throw invalid;
  const { hostname, pathname, searchParams } = url;
  if (sources.youtube && ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(hostname)) {
    const id = hostname === 'youtu.be' ? /^\/([\w-]{11})\/?$/.exec(pathname)?.[1]
      : pathname === '/watch' ? searchParams.get('v') : /^\/shorts\/([\w-]+)\/?$/.exec(pathname)?.[1];
    if (id && /^[\w-]{11}$/.test(id)) return { kind: 'youtube', url: `https://www.youtube.com/watch?v=${id}` } as const;
  }
  if (sources.bilibili && hostname === 'b23.tv' && /^\/[\w-]{1,64}\/?$/.test(pathname))
    return { kind: 'short', url: `https://b23.tv${pathname}` } as const;
  if (sources.bilibili && ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(hostname)) {
    const id = /^\/video\/(BV[a-zA-Z0-9]{10}|av\d{1,18})\/?$/.exec(pathname)?.[1];
    const rawPage = searchParams.get('p');
    const page = rawPage == null || rawPage === '' ? '1' : rawPage;
    if (id && /^[1-9]\d{0,3}$/.test(page))
      return { kind: 'bilibili', url: `https://www.bilibili.com/video/${id}?p=${page}` } as const;
  }
  throw invalid;
};

const worker = promisify(execFile);
export const bilibili = async (url: string, cwd: string, bytes: number, signal: AbortSignal) => {
  if (!ffmpeg) throw new VideoError('Bilibili downloader unavailable');
  const script = fileURLToPath(new URL('./bilibili.py', import.meta.url));
  const { stdout } = await worker('python3', ['-I', script, url, String(bytes), ffmpeg], {
    cwd, signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    env: { PATH: process.env.PATH, HOME: cwd, YTDLP_NO_PLUGINS: '1' },
  });
  if (url.startsWith('https://b23.tv/')) return stdout.trim();
  const path = resolve(cwd, 'video.mp4');
  const { size } = await stat(path);
  if (!size || size > bytes) throw new VideoError('Empty or oversized video');
  await unlink(resolve(cwd, 'track0'));
  await unlink(resolve(cwd, 'track1')).catch(() => {});
  return path;
};

export const downloadAttachment = async (
  open: OpenAttachment, id: string, cwd: string, bytes: number, signal: AbortSignal, startSec: number,
): Promise<Media> => {
  const { stream, mimeType, duration } = await open(id, { kind: 'video', maxBytes: bytes, signal, startSec });
  if (duration !== undefined && startSec >= duration) {
    stream.destroy();
    throw new VideoError('Start outside video');
  }
  const uri = resolve(cwd, 'video');
  let total = 0;
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      total += chunk.length;
      if (total > bytes) throw new VideoError('Video exceeds size limit');
      yield chunk;
    }
  }, createWriteStream(uri, { flags: 'wx', mode: 0o600 }), { signal });
  if (!total) throw new VideoError('Empty video');
  return { uri, mimeType, duration };
};
