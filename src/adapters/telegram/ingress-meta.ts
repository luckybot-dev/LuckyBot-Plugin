import type { IngressMetadata } from '../../sdk/telegram';

export type { IngressMetadata, IngressTelegramMessage, IngressTelegramMessageEdit, IngressTelegramMessageDelete } from '../../sdk/telegram';

export const captureIngressMetadata = <T>(value: T): T & IngressMetadata => ({
  ...value,
  receivedAtMs: (value as T & Partial<IngressMetadata>).receivedAtMs ?? Date.now(),
  utcOffsetMin: (value as T & Partial<IngressMetadata>).utcOffsetMin ?? -new Date().getTimezoneOffset(),
});
