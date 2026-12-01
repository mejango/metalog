// @vitest-environment node
import {
  CLIENT_BURST,
  CLIENT_REFILL_PER_SECOND,
  GATED_WORK_TIMEOUT_MS,
  MAX_TRACKED_CLIENTS,
  SHED_RETRY_AFTER_SECONDS,
  clientKey,
  clientLimit,
  createGate,
  gatedResponse,
  retryAfterSeconds,
  turnedAway,
  unlessAborted,
} from "@/lib/request-limits";
import * as proxyModule from "@/proxy";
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
    for (const value of [
      null,
      "",
      "unknown",
      "203.0.113.7, 10.0.0.1",
      "a".repeat(50),
      "12345",
      "999.999.999.999",
      "dead.beef",
      "1.2.3.4:5678",
      "1.2.3",
      "[2001:db8::1]",
      "2001:db8::zz",
    ]) {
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

describe("createGate signal", () => {
  const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );

  it("frees the slot when the caller goes away", async () => {
    const gate = createGate(1);
    const caller = new AbortController();
    const held = gate(untilAborted, caller.signal);
    expect(await gate(async () => "shed")).toBeNull();
    caller.abort(new Error("client left"));
    await expect(held).rejects.toThrow("client left");
    expect(await gate(async () => "admitted")).toBe("admitted");
  });

  it("gives the work a signal even with no caller", async () => {
    const gate = createGate(1);
    expect(await gate(async (signal) => signal.aborted)).toBe(false);
  });

  it("allows one full indexer attempt (15 seconds) before giving up", () => {
    expect(GATED_WORK_TIMEOUT_MS).toBeGreaterThan(15_000);
    expect(GATED_WORK_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});

describe("gatedResponse", () => {
  const live = () => new AbortController().signal;

  it("answers 503 with Retry-After when shed, aborted or out of time, and throws the rest", async () => {
    const gate = createGate(1);
    const caller = new AbortController();
    const held = gatedResponse(gate, caller.signal, (signal) =>
      unlessAborted(new Promise(() => {}), signal),
    );
    const shed = await gatedResponse(gate, live(), async () => new Response("late"));
    expect(shed.status).toBe(503);
    expect(shed.headers.get("retry-after")).toBe(String(SHED_RETRY_AFTER_SECONDS));
    caller.abort();
    expect((await held).status).toBe(503);
    expect(await (await gatedResponse(gate, live(), async () => new Response("ok"))).text()).toBe(
      "ok",
    );
    await expect(
      gatedResponse(gate, live(), async () => Promise.reject(new Error("bug"))),
    ).rejects.toThrow("bug");
    expect((await gatedResponse(gate, live(), async () => new Response("ok"))).status).toBe(200);
  });
});

describe("unlessAborted", () => {
  it("passes a shared read through and stops waiting on abort", async () => {
    const live = new AbortController();
    expect(await unlessAborted(Promise.resolve("read"), live.signal)).toBe("read");
    await expect(unlessAborted(Promise.reject(new Error("down")), live.signal)).rejects.toThrow(
      "down",
    );
    const never = new Promise<string>(() => {});
    const waiting = unlessAborted(never, live.signal);
    live.abort(new Error("gone"));
    await expect(waiting).rejects.toThrow("gone");
    await expect(unlessAborted(never, live.signal)).rejects.toThrow("gone");
  });
});

describe("turnedAway", () => {
  it("is readable by a cross-origin caller and never cached", () => {
    for (const status of [429, 503] as const) {
      const response = turnedAway(status, 7);
      expect(response.status).toBe(status);
      expect(response.headers.get("retry-after")).toBe("7");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("access-control-expose-headers")).toBe("Retry-After");
    }
  });
});

describe("clientLimit", () => {
  it("never counts hashed build output", () => {
    const headers = from("203.0.113.60");
    for (let i = 0; i < CLIENT_BURST + 10; i++) {
      expect(clientLimit("/_next/static/chunks/main.js", headers)).toBeNull();
    }
    expect(clientLimit("/api/anything", headers)).toBeNull();
  });

  it("counts every other shape of path", () => {
    const paths = ["/eth:1", "/eth:1.0", "/eth:1.rsc", "/@name.eth", "/_next/image", "/logo.png"];
    paths.forEach((path, index) => {
      const headers = from(`203.0.113.${70 + index}`);
      for (let i = 0; i < CLIENT_BURST; i++) expect(clientLimit(path, headers)).toBeNull();
      expect(clientLimit(path, headers)?.status).toBe(429);
    });
  });
});

describe("proxy rate limit", () => {
  const { proxy } = proxyModule;
  const request = (ip?: string, path = "/eth:1") =>
    new NextRequest(`https://example.test${path}`, { headers: ip ? { "x-real-ip": ip } : {} });
  const status = async (ip?: string, path?: string) => (await proxy(request(ip, path)))?.status;

  it("has no matcher, so the limit sees every request", () => {
    expect("config" in proxyModule).toBe(false);
  });

  it("answers 429 with Retry-After past the burst, for that client only", async () => {
    for (let i = 0; i < CLIENT_BURST; i++) expect(await status("203.0.113.50")).not.toBe(429);
    const refused = await proxy(request("203.0.113.50"));
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(refused?.headers.get("cache-control")).toBe("no-store");
    expect(await status("203.0.113.51")).not.toBe(429);
  });

  it("limits a dynamic page, a dotted path, an RSC path and the image optimizer alike", async () => {
    const ip = "203.0.113.52";
    for (let i = 0; i < CLIENT_BURST; i++) await proxy(request(ip, "/api/healthz"));
    for (const path of [
      "/eth:1",
      "/eth:1.0",
      "/eth:1.rsc",
      "/_next/image?url=%2Fa.png&w=64&q=75",
    ]) {
      expect(await status(ip, path)).toBe(429);
    }
    expect(await status(ip, "/_next/static/chunks/main.js")).not.toBe(429);
  });

  it("does not limit a request with no edge address", async () => {
    for (let i = 0; i < CLIENT_BURST + 10; i++) expect(await status()).not.toBe(429);
  });
});
