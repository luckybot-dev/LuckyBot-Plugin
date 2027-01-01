import * as v from 'valibot';

export const FeishuConfigSchema = v.object({
  // Explicit messages throughout: valibot's defaults embed the received
  // value, and a mistyped secret must not reach the fatal-error log.
  // The SDK's WSClient silently refuses to start with a malformed app id.
  appId: v.pipe(
    v.string('feishu.appId must be a string'),
    v.trim(),
    v.regex(/^cli_[0-9a-fA-F]{16}$/, 'feishu.appId must be a cli_ application id'),
  ),
  appSecret: v.pipe(v.string('feishu.appSecret must be a string'), v.trim(), v.minLength(1, 'feishu.appSecret is required')),
  /** `feishu`, `lark`, or an explicit https:// open-platform base URL. */
  domain: v.optional(v.pipe(
    v.string('feishu.domain must be a string'),
    v.trim(),
    v.regex(/^(?:feishu|lark|https:\/\/[^\s/]+\/?)$/, 'feishu.domain must be "feishu", "lark", or an https:// base URL'),
  ), 'feishu'),
}, 'feishu must be a mapping');
