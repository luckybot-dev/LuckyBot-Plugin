import * as v from 'valibot';

const positive = (max: number) => v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));
const text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));
const offset = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(86400));

export const VideoConfigSchema = v.strictObject({
  enabled: v.literal(true),
  provider: v.optional(v.literal('google'), 'google'),
  apiKey: v.pipe(
    v.string('Video API key must be a string'), v.trim(),
    v.minLength(1, 'Video API key is required'), v.maxLength(512, 'Video API key is too long'),
  ),
  model: v.optional(text(120), 'gemini-3.6-flash'),
  sources: v.optional(v.strictObject({
    youtube: v.optional(v.boolean(), true),
    bilibili: v.optional(v.boolean(), true),
    attachments: v.optional(v.boolean(), false),
  }), {}),
  limits: v.optional(v.strictObject({
    maxDurationSec: v.optional(positive(14400), 1800),
    maxFileSizeMB: v.optional(positive(100), 100),
    maxConcurrent: v.optional(positive(4), 1),
    maxCallsPerMinute: v.optional(positive(60), 6),
    timeoutSec: v.optional(positive(600), 180),
  }), {}),
  cache: v.optional(v.strictObject({
    enabled: v.optional(v.boolean(), true),
    ttlHours: v.optional(positive(168), 24),
  }), {}),
});

export type VideoConfig = v.InferOutput<typeof VideoConfigSchema>;
export const InputSchema = v.pipe(v.strictObject({
  question: text(600),
  context: v.optional(text(800)),
  url: v.optional(text(2048)),
  message_id: v.optional(v.pipe(text(128), v.regex(/^[\w-]+$/))),
  start: v.optional(offset, 0),
  end: v.optional(offset),
}), v.check(i => !!i.url !== !!i.message_id && (i.end === undefined || i.end > i.start)));
export type Input = v.InferOutput<typeof InputSchema>;

export class VideoError extends Error {}
