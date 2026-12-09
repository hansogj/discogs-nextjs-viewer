import { Job, Worker } from "bullmq";
import {
  addMasterInfoToCollection,
  fetchAndAddDetailsToReleases,
  getFolders,
  getFullCollection,
  getFullWantlist,
  getMarketplaceStats,
  processWantlist as processWantlistWithApi,
  getCustomFields,
} from "./lib/discogs";
import { clearSyncProgress, setSyncProgress } from "./lib/cache";
import {
  clearPartialItems,
  getAuthToken,
  getUserData,
  setPartialItems,
  setSyncInfoInStore,
  setUserData,
} from "./lib/store";
import type {
  CollectionRelease,
  ProcessedWantlistItem,
  WantlistPrice,
  WantlistPricesMap,
  WantlistRelease,
} from "./lib/types";
import { bullmqConnection as connection } from "./lib/redis";
import {
  buildSyncInfo,
  diffCollection,
  diffWantlist,
  mergeCollection,
  mergeWantlist,
  selectPriceCandidates,
} from "./lib/sync-diff";

// --- ADDED LOGGING ---
console.log("[Worker Init] Starting worker.ts execution.");
console.log(
  `[Worker Init] REDIS_URL: ${process.env.REDIS_URL ? "SET" : "NOT SET"}`,
); // Log if REDIS_URL is present
console.log("[Worker Init] Attempting to create BullMQ Worker instance.");

type DetailResourceType =
  "collection_details" | "wantlist_details" | "collection_masters";

const TOTAL_STEPS = 11;

type PriceSyncReporter = (progress: {
  processed: number;
  total: number;
}) => Promise<void> | void;

async function fetchWantlistPrices(
  username: string,
  token: Parameters<typeof getMarketplaceStats>[1],
  wantlist: ProcessedWantlistItem[],
  collection: CollectionRelease[],
  reportProgress: PriceSyncReporter,
): Promise<{ fetched: number; skipped: number; total: number }> {
  const existingPrices = (await getUserData(username, "wantlist_prices")) ?? {};

  const { candidates, toFetch } = selectPriceCandidates(
    wantlist,
    collection,
    existingPrices,
    Date.now(),
  );

  console.log(
    `[Worker] Price sync: ${candidates.length} candidates, ${toFetch.length} to fetch (rest are fresh).`,
  );

  const prices: WantlistPricesMap = { ...existingPrices };
  let processed = 0;
  const total = toFetch.length;

  await reportProgress({ processed, total });

  for (const item of toFetch) {
    try {
      const stats = await getMarketplaceStats(
        item.basic_information.id,
        token,
        "EUR",
      );
      const price: WantlistPrice = {
        release_id: item.basic_information.id,
        lowest_price: stats.lowest_price?.value ?? null,
        currency: stats.lowest_price?.currency ?? "EUR",
        num_for_sale: stats.num_for_sale ?? 0,
        blocked_from_sale: stats.blocked_from_sale ?? false,
        fetched_at: new Date().toISOString(),
      };
      prices[item.id] = price;
    } catch (err) {
      console.warn(
        `[Worker] Failed to fetch stats for release ${item.basic_information.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
    processed++;
    // Persist intermittently so a long sync survives a crash
    if (processed % 25 === 0 || processed === total) {
      await setUserData(username, "wantlist_prices", prices);
    }
    await reportProgress({ processed, total });
  }

  await setUserData(username, "wantlist_prices", prices);

  return {
    fetched: processed,
    skipped: candidates.length - toFetch.length,
    total: candidates.length,
  };
}

const worker = new Worker(
  "sync",
  async (job: Job) => {
    const isScheduled = job.data.source === "scheduled";

    // Scheduled jobs carry only a username; resolve the user object and token
    // from Redis. Manual jobs carry both inline.
    let user: typeof job.data.user;
    let token: typeof job.data.token;

    if (isScheduled) {
      const username: string = job.data.username;
      const stored = await getAuthToken(username);
      if (!stored) {
        console.warn(
          `[Worker] Scheduled sync for ${username} skipped — no stored auth token (user may have logged out).`,
        );
        return;
      }
      user = { username };
      token = stored;
    } else {
      ({ user, token } = job.data);
    }

    const startedAt = Date.now();

    console.log(`[Worker] Starting sync for ${user.username}...`);

    const setProgress = (
      progress: Omit<
        Parameters<typeof setSyncProgress>[1],
        "totalSteps" | "startedAt"
      >,
    ) => {
      return setSyncProgress(user.username, {
        ...progress,
        totalSteps: TOTAL_STEPS,
        startedAt,
      });
    };

    const progressCallback = (progress: {
      page: number;
      pages: number;
      resource: string;
    }) => {
      const step = progress.resource === "collection" ? 3 : 4;
      setProgress({
        status: "fetching",
        resource: progress.resource as "collection" | "wantlist",
        page: progress.page,
        pages: progress.pages,
        step,
        stepKey:
          progress.resource === "collection"
            ? "stepFetchingCollection"
            : "stepFetchingWantlist",
      });
    };

    const detailsProgressCallback = (progress: {
      processed: number;
      total: number;
      resource: string;
    }) => {
      const stepMap: Record<string, { step: number; stepKey: string }> = {
        collection_details: { step: 6, stepKey: "stepCollectionDetails" },
        collection_masters: { step: 7, stepKey: "stepCollectionMasters" },
        wantlist_details: { step: 8, stepKey: "stepWantlistDetails" },
      };
      const info = stepMap[progress.resource] ?? {
        step: 6,
        stepKey: "stepCollectionDetails",
      };
      setProgress({
        status: "processing",
        resource: progress.resource as DetailResourceType,
        processed: progress.processed,
        total: progress.total,
        step: info.step,
        stepKey: info.stepKey,
      });
    };

    try {
      await setProgress({
        status: "starting",
        step: 1,
        stepKey: "stepFolders",
      });

      console.log("[Worker] Fetching folders...");
      const folders = await getFolders(user.username, token);
      console.log(`[Worker] Fetched ${folders.length} folders.`);

      await setProgress({
        status: "fetching",
        step: 2,
        stepKey: "stepCustomFields",
      });
      console.log("[Worker] Fetching custom fields...");
      const customFields = await getCustomFields(user.username, token);
      console.log(
        `[Worker] Fetched ${customFields.fields.length} custom fields.`,
      );

      // --- Fetch full lists (basic info only, no detail calls) ---
      console.log("[Worker] Fetching full collection list...");
      await setProgress({
        status: "fetching",
        resource: "collection",
        page: 0,
        pages: 1,
        step: 3,
        stepKey: "stepFetchingCollection",
      });
      const { items: allCollectionItems } = await getFullCollection(
        user.username,
        token,
        progressCallback,
        undefined,
        undefined,
        async (items: CollectionRelease[]) => {
          await setPartialItems(user.username, "collection", items);
        },
      );
      console.log(
        `[Worker] Fetched ${allCollectionItems.length} collection items.`,
      );

      console.log("[Worker] Fetching full wantlist...");
      await setProgress({
        status: "fetching",
        resource: "wantlist",
        page: 0,
        pages: 1,
        step: 4,
        stepKey: "stepFetchingWantlist",
      });
      const { items: allWantlistItems } = await getFullWantlist(
        user.username,
        token,
        progressCallback,
        undefined,
        undefined,
        async (items: WantlistRelease[]) => {
          const partial: ProcessedWantlistItem[] = items.map((item) => ({
            ...item,
            master_cover_image: item.basic_information.cover_image,
          }));
          await setPartialItems(user.username, "wantlist", partial);
        },
      );
      console.log(
        `[Worker] Fetched ${allWantlistItems.length} wantlist items.`,
      );

      // --- Compare with cached data to find new/removed items ---
      console.log("[Worker] Comparing with cached data...");
      await setProgress({
        status: "processing",
        step: 5,
        stepKey: "stepComparing",
      });

      const oldCollection =
        (await getUserData(user.username, "collection")) ?? [];
      const oldWantlist = (await getUserData(user.username, "wantlist")) ?? [];

      // Items in API but not in cache (or missing details) → need detail fetching
      const {
        cachedMap: cachedCollectionMap,
        newItems: newCollectionItems,
        removedCount: removedCollectionCount,
      } = diffCollection(allCollectionItems, oldCollection);
      const {
        cachedMap: cachedWantlistMap,
        newItems: newWantlistItems,
        removedCount: removedWantlistCount,
      } = diffWantlist(allWantlistItems, oldWantlist);

      console.log(
        `[Worker] Collection: ${newCollectionItems.length} new, ${allCollectionItems.length - newCollectionItems.length} unchanged, ${removedCollectionCount} removed`,
      );
      console.log(
        `[Worker] Wantlist: ${newWantlistItems.length} new, ${allWantlistItems.length - newWantlistItems.length} unchanged, ${removedWantlistCount} removed`,
      );

      // --- Fetch details for NEW collection items only ---
      console.log(
        `[Worker] Fetching details for ${newCollectionItems.length} new collection items...`,
      );
      await setProgress({
        status: "processing",
        resource: "collection_details",
        processed: 0,
        total: newCollectionItems.length,
        step: 6,
        stepKey: "stepCollectionDetails",
      });
      const collectionWithDetails = await fetchAndAddDetailsToReleases(
        newCollectionItems,
        token,
        "collection_details",
        detailsProgressCallback,
      );

      console.log(
        `[Worker] Fetching master info for ${collectionWithDetails.length} new collection items...`,
      );
      await setProgress({
        status: "processing",
        resource: "collection_masters",
        processed: 0,
        total: collectionWithDetails.length,
        step: 7,
        stepKey: "stepCollectionMasters",
      });
      const collectionWithMasterInfo = await addMasterInfoToCollection(
        collectionWithDetails,
        token,
        detailsProgressCallback,
      );

      // --- Fetch details for NEW wantlist items only ---
      console.log(
        `[Worker] Fetching details for ${newWantlistItems.length} new wantlist items...`,
      );
      await setProgress({
        status: "processing",
        resource: "wantlist_details",
        processed: 0,
        total: newWantlistItems.length,
        step: 8,
        stepKey: "stepWantlistDetails",
      });
      const wantlistWithDetails = await fetchAndAddDetailsToReleases(
        newWantlistItems,
        token,
        "wantlist_details",
        detailsProgressCallback,
      );

      console.log(
        `[Worker] Processing ${wantlistWithDetails.length} new wantlist images...`,
      );
      await setProgress({
        status: "processing",
        step: 9,
        stepKey: "stepWantlistImages",
      });
      const processedNewWantlist = await processWantlistWithApi(
        wantlistWithDetails,
        token,
      );

      // --- Build final results in API order, reusing cached details ---
      console.log("[Worker] Merging results...");
      const finalCollection = mergeCollection(
        allCollectionItems,
        collectionWithMasterInfo,
        cachedCollectionMap,
      );
      const finalWantlist = mergeWantlist(
        allWantlistItems,
        processedNewWantlist,
        cachedWantlistMap,
      );

      // --- Cache data ---
      console.log("[Worker] Writing data to cache...");
      await setProgress({
        status: "caching",
        step: 10,
        stepKey: "stepSavingData",
      });
      await setUserData(user.username, "collection", finalCollection);
      await setUserData(user.username, "wantlist", finalWantlist);
      await setUserData(user.username, "folders", folders);
      await setUserData(user.username, "custom_fields", customFields.fields);
      await clearPartialItems(user.username, "collection");
      await clearPartialItems(user.username, "wantlist");

      // --- Update sync info ---
      await setSyncInfoInStore(
        user.username,
        buildSyncInfo(finalCollection, finalWantlist, Date.now()),
      );
      console.log("[Worker] Sync complete.", {
        collection: {
          total: finalCollection.length,
          new: newCollectionItems.length,
          removed: removedCollectionCount,
        },
        wantlist: {
          total: finalWantlist.length,
          new: newWantlistItems.length,
          removed: removedWantlistCount,
        },
      });

      // --- Wantlist marketplace prices ---
      try {
        console.log("[Worker] Fetching wantlist marketplace prices...");
        await setProgress({
          status: "processing",
          resource: "wantlist_prices",
          processed: 0,
          total: 0,
          step: 11,
          stepKey: "stepWantlistPrices",
        });
        const result = await fetchWantlistPrices(
          user.username,
          token,
          finalWantlist,
          finalCollection,
          ({ processed, total }) =>
            setProgress({
              status: "processing",
              resource: "wantlist_prices",
              processed,
              total,
              step: 11,
              stepKey: "stepWantlistPrices",
            }),
        );
        console.log(
          `[Worker] Price sync complete. Fetched ${result.fetched}, skipped ${result.skipped} (fresh), total candidates ${result.total}.`,
        );
      } catch (err) {
        // Don't fail the whole sync — collection/wantlist data has already been saved.
        console.error("[Worker] Wantlist price sync failed:", err);
      }

      await setProgress({
        status: "done",
        step: TOTAL_STEPS,
        stepKey: "stepComplete",
      });
      await clearSyncProgress(user.username);
    } catch (error) {
      console.error("[Worker] Sync failed:", error);
      const errorMessage =
        error instanceof Error ? error.message : "An unknown error occurred";
      await setProgress({
        status: "error",
        message: `Sync failed: ${errorMessage}`,
      });
    }
  },
  {
    connection,
    // Serialise sync jobs so simultaneous user triggers share the
    // consumer-key rate budget cleanly instead of compound-429ing each
    // other. This holds only for a single worker instance — scaling the
    // worker service horizontally would need a Redis-based distributed
    // lock to preserve the invariant.
    concurrency: 1,
    lockDuration: 60 * 1000 * 30, // Keep job lock for 30 minutes
  },
);
console.log("[Worker Init] BullMQ Worker instance created.");

// --- ADDED EVENT LISTENERS ---
worker.on("ready", () => {
  console.log("[Worker Event] BullMQ Worker is ready to process jobs!");
});

worker.on("active", (job: Job) => {
  console.log(
    `[Worker Event] Job ${job.id} is now active (name: ${job.name}).`,
  );
});

worker.on("completed", (job: Job) => {
  console.log(
    `[Worker Event] Job ${job.id} completed successfully (name: ${job.name}).`,
  );
});

worker.on("failed", (job: Job | undefined, err: Error, prev: string) => {
  if (job) {
    console.error(
      `[Worker Event] Job ${job.id} failed (name: ${job.name}):`,
      err,
    );
  } else {
    console.error(`[Worker Event] An undefined job failed:`, err);
  }
});

worker.on("error", (err: Error) => {
  // Called if there is an error in the worker's connection to Redis
  console.error("[Worker Event] BullMQ Worker encountered an error:", err);
});

console.log("Worker started");
