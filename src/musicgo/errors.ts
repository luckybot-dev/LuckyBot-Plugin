/** A failed MusicGo call, already reduced to a display-safe description. */
export class MusicGoError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MusicGoError';
  }
}

/**
 * Builds a function that removes every known secret from arbitrary text. Tool
 * results and wrapped HTTP errors pass through it as a last line of defence: the
 * token lives in the Authorization header only, but a buggy or hostile server
 * must not be able to echo it into the model context.
 */
export const createRedactor = (secrets: Array<string | undefined | null>): ((text: string) => string) => {
  const values = [...new Set(secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 4))];
  if (values.length === 0) return text => text;
  return text => values.reduce((current, secret) => current.split(secret).join('[redacted]'), text);
};

/** Short, safe description of a thrown fetch error (no URL, no headers). */
export const describeThrown = (error: unknown): string => {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
      return `${error.name} (${cause.code})`;
    }
    return error.name;
  }
  return typeof error === 'string' ? error : 'unknown error';
};
