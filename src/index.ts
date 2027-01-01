import { cronPlugin } from './cron';
import { musicgoPlugin } from './musicgo';
import { redactPlugin } from './redact';
import { tavernPlugin } from './tavern';
import { videoPlugin } from './video';
import { webPlugin } from './web';

export * from './sdk';
export * from './cron';
export * from './musicgo';
export * from './redact';
export * from './tavern';
export * from './video';
export * from './web';
export { liarsBarModule } from './games/liars-bar';

export const plugins = [
  cronPlugin,
  musicgoPlugin,
  redactPlugin,
  tavernPlugin,
  videoPlugin,
  webPlugin,
] as const;
