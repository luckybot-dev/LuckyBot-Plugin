export type { BanSpammerResult, ModerationRejection } from '../../sdk/adapter';

export interface ModerationApi {
  inspectMembers(chatId: string, userId: string): Promise<{
    canModerate: boolean;
    targetStatus: 'member' | 'banned' | 'protected';
  }>;
  inspectMessage(chatId: string, messageId: number): Promise<{
    senderId: string | undefined;
    date: number;
    canDelete: boolean;
  } | undefined>;
  ban(chatId: string, userId: string): Promise<void>;
  deleteMessage(chatId: string, messageId: number): Promise<void>;
}
