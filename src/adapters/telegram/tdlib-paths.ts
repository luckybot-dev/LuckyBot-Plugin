import type { TelegramConfig } from './config';

const DEFAULT_BOT_DIR = 'data/tdlib-bot';
const DEFAULT_USERBOT_DIR = 'data/tdlib-userbot';

export const resolveBotDataDir = (config: TelegramConfig): string =>
  config.botDataDir ?? DEFAULT_BOT_DIR;

export const resolveUserbotDataDir = (config: TelegramConfig): string =>
  config.userbotDataDir ?? DEFAULT_USERBOT_DIR;
