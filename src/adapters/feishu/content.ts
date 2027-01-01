import type { FeishuMention } from './events';
import type { CanonicalAttachment, ContentNode } from '../../sdk/canonical';

// Feishu message content → canonical ContentNode[].
//
// The SDK's `normalize()` is not used here: it flattens mentions into `@name`
// text (and strips bot mentions by default), losing the per-position open_id
// that Rendering needs for `<mention uid>` and `mentionsMe`. Text and post
// content are small enough to parse directly from the documented JSON.

const MENTION_ALL_KEY = '@_all';

interface PostElement {
  tag?: unknown;
  text?: unknown;
  href?: unknown;
  user_id?: unknown;
  user_name?: unknown;
  style?: unknown;
  language?: unknown;
  emoji_type?: unknown;
  image_key?: unknown;
  file_key?: unknown;
  file_name?: unknown;
  duration?: unknown;
}

const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

// Feishu's stable resource reference for an image inside a message.
const imageKey = (value: unknown): string | undefined => {
  const key = asString(value);
  return key === undefined || key === '' ? undefined : key;
};

// Feishu sends empty strings for absent names; treat them as missing.
const nonEmpty = (value: string | undefined): string | undefined => value === '' ? undefined : value;

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const mentionNode = (mention: FeishuMention | undefined, fallbackLabel: string): ContentNode => {
  if (!mention) return { type: 'text', text: fallbackLabel };
  if (mention.key === MENTION_ALL_KEY) return { type: 'mention', children: [{ type: 'text', text: `@${nonEmpty(mention.name) ?? 'all'}` }] };
  const label = `@${nonEmpty(mention.name) ?? nonEmpty(mention.id?.open_id) ?? mention.key}`;
  const openId = mention.id?.open_id;
  return openId
    ? { type: 'mention', userId: openId, children: [{ type: 'text', text: label }] }
    : { type: 'mention', children: [{ type: 'text', text: label }] };
};

const pushText = (nodes: ContentNode[], text: string): void => {
  if (text === '') return;
  const last = nodes[nodes.length - 1];
  if (last?.type === 'text') last.text += text;
  else nodes.push({ type: 'text', text });
};

// Splits plain text on `@_user_N` / `@_all` placeholders that have a matching
// `mentions[]` entry. Unmatched placeholders stay literal text.
const parseTextWithMentions = (text: string, mentions: readonly FeishuMention[]): ContentNode[] => {
  const byKey = new Map(mentions.map(mention => [mention.key, mention]));
  if (!byKey.has(MENTION_ALL_KEY) && text.includes(MENTION_ALL_KEY))
    byKey.set(MENTION_ALL_KEY, { key: MENTION_ALL_KEY, name: '所有人' });
  if (byKey.size === 0) return text === '' ? [] : [{ type: 'text', text }];

  const keys = [...byKey.keys()].sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(keys.join('|'), 'g');
  const nodes: ContentNode[] = [];
  let lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    pushText(nodes, text.slice(lastIndex, match.index));
    nodes.push(mentionNode(byKey.get(match[0]), match[0]));
    lastIndex = match.index + match[0].length;
  }
  pushText(nodes, text.slice(lastIndex));
  return nodes;
};

const styled = (children: ContentNode[], style: unknown): ContentNode[] => {
  if (!Array.isArray(style)) return children;
  let result = children;
  if (style.includes('codeInline') || style.includes('code')) {
    const text = result.map(node => node.type === 'text' ? node.text : '').join('');
    return [{ type: 'code', text }];
  }
  if (style.includes('bold')) result = [{ type: 'bold', children: result }];
  if (style.includes('italic')) result = [{ type: 'italic', children: result }];
  if (style.includes('underline')) result = [{ type: 'underline', children: result }];
  if (style.includes('lineThrough') || style.includes('strikethrough')) result = [{ type: 'strikethrough', children: result }];
  return result;
};

const postElementNodes = (element: PostElement, mentions: readonly FeishuMention[]): ContentNode[] => {
  const text = asString(element.text) ?? '';
  switch (element.tag) {
  case 'text':
    return text === '' ? [] : styled([{ type: 'text', text }], element.style);
  case 'a': {
    const href = asString(element.href);
    const label: ContentNode[] = [{ type: 'text', text: nonEmpty(text) ?? href ?? '' }];
    return href ? [{ type: 'link', url: href, children: label }] : label;
  }
  case 'at': {
    // Received posts carry the `@_user_N` placeholder in user_id; fall back to
    // matching a raw open_id for robustness.
    const userId = asString(element.user_id) ?? '';
    if (userId === 'all' || userId === MENTION_ALL_KEY)
      return [mentionNode(mentions.find(m => m.key === MENTION_ALL_KEY) ?? { key: MENTION_ALL_KEY, name: '所有人' }, '@all')];
    const mention = mentions.find(m => m.key === userId || m.id?.open_id === userId);
    if (mention) return [mentionNode(mention, userId)];
    const label = `@${nonEmpty(asString(element.user_name)) ?? userId}`;
    if (userId.startsWith('ou_'))
      return [{ type: 'mention', userId, children: [{ type: 'text', text: label }] }];
    return [{ type: 'text', text: label }];
  }
  case 'code_block': {
    const language = asString(element.language)?.toLowerCase();
    return [language ? { type: 'pre', text, language } : { type: 'pre', text }];
  }
  case 'hr':
    return [{ type: 'text', text: '\n---\n' }];
  case 'emotion':
    return [{ type: 'text', text: `[${asString(element.emoji_type) ?? 'emoji'}]` }];
  case 'img':
    // A key-bearing image renders as an attachment; keep a placeholder only
    // when the payload is unusable so the message never looks empty.
    return imageKey(element.image_key) ? [] : [{ type: 'text', text: '[image]' }];
  case 'media':
    return videoAttachment(element) ? [] : [{ type: 'text', text: '[video]' }];
  default:
    return text === '' ? [] : [{ type: 'text', text }];
  }
};

const unwrapPost = (parsed: unknown): { title?: unknown; content?: unknown } | undefined => {
  if (parsed == null || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  if ('content' in record || 'title' in record) return record;
  for (const locale of ['zh_cn', 'en_us', 'ja_jp', ...Object.keys(record)]) {
    const inner = record[locale];
    if (inner != null && typeof inner === 'object') return inner as Record<string, unknown>;
  }
  return undefined;
};

const forEachPostParagraph = (parsed: unknown, visit: (paragraph: unknown[]) => void): void => {
  const body = unwrapPost(parsed);
  const paragraphs = body && Array.isArray(body.content) ? body.content : [];
  for (const paragraph of paragraphs) {
    if (Array.isArray(paragraph)) visit(paragraph);
  }
};

const parsePost = (parsed: unknown, mentions: readonly FeishuMention[]): ContentNode[] => {
  const body = unwrapPost(parsed);
  if (!body) return [{ type: 'text', text: '[rich text]' }];
  const nodes: ContentNode[] = [];
  const title = asString(body.title);
  if (title) nodes.push({ type: 'bold', children: [{ type: 'text', text: title }] });
  forEachPostParagraph(parsed, paragraph => {
    const paragraphNodes: ContentNode[] = [];
    for (const element of paragraph) {
      if (element == null || typeof element !== 'object') continue;
      for (const node of postElementNodes(element as PostElement, mentions)) {
        if (node.type === 'text') pushText(paragraphNodes, node.text);
        else paragraphNodes.push(node);
      }
    }
    // An image-only paragraph adds no text, so it must not leave a separator behind.
    if (paragraphNodes.length === 0) return;
    if (nodes.length > 0) pushText(nodes, '\n');
    for (const node of paragraphNodes) {
      if (node.type === 'text') pushText(nodes, node.text);
      else nodes.push(node);
    }
  });
  return nodes;
};

// Feishu reports media duration in milliseconds. The canonical unit is seconds.
const videoAttachment = (value: PostElement | null, file = false): CanonicalAttachment | undefined => {
  const fileKey = asString(value?.file_key);
  const fileName = asString(value?.file_name);
  if (!fileKey || !/^[\w-]+$/.test(fileKey)) return undefined;
  if (file && !/\.(?:mp4|mov|webm|m4v)$/i.test(fileName ?? '')) return undefined;
  const duration = value?.duration;
  return {
    type: 'video',
    fileKey,
    ...(fileName && { fileName }),
    ...(typeof duration === 'number' && duration > 0 && { duration: duration / 1000 }),
  };
};

/** Image and video resources in payload order. */
export const parseFeishuAttachments = (messageType: string, rawContent: string): CanonicalAttachment[] => {
  const parsed = parseJson(rawContent);
  if (messageType === 'image') {
    const key = imageKey((parsed as { image_key?: unknown } | undefined)?.image_key);
    return key ? [{ type: 'photo', fileKey: key }] : [];
  }
  if (messageType === 'media' || messageType === 'file') {
    const video = videoAttachment(parsed as PostElement, messageType === 'file');
    return video ? [video] : [];
  }
  if (messageType !== 'post') return [];
  const attachments: CanonicalAttachment[] = [];
  forEachPostParagraph(parsed, paragraph => {
    for (const element of paragraph) {
      if (element == null || typeof element !== 'object') continue;
      const record = element as PostElement;
      // `media` elements also carry an `image_key` (the video cover); only `img` is a photo.
      if (record.tag === 'media') {
        const video = videoAttachment(record);
        if (video) attachments.push(video);
      }
      if (record.tag !== 'img') continue;
      const key = imageKey(record.image_key);
      if (key) attachments.push({ type: 'photo', fileKey: key });
    }
  });
  return attachments;
};

// Keep unsupported messages and malformed media visible.
const PLACEHOLDERS: Record<string, string> = {
  file: '[file]',
  audio: '[audio]',
  media: '[video]',
  sticker: '[sticker]',
  interactive: '[card]',
  share_chat: '[shared chat]',
  share_user: '[shared contact]',
  merge_forward: '[forwarded messages]',
};

export const parseFeishuContent = (
  messageType: string,
  rawContent: string,
  mentions: readonly FeishuMention[] = [],
): ContentNode[] => {
  if (messageType === 'text') {
    const parsed = parseJson(rawContent) as { text?: unknown } | undefined;
    return parseTextWithMentions(asString(parsed?.text) ?? '', mentions);
  }
  if (messageType === 'image') {
    const parsed = parseJson(rawContent) as { image_key?: unknown } | undefined;
    return imageKey(parsed?.image_key) ? [] : [{ type: 'text', text: '[image]' }];
  }
  if ((messageType === 'media' || messageType === 'file') && parseFeishuAttachments(messageType, rawContent).length) return [];
  if (messageType === 'post') return parsePost(parseJson(rawContent), mentions);
  return [{ type: 'text', text: PLACEHOLDERS[messageType] ?? `[unsupported message type: ${messageType}]` }];
};
