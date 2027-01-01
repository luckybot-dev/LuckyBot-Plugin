import type { CanonicalAttachment, CanonicalIMEvent } from './canonical';
import type { AttachmentOptions, OpenAttachment } from './types';

// Trusted transport boundary, separate from ordinary feature plugins.
// An adapter receives neither a DB handle nor the resident chat context.
export interface AdapterEventSink {
  persist(event: CanonicalIMEvent): void;
  publish(event: CanonicalIMEvent, options?: { hydrateAltText?: boolean; notifyDriver?: boolean }): void;
  accept(event: CanonicalIMEvent, options?: { hydrateAltText?: boolean; notifyDriver?: boolean }): void;
}

export interface SendMessageAttachment {
  type: 'document' | 'photo' | 'video' | 'audio' | 'voice' | 'animation' | 'video_note';
  path: string;
  file_name?: string;
}

export type ModerationRejection =
  | 'disabled_chat'
  | 'unknown_message'
  | 'unsupported_chat'
  | 'protected_user'
  | 'message_limit'
  | 'missing_permissions'
  | 'unavailable_evidence'
  | 'sender_mismatch';

export type BanSpammerResult = {
  status: 'rejected';
  reason: ModerationRejection;
} | {
  status: 'completed' | 'partial';
  userId: string;
  banned: true;
  announcement: string;
  deletedMessageIds: number[];
  unavailableMessageIds: number[];
  notDeletableMessageIds: number[];
  failedMessageIds: number[];
};

// Driver-facing chat platform capabilities. Message IDs are canonical strings;
// any numeric conversion belongs inside the platform implementation. The driver
// tools resolve rendered aliases to canonical ids before calling these methods,
// so implementations never see an alias.
//
// Optional members are capabilities: when absent, the corresponding tools (or
// tool parameters) are not exposed to the model at all.
export interface DriverPlatform {
  // Platform name for prompts (`currentChannel`).
  name: 'telegram' | 'feishu';
  sendMessage: (
    chatId: string,
    text: string,
    replyToMessageId?: string,
    attachments?: SendMessageAttachment[],
  ) => Promise<{ messageId: string }>;
  setMessageReaction: (chatId: string, messageId: string, emoji: string | undefined) => Promise<void>;
  sendTypingAction: (chatId: string) => Promise<void>;
  // Called when a chat enters (true) / leaves (false) its debounce window, so the
  // host can run an active typing poll for large supergroups only while waiting.
  onDebounceStateChange: (chatId: string, isDebouncing: boolean) => void;
  // Gate for LLM-supplied message IDs before any platform API call.
  messageExists: (chatId: string, messageId: string) => boolean;
  // Inbound media: `download_file` and `read_image(file_id)`. Provided
  // together or not at all.
  loadMessageAttachments?: (chatId: string, messageId: string) => CanonicalAttachment[] | undefined;
  downloadMessageMedia?: (chatId: string, messageId: string, index: number) => Promise<Buffer | undefined>;
  // Only after Core resolves the current chat and authorizes the resource.
  openAttachment?: (id: string, attachment: CanonicalAttachment, options: AttachmentOptions) => ReturnType<OpenAttachment>;
  // Outbound media: exposes the `attachments` parameter on `send_message`.
  // Declared separately because a platform can support inbound downloads while
  // still being unable to send attachments (Feishu today).
  supportsOutboundAttachments?: boolean;
  banSpammer?: (chatId: string, messageId: string) => Promise<BanSpammerResult>;
}

// Lifecycle seams between startup and the configured chat platform. Exactly
// one platform runs per process.

// Bot identity is needed by Pipeline rendering before cold replay; platforms
// that learn it over the network (Feishu) load it in `prepare`.
export interface PlatformIdentity {
  prepare(): Promise<void>;
  botUserId(): string;
}

export interface PlatformRuntime {
  // Register live event handlers. Called once, after the Driver is attached.
  startIngress(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  // Best-effort work after the platform is live (e.g. Telegram media backfills).
  runPostStartup(): Promise<void>;
}

export interface PlatformAdapter {
  identity: PlatformIdentity;
  driver: DriverPlatform;
  runtime: PlatformRuntime;
}
