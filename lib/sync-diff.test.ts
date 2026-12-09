import { describe, expect, it } from "vitest";
import {
  PRICE_CACHE_TTL_MS,
  buildSyncInfo,
  diffCollection,
  diffWantlist,
  mergeCollection,
  mergeWantlist,
  selectPriceCandidates,
} from "./sync-diff";
import type {
  BasicInformation,
  CollectionRelease,
  ProcessedWantlistItem,
  WantlistPrice,
  WantlistRelease,
} from "./types";

const basic = (o: Partial<BasicInformation> = {}): BasicInformation => ({
  id: 1,
  master_id: 0,
  master_url: "",
  resource_url: "",
  thumb: "",
  cover_image: "cover.jpg",
  title: "Title",
  year: 1970,
  formats: [],
  labels: [],
  artists: [],
  ...o,
});

const coll = (
  instance_id: number,
  o: Partial<CollectionRelease> & { masterId?: number } = {},
): CollectionRelease => {
  const { masterId, ...rest } = o;
  return {
    id: instance_id * 10,
    instance_id,
    date_added: "2026-01-01T00:00:00Z",
    rating: 0,
    folder_id: 1,
    basic_information: basic({
      id: instance_id * 10,
      master_id: masterId ?? 0,
    }),
    ...rest,
  };
};

const want = (
  id: number,
  o: Partial<WantlistRelease> & { masterId?: number } = {},
): WantlistRelease => {
  const { masterId, ...rest } = o;
  return {
    id,
    resource_url: "",
    rating: 0,
    date_added: "2026-01-01T00:00:00Z",
    basic_information: basic({
      id,
      master_id: masterId ?? 0,
      cover_image: `cover-${id}.jpg`,
    }),
    ...rest,
  };
};

const processed = (
  id: number,
  o: Partial<ProcessedWantlistItem> & { masterId?: number } = {},
): ProcessedWantlistItem => {
  const { masterId, ...rest } = o;
  return {
    ...want(id, { masterId }),
    master_cover_image: `master-${id}.jpg`,
    ...rest,
  };
};

const details = { genres: ["Rock"] };

describe("diffCollection", () => {
  it("treats everything as new on a first sync", () => {
    const api = [coll(1), coll(2)];
    const { newItems, removedCount } = diffCollection(api, []);
    expect(newItems.map((i) => i.instance_id)).toEqual([1, 2]);
    expect(removedCount).toBe(0);
  });

  it("skips cached items that already have details", () => {
    const api = [coll(1), coll(2)];
    const cached = [coll(1, { details })];
    const { newItems } = diffCollection(api, cached);
    expect(newItems.map((i) => i.instance_id)).toEqual([2]);
  });

  it("re-fetches cached items that are missing details", () => {
    const api = [coll(1)];
    const cached = [coll(1)]; // no details: an earlier detail fetch failed
    const { newItems } = diffCollection(api, cached);
    expect(newItems.map((i) => i.instance_id)).toEqual([1]);
  });

  it("matches on instance_id, so a second copy of a release is new", () => {
    // Same release id, different instance: the user owns two copies.
    const api = [coll(1, { id: 99 }), coll(2, { id: 99 })];
    const cached = [coll(1, { id: 99, details })];
    const { newItems } = diffCollection(api, cached);
    expect(newItems.map((i) => i.instance_id)).toEqual([2]);
  });

  it("counts cached items that disappeared from the API as removed", () => {
    const api = [coll(2)];
    const cached = [coll(1, { details }), coll(2, { details }), coll(3)];
    const { newItems, removedCount } = diffCollection(api, cached);
    expect(newItems).toEqual([]);
    expect(removedCount).toBe(2);
  });

  it("returns the cached items keyed by instance_id", () => {
    const cached = [coll(1, { details }), coll(2)];
    const { cachedMap } = diffCollection([], cached);
    expect([...cachedMap.keys()]).toEqual([1, 2]);
    expect(cachedMap.get(1)?.details).toEqual(details);
  });
});

describe("diffWantlist", () => {
  it("finds new items and counts removed ones by id", () => {
    const api = [want(1), want(2)];
    const cached = [processed(2), processed(3)];
    const { newItems, removedCount } = diffWantlist(api, cached);
    expect(newItems.map((i) => i.id)).toEqual([1]);
    expect(removedCount).toBe(1);
  });

  it("does not re-fetch cached wantlist items without details", () => {
    // Unlike the collection, the wantlist diff only looks at presence.
    const api = [want(1)];
    const cached = [processed(1)];
    expect(diffWantlist(api, cached).newItems).toEqual([]);
  });
});

describe("mergeCollection", () => {
  it("keeps API order and prefers enriched, then cached, then bare items", () => {
    const api = [coll(3), coll(1), coll(2)];
    const enriched = [coll(3, { details, master_year: 1971 })];
    const cachedMap = new Map([
      [1, coll(1, { details: { genres: ["Jazz"] } })],
    ]);

    const result = mergeCollection(api, enriched, cachedMap);

    expect(result.map((i) => i.instance_id)).toEqual([3, 1, 2]);
    expect(result[0].master_year).toBe(1971);
    expect(result[1].details).toEqual({ genres: ["Jazz"] });
    expect(result[2]).toBe(api[2]);
  });

  it("prefers the freshly enriched copy over a stale cached one", () => {
    const api = [coll(1)];
    const enriched = [coll(1, { details: { genres: ["New"] } })];
    const cachedMap = new Map([[1, coll(1)]]);
    expect(mergeCollection(api, enriched, cachedMap)[0].details).toEqual({
      genres: ["New"],
    });
  });

  it("drops removed items because only API items are kept", () => {
    const cachedMap = new Map([[9, coll(9, { details })]]);
    expect(mergeCollection([coll(1)], [], cachedMap)).toHaveLength(1);
  });
});

describe("mergeWantlist", () => {
  it("keeps API order and prefers processed, then cached items", () => {
    const api = [want(2), want(1)];
    const processedNew = [processed(2, { master_cover_image: "fresh.jpg" })];
    const cachedMap = new Map([
      [1, processed(1, { master_cover_image: "old.jpg" })],
    ]);

    const result = mergeWantlist(api, processedNew, cachedMap);

    expect(result.map((i) => i.id)).toEqual([2, 1]);
    expect(result[0].master_cover_image).toBe("fresh.jpg");
    expect(result[1].master_cover_image).toBe("old.jpg");
  });

  it("falls back to the item's own cover image", () => {
    const result = mergeWantlist([want(5)], [], new Map());
    expect(result[0].master_cover_image).toBe("cover-5.jpg");
  });
});

describe("buildSyncInfo", () => {
  it("records the newest additions from the first item of each list", () => {
    const info = buildSyncInfo(
      [coll(1, { date_added: "2026-03-01T00:00:00Z" }), coll(2)],
      [processed(1, { date_added: "2026-02-01T00:00:00Z" })],
      1234,
    );
    expect(info).toEqual({
      syncedAt: 1234,
      collectionLastAdded: "2026-03-01T00:00:00Z",
      wantlistLastAdded: "2026-02-01T00:00:00Z",
    });
  });

  it("leaves the dates out for empty lists", () => {
    expect(buildSyncInfo([], [], 5)).toEqual({ syncedAt: 5 });
  });
});

describe("selectPriceCandidates", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const price = (ageMs: number): WantlistPrice => ({
    release_id: 0,
    lowest_price: 10,
    currency: "EUR",
    num_for_sale: 1,
    blocked_from_sale: false,
    fetched_at: new Date(now - ageMs).toISOString(),
  });

  it("skips items without a master_id", () => {
    const { candidates } = selectPriceCandidates(
      [processed(1, { masterId: 0 }), processed(2, { masterId: 20 })],
      [],
      {},
      now,
    );
    expect(candidates.map((i) => i.id)).toEqual([2]);
  });

  it("keeps only the first wantlist item per master", () => {
    const { candidates } = selectPriceCandidates(
      [
        processed(1, { masterId: 10 }),
        processed(2, { masterId: 10 }),
        processed(3, { masterId: 30 }),
      ],
      [],
      {},
      now,
    );
    expect(candidates.map((i) => i.id)).toEqual([1, 3]);
  });

  it("skips masters already in the collection", () => {
    const { candidates } = selectPriceCandidates(
      [processed(1, { masterId: 10 }), processed(2, { masterId: 20 })],
      [coll(1, { masterId: 10 })],
      {},
      now,
    );
    expect(candidates.map((i) => i.id)).toEqual([2]);
  });

  it("fetches missing and expired prices but not fresh ones", () => {
    const wantlist = [
      processed(1, { masterId: 10 }),
      processed(2, { masterId: 20 }),
      processed(3, { masterId: 30 }),
    ];
    const existing = {
      2: price(PRICE_CACHE_TTL_MS - 1000), // fresh
      3: price(PRICE_CACHE_TTL_MS + 1000), // expired
    };
    const { candidates, toFetch } = selectPriceCandidates(
      wantlist,
      [],
      existing,
      now,
    );
    expect(candidates).toHaveLength(3);
    expect(toFetch.map((i) => i.id)).toEqual([1, 3]);
  });

  it("honours a custom TTL", () => {
    const { toFetch } = selectPriceCandidates(
      [processed(1, { masterId: 10 })],
      [],
      { 1: price(2000) },
      now,
      1000,
    );
    expect(toFetch).toHaveLength(1);
  });
});
