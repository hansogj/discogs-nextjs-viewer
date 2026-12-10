// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionRelease, WantlistRelease } from "./types";

type Discogs = typeof import("./discogs");

// The rate limiter keeps its state (interval, last request time) in module
// scope, so every test loads a fresh copy of the module.
let discogs: Discogs;
let fetchMock: ReturnType<typeof vi.fn>;
/** Fake-clock time (ms) of each fetch call, in order. */
let callTimes: number[];

const T0 = Date.parse("2026-01-01T00:00:00Z");

const res = (
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    statusText: `status ${status}`,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** Queue responses (or errors) for successive fetch calls. */
const respond = (...queue: (Response | Error)[]) => {
  fetchMock.mockImplementation(async () => {
    callTimes.push(Date.now());
    const next = queue.shift();
    if (!next) throw new Error("test: no more queued responses");
    if (next instanceof Error) throw next;
    return next;
  });
};

/** Run all fake timers until the promise settles, then return its result. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.runAllTimersAsync();
  const result = await outcome;
  if (!result.ok) throw result.error;
  return result.value;
}

const gaps = () => callTimes.slice(1).map((t, i) => t - callTimes[i]);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  callTimes = [];
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  discogs = await import("./discogs");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("authentication headers", () => {
  it("signs OAuth requests and sends a User-Agent", async () => {
    respond(res(200, { id: 1 }));
    await settle(
      discogs.getRelease(1, { oauth_token: "tok", oauth_token_secret: "sec" }),
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.discogs.com/releases/1");
    expect(init.headers.Authorization).toMatch(/^OAuth /);
    expect(init.headers.Authorization).toContain('oauth_token="tok"');
    expect(init.headers["User-Agent"]).toBe("DiscogsNextJSViewer/1.0");
  });

  it("uses the Discogs token scheme for a plain token", async () => {
    respond(res(200, { id: 1 }));
    await settle(discogs.getRelease(1, "plain-token"));
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(
      "Discogs token=plain-token",
    );
  });
});

describe("adaptive rate limiter", () => {
  it("spaces consecutive requests at least 2s apart", async () => {
    respond(res(200), res(200), res(200));
    await settle(discogs.getRelease(1, "t"));
    await settle(discogs.getRelease(2, "t"));
    await settle(discogs.getRelease(3, "t"));
    expect(gaps()).toEqual([2000, 2000]);
  });

  it("keeps 2s spacing for concurrent requests", async () => {
    // processWantlist and addMasterInfoToCollection run two at a time.
    respond(res(200), res(200), res(200));
    await settle(
      Promise.all([
        discogs.getRelease(1, "t"),
        discogs.getRelease(2, "t"),
        discogs.getRelease(3, "t"),
      ]),
    );
    expect(gaps()).toEqual([2000, 2000]);
  });

  it("keeps spacing when a retry overlaps a concurrent request", async () => {
    // A retry must not move the limiter back past a slot that a concurrent
    // request has already reserved.
    respond(res(503), res(200), res(200));
    await settle(
      Promise.all([discogs.getRelease(1, "t"), discogs.getRelease(2, "t")]),
    );
    for (const gap of gaps()) expect(gap).toBeGreaterThanOrEqual(2000);
  });

  it("does not wait when the last request was long enough ago", async () => {
    respond(res(200), res(200));
    await settle(discogs.getRelease(1, "t"));
    vi.setSystemTime(Date.now() + 5000);
    await settle(discogs.getRelease(2, "t"));
    expect(gaps()).toEqual([5000]);
  });

  it("backs off 10s on a 429, then waits the doubled interval", async () => {
    respond(res(429), res(200, { id: 1 }));
    const release = await settle(discogs.getRelease(1, "t"));

    expect(release).toEqual({ id: 1 });
    // 10s rate-limit backoff, then the interval (now 4s) since the reset.
    expect(gaps()).toEqual([14_000]);
  });

  it("waits longer when Retry-After asks for more than the backoff", async () => {
    respond(res(429, {}, { "Retry-After": "30" }), res(200));
    await settle(discogs.getRelease(1, "t"));
    expect(gaps()).toEqual([30_000 + 4000]);
  });

  it("ignores a Retry-After shorter than the backoff", async () => {
    respond(res(429, {}, { "Retry-After": "1" }), res(200));
    await settle(discogs.getRelease(1, "t"));
    expect(gaps()).toEqual([10_000 + 4000]);
  });

  it("speeds back up by 25% per success, down to 2s", async () => {
    respond(res(429), res(200), res(200), res(200), res(200));
    await settle(discogs.getRelease(1, "t")); // 429 → 4s, success → 3s
    await settle(discogs.getRelease(2, "t")); // waits 3s, → 2.25s
    await settle(discogs.getRelease(3, "t")); // waits 2.25s, → 2s
    await settle(discogs.getRelease(4, "t")); // waits 2s
    expect(gaps().slice(1)).toEqual([3000, 2250, 2000]);
  });

  it("caps the interval at 60s", async () => {
    // Six 429s would double 2s to 128s without the cap. The success on the
    // 7th attempt lowers the capped 60s by 25% to 45s.
    respond(
      res(429),
      res(429),
      res(429),
      res(429),
      res(429),
      res(429),
      res(200),
      res(200),
    );
    await settle(discogs.getRelease(1, "t"));
    await settle(discogs.getRelease(2, "t"));
    expect(gaps().at(-1)).toBe(45_000);
  });
});

describe("retries", () => {
  it("fails at once, without retrying, when no auth is given", async () => {
    respond(res(200));
    const outcome = discogs.getRelease(1, undefined as unknown as string).then(
      () => "resolved",
      (e: Error) => e.message,
    );
    // Advance less than one retry backoff: a fail-fast call settles anyway.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(
      Promise.race([outcome, Promise.resolve("still pending")]),
    ).resolves.toBe("No authentication token provided for Discogs API call.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a 5xx after 2s without slowing the limiter", async () => {
    respond(res(503), res(200), res(200));
    await settle(discogs.getRelease(1, "t"));
    await settle(discogs.getRelease(2, "t"));
    // 2s server backoff + 2s interval, then the interval is still 2s.
    expect(gaps()).toEqual([4000, 2000]);
  });

  it("doubles the backoff on each attempt", async () => {
    respond(res(500), res(500), res(500), res(200));
    await settle(discogs.getRelease(1, "t"));
    expect(gaps()).toEqual([2000 + 2000, 4000 + 2000, 8000 + 2000]);
  });

  it("retries a 401, which Discogs sometimes returns transiently", async () => {
    respond(res(401), res(200, { id: 1 }));
    await expect(settle(discogs.getRelease(1, "t"))).resolves.toEqual({
      id: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a network error after 2s", async () => {
    respond(new TypeError("fetch failed"), res(200, { id: 1 }));
    await expect(settle(discogs.getRelease(1, "t"))).resolves.toEqual({
      id: 1,
    });
    expect(gaps()).toEqual([2000]);
  });

  it("does not retry other 4xx errors", async () => {
    respond(res(404));
    await expect(settle(discogs.getRelease(1, "t"))).rejects.toThrow(
      "Discogs API error: 404",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after 8 attempts with the last error", async () => {
    respond(...Array.from({ length: 8 }, () => res(429)));
    await expect(settle(discogs.getRelease(1, "t"))).rejects.toThrow(
      "Discogs API rate limit error: 429",
    );
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });
});

describe("pagination", () => {
  const page = (
    n: number,
    pages: number,
    releases: Partial<CollectionRelease>[],
  ) =>
    res(200, {
      pagination: {
        page: n,
        pages,
        urls:
          n < pages ? { next: `https://api.discogs.com/next/${n + 1}` } : {},
      },
      releases,
    });

  it("follows next links and reports progress and partial results", async () => {
    respond(page(1, 2, [{ id: 1 }, { id: 2 }]), page(2, 2, [{ id: 3 }]));
    const onProgress = vi.fn<(p: unknown) => void>();
    const onPage = vi.fn<(list: CollectionRelease[]) => void>();

    const { items, fullFetch } = await settle(
      discogs.getFullCollection(
        "me",
        "t",
        onProgress,
        undefined,
        undefined,
        onPage,
      ),
    );

    expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
    expect(fullFetch).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toContain(
      "/users/me/collection/folders/0/releases?sort=added&sort_order=desc&per_page=100",
    );
    expect(fetchMock.mock.calls[1][0]).toBe("https://api.discogs.com/next/2");
    expect(onProgress.mock.calls.map(([p]) => p)).toEqual([
      { page: 1, pages: 2, resource: "collection" },
      { page: 2, pages: 2, resource: "collection" },
    ]);
    // onPage gets the cumulative list after each page.
    expect(onPage.mock.calls.map(([list]) => list.length)).toEqual([2, 3]);
  });

  it("stops at the first item added on or before stopAtDate", async () => {
    respond(
      page(1, 2, [
        { id: 1, date_added: "2026-03-01T00:00:00Z" },
        { id: 2, date_added: "2026-02-01T00:00:00Z" },
        { id: 3, date_added: "2026-01-01T00:00:00Z" },
      ]),
    );
    const { items, fullFetch } = await settle(
      discogs.getFullCollection("me", "t", undefined, "2026-02-01T00:00:00Z"),
    );
    expect(items.map((i) => i.id)).toEqual([1]);
    expect(fullFetch).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops once the limit is reached", async () => {
    respond(
      page(1, 3, [{ id: 1 }, { id: 2 }]),
      page(2, 3, [{ id: 3 }, { id: 4 }]),
    );
    const { items } = await settle(
      discogs.getFullCollection("me", "t", undefined, undefined, 3),
    );
    expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops on an empty page", async () => {
    respond(page(1, 5, []));
    const { items } = await settle(discogs.getFullCollection("me", "t"));
    expect(items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("detail enrichment", () => {
  const item = (id: number, masterId = 0) =>
    ({
      id,
      instance_id: id,
      basic_information: {
        id,
        master_id: masterId,
        cover_image: `cover-${id}.jpg`,
        title: `Title ${id}`,
      },
    }) as unknown as CollectionRelease;

  it("adds release details and keeps going when one fetch fails", async () => {
    respond(
      res(200, { id: 1, genres: ["Rock"], styles: ["Prog"], notes: "n" }),
      res(404),
    );
    const onProgress = vi.fn();

    const result = await settle(
      discogs.fetchAndAddDetailsToReleases(
        [item(1), item(2)],
        "t",
        "collection_details",
        onProgress,
      ),
    );

    expect(result[0].details).toEqual({
      extraartists: undefined,
      notes: "n",
      styles: ["Prog"],
      genres: ["Rock"],
    });
    expect(result[1].details).toBeUndefined();
    expect(onProgress).toHaveBeenLastCalledWith({
      processed: 2,
      total: 2,
      resource: "collection_details",
    });
  });

  it("uses the master's primary image for wantlist items", async () => {
    respond(
      res(200, {
        id: 10,
        year: 1972,
        images: [
          { type: "secondary", uri: "back.jpg" },
          { type: "primary", uri: "front.jpg" },
        ],
      }),
    );
    const [processed] = await settle(
      discogs.processWantlist(
        [item(1, 10)] as unknown as WantlistRelease[],
        "t",
      ),
    );
    expect(processed.master_cover_image).toBe("front.jpg");
    expect(processed.master_year).toBe(1972);
  });

  it("falls back to the item's cover without a master or on failure", async () => {
    respond(res(404));
    const result = await settle(
      discogs.processWantlist(
        [item(1, 0), item(2, 20)] as unknown as WantlistRelease[],
        "t",
      ),
    );
    expect(result.map((r) => r.master_cover_image)).toEqual([
      "cover-1.jpg",
      "cover-2.jpg",
    ]);
    // Only the item with a master triggers a request.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("adds master_year to collection items and reports every item", async () => {
    respond(res(200, { id: 10, year: 1969, images: [] }));
    const onProgress = vi.fn();
    const result = await settle(
      discogs.addMasterInfoToCollection(
        [item(1, 10), item(2, 0)],
        "t",
        onProgress,
      ),
    );
    expect(result[0].master_year).toBe(1969);
    expect(result[1].master_year).toBeUndefined();
    expect(onProgress).toHaveBeenCalledTimes(2);
  });
});
