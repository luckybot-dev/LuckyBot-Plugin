import { cronPlugin } from './cron';
import { musicgoPlugin } from './musicgo';
import { redactPlugin } from './redact';
import { shopPlugin } from './shop';
import { tavernPlugin } from './tavern';
import { webPlugin } from './web';

export * from './sdk';
export * from './cron';
export * from './musicgo';
export * from './redact';
export * from './shop';
export * from './tavern';
export * from './web';
export { liarsBarModule } from './games/liars-bar';

export const plugins = [
  cronPlugin,
  musicgoPlugin,
  redactPlugin,
  shopPlugin,
  tavernPlugin,
  webPlugin,
] as const;
