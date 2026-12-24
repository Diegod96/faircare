import { isIP } from "node:net";
import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";

const WINDOW_MS = 60_000;

/** Reads a whole-number setting; unset or blank means `fallback`, anything invalid throws. */
function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: 0 | 1): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be a ${min === 0 ? "non-negative" : "positive"} integer.`);
  }
  return value;
}

export function readRateLimitConfig(env: NodeJS.ProcessEnv) {
  return {
    perClient: readInteger(env, "FAIRCARE_AI_RATE_LIMIT_PER_MINUTE", 10, 1),
    global: readInteger(env, "FAIRCARE_AI_GLOBAL_RATE_LIMIT_PER_MINUTE", 60, 1),
    trustProxyHops: readInteger(env, "FAIRCARE_TRUST_PROXY_HOPS", 0, 0),
  };
}

/**
 * The caller's address. Each trusted proxy appends one X-Forwarded-For entry, so only the entry
 * `trustProxyHops` from the right is believed. A missing, short, or malformed header falls back to
 * the socket address, and callers with no socket (Vercel, `app.request()`) share one bucket.
 */
export function clientKey(c: Context, trustProxyHops: number): string {
  if (trustProxyHops > 0) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-trustProxyHops)?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  const bindings = c.env as Partial<HttpBindings> | undefined;
  return bindings?.incoming?.socket?.remoteAddress ?? "unknown";
}

/**
 * Sliding one-minute limit, per client and for the whole process. Only accepted requests are
 * stored, so the log never exceeds the global limit however many addresses call, and nothing is
 * evicted before it expires.
 */
export function createRateLimiter(limits: { perClient: number; global: number }) {
  const accepted: { client: string; at: number }[] = [];
  return {
    accepted: accepted as readonly { client: string; at: number }[],
    /** Records the request and returns null, or returns the whole seconds to wait. */
    check(client: string): number | null {
      const now = performance.now();
      while (accepted[0] && accepted[0].at + WINDOW_MS <= now) accepted.shift();
      const own = accepted.filter((entry) => entry.client === client);
      const blocker =
        own.length >= limits.perClient
          ? own[0]
          : accepted.length >= limits.global
            ? accepted[0]
            : undefined;
      if (blocker) return Math.ceil((blocker.at + WINDOW_MS - now) / 1000);
      accepted.push({ client, at: now });
      return null;
    },
  };
}
