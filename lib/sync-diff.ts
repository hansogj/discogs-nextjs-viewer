// Pure diff/merge helpers for the sync worker. Split from worker.ts, which
// starts a BullMQ Worker on import, so this logic can be unit-tested without
// Redis or the Discogs API (same split as lib/stats.ts vs lib/data.ts).
import type {
  CollectionRelease,
  ProcessedWantlistItem,
  SyncInfo,
  WantlistPricesMap,
  WantlistRelease,
} from "./types";

export const PRICE_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

export type CollectionDiff = {
  /** Cached items keyed by instance_id (one copy of a release = one instance). */
  cachedMap: Map<number, CollectionRelease>;
  /** API items that are not cached, or are cached without details. */
  newItems: CollectionRelease[];
  /** Cached items no longer in the API list. */
  removedCount: number;
};

export type WantlistDiff = {
  cachedMap: Map<number, ProcessedWantlistItem>;
  newItems: WantlistRelease[];
  removedCount: number;
};

export function diffCollection(
  apiItems: CollectionRelease[],
  cached: CollectionRelease[],
): CollectionDiff {
  const cachedMap = new Map<number, CollectionRelease>();
  for (const item of cached) {
    cachedMap.set(item.instance_id, item);
  }

  const newItems = apiItems.filter((item) => {
    const hit = cachedMap.get(item.instance_id);
    return !hit || !hit.details;
  });

  const apiIds = new Set(apiItems.map((i) => i.instance_id));
  const removedCount = cached.filter(
    (item) => !apiIds.has(item.instance_id),
  ).length;

  return { cachedMap, newItems, removedCount };
}

export function diffWantlist(
  apiItems: WantlistRelease[],
  cached: ProcessedWantlistItem[],
): WantlistDiff {
  const cachedMap = new Map<number, ProcessedWantlistItem>();
  for (const item of cached) {
    cachedMap.set(item.id, item);
  }

  const newItems = apiItems.filter((item) => !cachedMap.has(item.id));

  const apiIds = new Set(apiItems.map((i) => i.id));
  const removedCount = cached.filter((item) => !apiIds.has(item.id)).length;

  return { cachedMap, newItems, removedCount };
}

/**
 * Final collection in API order: freshly enriched items first, then cached
 * copies (which keep their details), then the bare API item.
 */
export function mergeCollection(
  apiItems: CollectionRelease[],
  enrichedNew: CollectionRelease[],
  cachedMap: Map<number, CollectionRelease>,
): CollectionRelease[] {
  const enrichedMap = new Map<number, CollectionRelease>();
  for (const item of enrichedNew) {
    enrichedMap.set(item.instance_id, item);
  }
  return apiItems.map(
    (item) =>
      enrichedMap.get(item.instance_id) ??
      cachedMap.get(item.instance_id) ??
      item,
  );
}

/**
 * Final wantlist in API order. Items with neither a fresh nor a cached copy
 * fall back to their own cover image as master_cover_image.
 */
export function mergeWantlist(
  apiItems: WantlistRelease[],
  processedNew: ProcessedWantlistItem[],
  cachedMap: Map<number, ProcessedWantlistItem>,
): ProcessedWantlistItem[] {
  const processedMap = new Map<number, ProcessedWantlistItem>();
  for (const item of processedNew) {
    processedMap.set(item.id, item);
  }
  return apiItems.map(
    (item) =>
      processedMap.get(item.id) ??
      cachedMap.get(item.id) ?? {
        ...item,
        master_cover_image: item.basic_information.cover_image,
      },
  );
}

/** Lists are sorted newest first, so item 0 is the latest addition. */
export function buildSyncInfo(
  collection: CollectionRelease[],
  wantlist: ProcessedWantlistItem[],
  now: number,
): SyncInfo {
  const info: SyncInfo = { syncedAt: now };
  if (collection.length > 0) {
    info.collectionLastAdded = collection[0].date_added;
  }
  if (wantlist.length > 0) {
    info.wantlistLastAdded = wantlist[0].date_added;
  }
  return info;
}

/**
 * Which wantlist items need a marketplace price lookup.
 *
 * Candidates are deduplicated by master_id (as the UI does), skip items
 * without a master and masters already in the collection. Of those, only
 * items with no cached price, or a price older than the TTL, are fetched.
 */
export function selectPriceCandidates(
  wantlist: ProcessedWantlistItem[],
  collection: CollectionRelease[],
  existingPrices: WantlistPricesMap,
  now: number,
  ttlMs: number = PRICE_CACHE_TTL_MS,
): { candidates: ProcessedWantlistItem[]; toFetch: ProcessedWantlistItem[] } {
  const collectionMasterIds = new Set<number>();
  for (const item of collection) {
    if (item.basic_information.master_id > 0) {
      collectionMasterIds.add(item.basic_information.master_id);
    }
  }

  const seenMasters = new Set<number>();
  const candidates: ProcessedWantlistItem[] = [];
  for (const item of wantlist) {
    const masterId = item.basic_information.master_id;
    if (masterId <= 0) continue;
    if (seenMasters.has(masterId)) continue;
    seenMasters.add(masterId);
    if (collectionMasterIds.has(masterId)) continue;
    candidates.push(item);
  }

  const toFetch = candidates.filter((item) => {
    const cached = existingPrices[item.id];
    if (!cached) return true;
    const age = now - new Date(cached.fetched_at).getTime();
    return age > ttlMs;
  });

  return { candidates, toFetch };
}
