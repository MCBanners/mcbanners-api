import { validateAssetFiles } from "@mcbanners/banner-renderer/assets";
import { MemoryCache } from "@mcbanners/cache";
import { loadApiRuntimeConfig } from "@mcbanners/config";
import {
  checkSavedBannerDb,
  createSavedBannerDb,
  createSavedBannerRepository,
  destroySavedBannerDb,
  type SavedBannerRepository
} from "@mcbanners/db";
import {
  BuiltByBitResourceClient,
  CurseForgeResourceClient,
  HangarResourceClient,
  ModrinthResourceClient,
  OreResourceClient,
  PolymartResourceClient,
  SpigotResourceClient
} from "@mcbanners/external-clients";
import { logger } from "@mcbanners/logger";
import {
  createFixtureAdapter,
  LiveMinecraftStatusAdapter,
  MC_STATUS_FIXTURES
} from "@mcbanners/minecraft-status";
import { type AppMetrics, type AppOptions, createApp, type MetricsSnapshot } from "./app";

const isDev = process.env.NODE_ENV !== "production";
const runtimeConfig = loadApiRuntimeConfig();

try {
  await validateAssetFiles();
} catch (error) {
  logger.fatal({ error }, "Renderer asset validation failed during startup");
  process.exit(1);
}

const minecraftAdapter = isDev
  ? createFixtureAdapter(MC_STATUS_FIXTURES)
  : new LiveMinecraftStatusAdapter();

const { cacheTtl } = runtimeConfig;
const mcStatusCache = new MemoryCache({ ttlMs: cacheTtl.minecraftStatusMs, maxEntries: 500 });
const serverBannerImageCache = new MemoryCache({
  ttlMs: cacheTtl.serverBannerImageMs,
  maxEntries: 200,
  maxBytes: 50_000_000
});
const resourceBannerImageCache = new MemoryCache({
  ttlMs: cacheTtl.resourceBannerImageMs,
  maxEntries: 200,
  maxBytes: 50_000_000
});
const authorBannerImageCache = new MemoryCache({
  ttlMs: cacheTtl.authorBannerImageMs,
  maxEntries: 200,
  maxBytes: 50_000_000
});
const memberBannerImageCache = new MemoryCache({
  ttlMs: cacheTtl.memberBannerImageMs,
  maxEntries: 200,
  maxBytes: 50_000_000
});
const teamBannerImageCache = new MemoryCache({
  ttlMs: cacheTtl.teamBannerImageMs,
  maxEntries: 200,
  maxBytes: 50_000_000
});
const resourceDataCache = new MemoryCache({
  ttlMs: cacheTtl.marketplaceResourceMs,
  maxEntries: 500
});
const authorDataCache = new MemoryCache({ ttlMs: cacheTtl.marketplaceAuthorMs, maxEntries: 500 });
const memberDataCache = new MemoryCache({ ttlMs: cacheTtl.marketplaceMemberMs, maxEntries: 500 });
const teamDataCache = new MemoryCache({ ttlMs: cacheTtl.marketplaceTeamMs, maxEntries: 500 });
const savedBannerDataCache = new MemoryCache({
  ttlMs: Math.max(
    cacheTtl.marketplaceResourceMs,
    cacheTtl.marketplaceAuthorMs,
    cacheTtl.marketplaceMemberMs,
    cacheTtl.marketplaceTeamMs
  ),
  maxEntries: 500,
  maxBytes: 5_000_000
});
const savedBannerImageCache = new MemoryCache({
  ttlMs: Math.max(
    cacheTtl.serverBannerImageMs,
    cacheTtl.resourceBannerImageMs,
    cacheTtl.authorBannerImageMs,
    cacheTtl.memberBannerImageMs,
    cacheTtl.teamBannerImageMs
  ),
  maxEntries: 200,
  maxBytes: 50_000_000
});

const resourceClients = {
  SPIGOT: new SpigotResourceClient(),
  MODRINTH: new ModrinthResourceClient(),
  CURSEFORGE: new CurseForgeResourceClient(),
  HANGAR: new HangarResourceClient(),
  ORE: new OreResourceClient(),
  BUILTBYBIT: new BuiltByBitResourceClient(
    process.env["BUILTBYBIT_API_KEY"] ? { apiKey: process.env["BUILTBYBIT_API_KEY"] } : {}
  ),
  POLYMART: new PolymartResourceClient()
};

const savedBannerDb = runtimeConfig.savedBannerDb.enabled
  ? createSavedBannerDb(runtimeConfig.savedBannerDb.connection)
  : null;
const savedBannerRepository: SavedBannerRepository | null =
  savedBannerDb === null ? null : createSavedBannerRepository(savedBannerDb);

const startTime = Date.now();
const bannerImageStats = () => {
  const stats = [
    serverBannerImageCache.stats(),
    resourceBannerImageCache.stats(),
    authorBannerImageCache.stats(),
    memberBannerImageCache.stats(),
    teamBannerImageCache.stats()
  ];
  return stats.reduce(
    (total, current) => ({
      hits: total.hits + current.hits,
      misses: total.misses + current.misses,
      sets: total.sets + current.sets,
      deletes: total.deletes + current.deletes,
      evictions: total.evictions + current.evictions,
      coalesced: total.coalesced + current.coalesced
    }),
    { hits: 0, misses: 0, sets: 0, deletes: 0, evictions: 0, coalesced: 0 }
  );
};
const appMetrics: AppMetrics | undefined = runtimeConfig.metricsEnabled
  ? {
      getSnapshot: (): MetricsSnapshot => ({
        uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
        caches: {
          mcStatus: mcStatusCache.stats(),
          bannerImage: serverBannerImageCache.stats(),
          bannerImageAggregate: bannerImageStats(),
          savedBannerImage: savedBannerImageCache.stats(),
          serverBannerImage: serverBannerImageCache.stats(),
          resourceBannerImage: resourceBannerImageCache.stats(),
          authorBannerImage: authorBannerImageCache.stats(),
          memberBannerImage: memberBannerImageCache.stats(),
          teamBannerImage: teamBannerImageCache.stats(),
          resourceData: resourceDataCache.stats(),
          authorData: authorDataCache.stats(),
          memberData: memberDataCache.stats(),
          teamData: teamDataCache.stats(),
          savedBannerData: savedBannerDataCache.stats()
        }
      })
    }
  : undefined;

const appOptions: AppOptions | undefined = runtimeConfig.rateLimit.enabled
  ? {
      rateLimit: {
        windowMs: runtimeConfig.rateLimit.windowMs,
        maxRequests: runtimeConfig.rateLimit.maxRequests
      }
    }
  : undefined;

const app = createApp(
  minecraftAdapter,
  resourceClients,
  {
    mcStatus: mcStatusCache,
    bannerImage: serverBannerImageCache,
    bannerRenderImages: {
      server: serverBannerImageCache,
      resource: resourceBannerImageCache,
      author: authorBannerImageCache,
      member: memberBannerImageCache,
      team: teamBannerImageCache
    },
    resourceData: resourceDataCache,
    authorData: authorDataCache,
    memberData: memberDataCache,
    teamData: teamDataCache,
    savedBannerData: savedBannerDataCache,
    savedBannerImage: savedBannerImageCache,
    savedBannerImageTtl: {
      server: cacheTtl.serverBannerImageMs,
      resource: cacheTtl.resourceBannerImageMs,
      author: cacheTtl.authorBannerImageMs,
      member: cacheTtl.memberBannerImageMs,
      team: cacheTtl.teamBannerImageMs
    }
  },
  {
    savedBanners: savedBannerRepository
  },
  resourceClients,
  { BUILTBYBIT: resourceClients.BUILTBYBIT },
  { POLYMART: resourceClients.POLYMART },
  {
    rendererAssets: async () => {
      await validateAssetFiles();
    },
    savedBannerDb: {
      enabled: savedBannerDb !== null,
      ...(savedBannerDb === null
        ? {}
        : {
            check: async () => {
              await checkSavedBannerDb(savedBannerDb);
            }
          })
    }
  },
  appMetrics,
  appOptions
);

logger.info(
  {
    port: runtimeConfig.port,
    savedBannerDbEnabled: runtimeConfig.savedBannerDb.enabled,
    rendererAssetsValidated: true,
    savedRouteDbAvailability: savedBannerRepository === null ? "unavailable" : "configured",
    rateLimitEnabled: runtimeConfig.rateLimit.enabled,
    metricsEnabled: runtimeConfig.metricsEnabled
  },
  "API runtime configured"
);

const server = Bun.serve({
  port: runtimeConfig.port,
  fetch: app.fetch
});

const shutdown = async (): Promise<void> => {
  logger.info("Shutdown signal received, stopping server");
  await server.stop(true);
  if (savedBannerDb !== null) {
    await destroySavedBannerDb(savedBannerDb);
  }
  logger.info("Shutdown complete");
};

process.once("SIGINT", () => {
  void shutdown().finally(() => {
    process.exit(0);
  });
});

process.once("SIGTERM", () => {
  void shutdown().finally(() => {
    process.exit(0);
  });
});
