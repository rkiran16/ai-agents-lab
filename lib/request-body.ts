import { PublicError } from "./errors";

const MAX_BODY_BYTES = 16_384;

/** Reads and JSON-parses a request body with a hard size cap. */
export async function readJsonBody(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PublicError("Request body too large.");
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new PublicError("Request body too large.");
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new PublicError("Request body must be valid JSON.");
  }
}
