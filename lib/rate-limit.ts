/**
 * Shared in-memory rate limiter for live (model-spending) requests.
 *
 * NOTE: per-instance only — on serverless each instance has its own counters
 * and they reset on cold start. This is a spend brake, not a hard guarantee.
 * Pair it with a spend limit in the Anthropic console, and move to a shared
 * store (e.g. Upstash/Vercel KV) if this ever needs to be strict.
 *
 * Limits (combined across /api/review and /api/workflow):
 *  - 3 live requests per minute per IP
 *  - AGENTLAB_DAILY_LIMIT live requests per day per instance (default 50)
 */

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 3;
const MAX_TRACKED_IPS = 10_000;

const hits = new Map<string, number[]>();
let dayKey = "";
let dayCount = 0;

function dailyLimit(): number {
  const raw = Number(process.env.AGENTLAB_DAILY_LIMIT);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 50;
}

function evictExpired(now: number): void {
  for (const [ip, times] of hits) {
    const recent = times.filter((t) => now - t < WINDOW_MS);
    if (recent.length === 0) hits.delete(ip);
    else if (recent.length !== times.length) hits.set(ip, recent);
  }
}

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; message: string };

export function checkRateLimit(ip: string): RateLimitResult {
  const now = Date.now();

  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    dayCount = 0;
  }
  if (dayCount >= dailyLimit()) {
    return {
      allowed: false,
      message:
        "Daily live-demo limit reached. Try a sample instead, or come back tomorrow.",
    };
  }

  if (hits.size > MAX_TRACKED_IPS) evictExpired(now);
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    hits.set(ip, recent);
    return {
      allowed: false,
      message:
        "Rate limit reached (3 live requests per minute). Wait a moment, or try a sample above.",
    };
  }
  recent.push(now);
  hits.set(ip, recent);
  dayCount += 1;
  return { allowed: true };
}

export function clientIp(req: Request): string {
  // On Vercel, x-forwarded-for is set by the platform. Take the first entry
  // and sanity-check its shape so a spoofed header can't bloat the Map keys.
  const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return /^[0-9a-fA-F.:]{3,45}$/.test(first) ? first : "unknown";
}
