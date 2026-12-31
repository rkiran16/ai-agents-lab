/** Error whose message is safe to show to API clients. Anything else is
 * logged server-side and replaced with a generic message. */
export class PublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicError";
  }
}

export function safeErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof PublicError) return err.message;
  console.error(err);
  return fallback;
}
