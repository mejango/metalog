/**
 * What one client, and the expensive routes, may ask of this server.
 *
 * Nothing sits in front of the container but Railway's edge, which neither
 * caches nor rate limits here, so one crawler at about 15 req/s once made 93%
 * of all requests for hours. Every threshold lives in this module; the proxy
 * and the routes only call it.
 */

import { isIP } from "node:net";

/**
 * Requests one client may make at once. A project page view makes 9 to 16
 * requests the proxy sees (the document, link prefetches, API reads), so this
 * is about 15 page views landing together from one shared address.
 */
export const CLIENT_BURST = 240;

/**
 * Sustained requests per second per client. An open tab polls about 0.13
 * req/s, so this is about 30 idle tabs behind one address, or a fresh page
 * view every four seconds. It is roughly a quarter of the crawler's rate.
 */
export const CLIENT_REFILL_PER_SECOND = 4;

/** Buckets kept. The least recently seen client is dropped past this. */
export const MAX_TRACKED_CLIENTS = 10_000;

/** Project card renders in flight; each can hold a logo of up to 8 MB. */
export const OG_MAX_IN_FLIGHT = 8;

/** What a shed render tells the caller to wait. */
export const SHED_RETRY_AFTER_SECONDS = 5;

/**
 * The longest a gated request may wait on its upstream reads before it gives
 * its slot back. The indexer alone can take 15 seconds an attempt.
 */
export const GATED_WORK_TIMEOUT_MS = 20_000;

/**
 * The client's address as Railway's edge reports it, or null.
 *
 * The socket peer is Railway's own 100.64.0.0/10 hop. `X-Real-IP` is the
 * header Railway documents for the client address and writes at the edge.
 * `X-Forwarded-For` is not read: Railway's own answers disagree on whether a
 * client-sent value survives in it. Null (local runs, the container
 * healthcheck, anything malformed) means "do not limit", so a platform change
 * can never put every visitor in one bucket.
 */
export function clientKey(headers: Headers): string | null {
  const ip = headers.get("x-real-ip")?.trim() ?? "";
  return isIP(ip) ? ip.toLowerCase() : null;
}

type Bucket = { tokens: number; at: number };

// ponytail: one process. Each replica keeps its own buckets, so N replicas
// allow N times the rate; move this to a shared store or the edge if the
// service is ever scaled out. IPv6 is keyed per address, not per /64; Railway's
// edge is IPv4-only for this domain today.
const buckets = new Map<string, Bucket>();

/**
 * Spends one request from the client's bucket. Returns 0 when the request may
 * proceed, otherwise the whole seconds until the next one may.
 */
export function retryAfterSeconds(
  key: string,
  now: number = Date.now(),
  seen: Map<string, Bucket> = buckets,
): number {
  const last = seen.get(key);
  const tokens = last
    ? Math.min(
        CLIENT_BURST,
        last.tokens + (Math.max(0, now - last.at) / 1000) * CLIENT_REFILL_PER_SECOND,
      )
    : CLIENT_BURST;
  // Re-inserting keeps the Map ordered least recently seen first, which is
  // what the bound below evicts.
  seen.delete(key);
  if (seen.size >= MAX_TRACKED_CLIENTS) {
    const oldest = seen.keys().next();
    if (!oldest.done) seen.delete(oldest.value);
  }
  const allowed = tokens >= 1;
  seen.set(key, { tokens: allowed ? tokens - 1 : tokens, at: now });
  return allowed ? 0 : Math.ceil((1 - tokens) / CLIENT_REFILL_PER_SECOND);
}

/**
 * Runs at most `max` pieces of work at once and sheds the rest: `null` means
 * the work was not started. This bounds the work whatever number of addresses
 * the requests come from.
 *
 * The work receives a signal that aborts when the caller's does (the client
 * went away) or after GATED_WORK_TIMEOUT_MS, so a slot cannot be held by a
 * request nobody is waiting for. The slot is freed when the work settles, so
 * the work must stop on that signal: pass it to its own fetches, and wait on
 * shared reads with `unlessAborted`.
 */
export function createGate(max: number) {
  let inFlight = 0;
  return async function gate<T>(
    work: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal,
  ): Promise<T | null> {
    if (inFlight >= max) return null;
    inFlight++;
    const limit = AbortSignal.timeout(GATED_WORK_TIMEOUT_MS);
    try {
      return await work(caller ? AbortSignal.any([caller, limit]) : limit);
    } finally {
      inFlight--;
    }
  };
}

/**
 * A gated route's answer: the work's response, or 503 with Retry-After when
 * the gate is full, the client went away or the time ran out. Any other
 * failure is the route's own and is thrown.
 */
export async function gatedResponse(
  gate: ReturnType<typeof createGate>,
  caller: AbortSignal,
  work: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  let stopped: AbortSignal | undefined;
  try {
    const response = await gate((signal) => {
      stopped = signal;
      return work(signal);
    }, caller);
    return response ?? turnedAway(503, SHED_RETRY_AFTER_SECONDS);
  } catch (error) {
    if (stopped?.aborted) return turnedAway(503, SHED_RETRY_AFTER_SECONDS);
    throw error;
  }
}

/**
 * Waits for a read this request shares with others, and so may not cancel,
 * but no longer than the signal allows. The read carries on for its other
 * waiters; this request stops holding anything for it.
 */
export function unlessAborted<T>(shared: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The answer for a request turned away: 429 for a client, 503 for a route.
 * Readable from any origin, so a public API's cross-origin caller sees the
 * status and the wait instead of a CORS failure. It carries nothing else.
 */
export function turnedAway(status: 429 | 503, retryAfter: number): Response {
  return new Response(status === 429 ? "Too many requests. Try again shortly.\n" : null, {
    status,
    headers: {
      "Retry-After": String(retryAfter),
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Retry-After",
    },
  });
}

/**
 * The proxy's first step: the 429 for a client past its allowance, or null to
 * carry on. This is the only place that decides which paths are counted, so a
 * proxy must not narrow itself with a matcher. Everything is counted except
 * hashed build output under `/_next/static/`: pages, API routes, RSC requests,
 * public files and `/_next/image` all spend a request, whatever their shape.
 */
export function clientLimit(pathname: string, headers: Headers): Response | null {
  if (pathname.startsWith("/_next/static/")) return null;
  const client = clientKey(headers);
  const wait = client ? retryAfterSeconds(client) : 0;
  return wait ? turnedAway(429, wait) : null;
}
