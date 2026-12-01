// @vitest-environment node
import {
  CLIENT_BURST,
  CLIENT_REFILL_PER_SECOND,
  MAX_TRACKED_CLIENTS,
  clientKey,
  clientLimit,
  createGate,
  retryAfterSeconds,
} from "@/lib/request-limits";
import { proxy } from "@/proxy";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

const from = (ip: string | null, extra: Record<string, string> = {}) =>
  new Headers({ ...(ip === null ? {} : { "x-real-ip": ip }), ...extra });

describe("clientKey", () => {
  it("reads the address Railway's edge writes", () => {
    expect(clientKey(from("203.0.113.7"))).toBe("203.0.113.7");
    expect(clientKey(from(" 2001:DB8::1 "))).toBe("2001:db8::1");
  });

  it("never trusts X-Forwarded-For, which a client can send", () => {
    expect(clientKey(from(null, { "x-forwarded-for": "203.0.113.7" }))).toBeNull();
    expect(clientKey(from("198.51.100.2", { "x-forwarded-for": "203.0.113.7" }))).toBe(
      "198.51.100.2",
    );
  });

  it("does not limit when the header is missing or is not an address", () => {
    for (const value of [null, "", "unknown", "203.0.113.7, 10.0.0.1", "a".repeat(50), "12345"]) {
      expect(clientKey(from(value))).toBeNull();
    }
  });
});

describe("retryAfterSeconds", () => {
  it("allows the burst, then refuses with the wait until the next token", () => {
    const seen = new Map();
    for (let i = 0; i < CLIENT_BURST; i++) expect(retryAfterSeconds("a", 0, seen)).toBe(0);
    expect(retryAfterSeconds("a", 0, seen)).toBe(1);
    // A second client is untouched by the first one's exhaustion.
    expect(retryAfterSeconds("b", 0, seen)).toBe(0);
  });

  it("refills at the sustained rate and never past the burst", () => {
    const seen = new Map();
    for (let i = 0; i < CLIENT_BURST; i++) retryAfterSeconds("a", 0, seen);
    // One second buys exactly the refill rate.
    for (let i = 0; i < CLIENT_REFILL_PER_SECOND; i++)
      expect(retryAfterSeconds("a", 1_000, seen)).toBe(0);
    expect(retryAfterSeconds("a", 1_000, seen)).toBeGreaterThan(0);
    // A day idle is still only one burst.
    const later = 86_400_000;
    for (let i = 0; i < CLIENT_BURST; i++) expect(retryAfterSeconds("a", later, seen)).toBe(0);
    expect(retryAfterSeconds("a", later, seen)).toBeGreaterThan(0);
  });

  it("holds the incident crawler to the refill rate", () => {
    const seen = new Map();
    let served = 0;
    // 15 req/s for ten minutes from one address.
    for (let i = 0; i < 15 * 600; i++) if (!retryAfterSeconds("a", (i * 1000) / 15, seen)) served++;
    expect(served).toBeLessThanOrEqual(CLIENT_BURST + CLIENT_REFILL_PER_SECOND * 600);
    expect(served).toBeLessThan(0.3 * 15 * 600);
  });

  it("bounds its own memory, dropping the least recently seen client", () => {
    const seen = new Map();
    retryAfterSeconds("first", 0, seen);
    retryAfterSeconds("second", 0, seen);
    retryAfterSeconds("first", 0, seen); // seen again, so 'second' is now oldest
    for (let i = 0; i < MAX_TRACKED_CLIENTS * 2; i++) {
      retryAfterSeconds(`c${i}`, 0, seen);
      if (i === MAX_TRACKED_CLIENTS - 2) {
        expect(seen.has("first")).toBe(true);
        expect(seen.has("second")).toBe(false);
      }
    }
    expect(seen.size).toBe(MAX_TRACKED_CLIENTS);
  });
});

describe("createGate", () => {
  it("sheds work past the limit and admits again once a slot frees", async () => {
    const gate = createGate(2);
    const release: Array<() => void> = [];
    const hold = () => new Promise<string>((resolve) => release.push(() => resolve("done")));
    const first = gate(hold);
    const second = gate(hold);
    let started = false;
    expect(await gate(async () => (started = true))).toBeNull();
    expect(started).toBe(false);
    release[0]();
    expect(await first).toBe("done");
    expect(await gate(async () => "admitted")).toBe("admitted");
    release[1]();
    await second;
  });

  it("frees the slot when the work throws", async () => {
    const gate = createGate(1);
    await expect(gate(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await gate(async () => "next")).toBe("next");
  });
});

describe("clientLimit", () => {
  it("never counts build output or dotted paths", () => {
    const headers = from("203.0.113.60");
    for (let i = 0; i < CLIENT_BURST + 10; i++) {
      expect(clientLimit("/_next/static/chunks/main.js", headers)).toBeNull();
      expect(clientLimit("/robots.txt", headers)).toBeNull();
    }
    expect(clientLimit("/api/anything", headers)).toBeNull();
  });
});

describe("proxy rate limit", () => {
  const request = (ip?: string) =>
    new NextRequest("https://example.test/eth:1", { headers: ip ? { "x-real-ip": ip } : {} });
  const status = async (ip?: string) => (await proxy(request(ip)))?.status;

  it("answers 429 with Retry-After past the burst, for that client only", async () => {
    for (let i = 0; i < CLIENT_BURST; i++) expect(await status("203.0.113.50")).not.toBe(429);
    const refused = await proxy(request("203.0.113.50"));
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(refused?.headers.get("cache-control")).toBe("no-store");
    expect(await status("203.0.113.51")).not.toBe(429);
  });

  it("does not limit a request with no edge address", async () => {
    for (let i = 0; i < CLIENT_BURST + 10; i++) expect(await status()).not.toBe(429);
  });
});
