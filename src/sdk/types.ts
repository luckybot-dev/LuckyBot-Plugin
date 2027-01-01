export const CURRENT_SDK_VERSION = 1;

export interface PluginLogger {
  log(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
  withFields(fields: Record<string, unknown>): PluginLogger;
  withError(error: unknown): PluginLogger;
}

export interface HttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  body: unknown;
  params?: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer | Record<string, unknown>;
}

export type HttpHandler = (req: HttpRequest) => Promise<HttpResponse | void> | HttpResponse | void;

export interface HttpRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | '*';
  path: string;
  handler: HttpHandler;
}

export interface ChatPublishOptions {
  kind?: string;
  text: string;
  wake?: boolean;
}

export interface PromptHint {
  placement: 'system' | 'lateBinding';
  text: string;
}

export interface PluginToolResult {
  content: string;
  requiresFollowUp?: boolean;
}

/**
 * Opt-in for slow tools. If `execute` has not settled after `afterMs`, the host
 * moves the still-running call into a background task bounded by `timeoutMs`
 * and returns a task id to the model at once; the result reaches the chat later
 * as a runtime event that wakes the bot. A call that settles in time returns
 * inline, exactly as without this field.
 */
export interface PluginToolBackground {
  /** Suppress arguments in background task descriptions for sensitive tools. */
  hideArguments?: boolean;
  afterMs: number;
  timeoutMs: number;
}

export interface PluginTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  background?: PluginToolBackground;
  /**
   * `signal` is passed only for tools that declare `background` and aborts when
   * the host abandons the call (timeout, cancellation, shutdown). Honouring it
   * is optional; an ignored abort just discards the late result.
   */
  execute(input: unknown, signal?: AbortSignal): Promise<PluginToolResult> | PluginToolResult;
}

export interface PluginSceneDefinition {
  id: string;
  hint?: string;
  idleTimeoutMs?: number;
}

// Granted only to a specific plugin in a specific chat. An attachment reader
// accepts no chat id, URL, local path, platform resource key or client.
export class AttachmentError extends Error {
  constructor(readonly code: 'size_limit' | 'start_outside') {
    super(code === 'size_limit' ? 'Attachment too large' : 'Start outside attachment');
  }
}

export interface AttachmentOptions {
  startSec?: number;
  kind: 'video';
  maxBytes: number;
  signal: AbortSignal;
}

export type OpenAttachment = (messageId: string, options: AttachmentOptions) => Promise<{
  stream: import('node:stream').Readable;
  mimeType: string;
  duration?: number;
}>;

export interface ChatCapabilities {
  media: { openAttachment?: OpenAttachment };
}

export interface PluginExtensionPoints {
  tools?: PluginTool[] | ((chatId: string, chatPluginConfig?: unknown, capabilities?: ChatCapabilities) => PluginTool[] | undefined);
  memoryBackend?: unknown;
  mediaResolvers?: unknown[];
  httpRoutes?: HttpRoute[];
  scenes?: PluginSceneDefinition[];
  promptHints?: (chatId: string) => PromptHint[] | undefined;
  /**
   * Strips secrets from every text part the host sends to a model (system
   * prompt, messages, tool-call arguments, tool results). Must be pure, sync
   * and deterministic: the same input always yields the same output, with no
   * I/O and no state that changes between calls. Return the input unchanged
   * when there is nothing to remove. Global, not per chat: the host composes
   * the functions of all active plugins that declare it. Images, persisted
   * events and turn responses are never passed through it.
   */
  redactText?: (text: string) => string;
  /**
   * Shadow companion of `redactText`: describes what `redactText` would remove
   * without changing anything. Same purity rules. The host aggregates the hits
   * per model request and logs them at debug level; it never receives, and
   * must never be given, the matched text itself.
   */
  inspectText?: (text: string) => RedactionHit[];
}

export interface RedactionHit {
  kind: string;
  length: number;
  /** Short digest of the matched text (8 hex characters), for telling repeats apart. */
  hash: string;
}

export interface PluginCapabilities {
  callModel(
    modelName: string,
    prompt: string | { system?: string; user: string },
    options?: { timeoutSec?: number; dumpId?: string },
  ): Promise<string>;

  ask(
    chatId: string,
    options: {
      question: string;
      choices: string[];
      timeoutMs?: number;
    },
  ): Promise<{ choice: string; reason?: string }>;

  isEnabledForChat?(chatId: string): boolean;

  http: {
    route(route: HttpRoute): void;
  };

  chat: {
    publish(chatId: string, options: ChatPublishOptions): Promise<void> | void;
  };

  scene: {
    enter(chatId: string, sceneId: string): void;
    exit(chatId: string, sceneId: string): void;
    note(chatId: string, sceneId: string, text: string | null): void;
  };

  storage: {
    rootDir: string;
  };

  log: PluginLogger;

  redactModelText?(text: string): string;

  media: {
    send(chatId: string, media: { kind: 'image' | 'audio'; [key: string]: unknown }): Promise<void>;
  };
}

export interface PluginContext<TConfig = unknown> {
  config: TConfig;
  capabilities: PluginCapabilities;
  isEnabledForChat?(chatId: string): boolean;
}

export interface PluginDefinition<TConfig = unknown> {
  id: string;
  sdkVersion: number;
  configSchema?: unknown;
  contributes?: PluginExtensionPoints;
  setup(ctx: PluginContext<TConfig>): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export const definePlugin = <TConfig = unknown>(
  def: PluginDefinition<TConfig>,
): PluginDefinition<TConfig> => def;
