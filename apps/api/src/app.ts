import { validateAssetFiles } from "@mcbanners/banner-renderer/assets";
import type { CacheStats, MemoryCache } from "@mcbanners/cache";
import type { SavedBannerRepository } from "@mcbanners/db";
import type { MinecraftStatusAdapter } from "@mcbanners/minecraft-status";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { CachedMinecraftStatusAdapter } from "./cached-mc-adapter";
import { createRateLimitMiddleware, type RateLimitOptions } from "./middleware/rate-limit";
import { requestLoggerMiddleware } from "./middleware/request-logger";
import { type AuthorClients, createAuthorBannerRoute } from "./routes/author-banner";
import { createMcServerRoute } from "./routes/mc-server";
import { createMemberBannerRoute, type MemberClients } from "./routes/member-banner";
import { createResourceBannerRoute, type ResourceClients } from "./routes/resource-banner";
import { createSavedBannerRoute, createUnavailableSavedBannerRoute } from "./routes/saved-banner";
import { createServerBannerRoute } from "./routes/server-banner";
import { createServiceCompatRoute } from "./routes/service-compat";
import { createTeamBannerRoute, type TeamClients } from "./routes/team-banner";

/**
 * Optional caches injected into the app for production use.
 * Tests omit this to keep behaviour synchronous and deterministic.
 */
export interface AppCaches {
  /** In-memory cache for Minecraft status responses (TTL 30 s). */
  mcStatus?: MemoryCache;
  /** In-memory cache for rendered banner image Buffers (TTL 60 s). */
  bannerImage?: MemoryCache;
  /** Shared content-addressed cache for direct and saved rendered banners. */
  bannerRenderImage?: MemoryCache;
  /** Per-family content-addressed caches shared by direct and saved routes. */
  bannerRenderImages?: {
    readonly server?: MemoryCache;
    readonly resource?: MemoryCache;
    readonly author?: MemoryCache;
    readonly member?: MemoryCache;
    readonly team?: MemoryCache;
  };
  /** In-memory cache for marketplace resource data responses (TTL 900 s). */
  resourceData?: MemoryCache;
  /** In-memory cache for rendered resource banner image Buffers (TTL 300 s). */
  resourceBannerImage?: MemoryCache;
  /** In-memory cache for author lookup responses (TTL 900 s). */
  authorData?: MemoryCache;
  /** In-memory cache for rendered author banner image Buffers (TTL 300 s). */
  authorBannerImage?: MemoryCache;
  /** In-memory cache for BuiltByBit member lookup responses (TTL 900 s). */
  memberData?: MemoryCache;
  /** In-memory cache for rendered member banner image Buffers (TTL 300 s). */
  memberBannerImage?: MemoryCache;
  /** In-memory cache for Polymart team lookup responses (TTL 900 s). */
  teamData?: MemoryCache;
  /** In-memory cache for rendered team banner image Buffers (TTL 300 s). */
  teamBannerImage?: MemoryCache;
  /** Cached saved-banner database rows keyed by mnemonic. */
  savedBannerData?: MemoryCache;
  /** Cached saved-banner image Buffers keyed by mnemonic and format. */
  savedBannerImage?: MemoryCache;
  /** Per-family rendered-image TTLs used by saved-banner images. */
  savedBannerImageTtl?: {
    readonly server: number;
    readonly resource: number;
    readonly author: number;
    readonly member: number;
    readonly team: number;
  };
}

export type { AuthorClients, MemberClients, ResourceClients, TeamClients };

export interface MetricsSnapshot {
  readonly uptimeSeconds: number;
  readonly caches?: Record<string, CacheStats>;
}

export interface AppMetrics {
  readonly getSnapshot: () => MetricsSnapshot;
}

export interface AppOptions {
  readonly rateLimit?: RateLimitOptions;
}

export interface AppRepositories {
  savedBanners?: SavedBannerRepository | null;
}

export interface AppReadiness {
  rendererAssets?: () => Promise<void>;
  savedBannerDb?: {
    readonly enabled: boolean;
    readonly check?: () => Promise<void>;
  };
}

interface ReadinessCheckStatus {
  readonly status: "ok" | "disabled" | "unavailable";
}

/**
 * Creates the main Hono application with all routes mounted.
 *
 * @param minecraftAdapter - The adapter used to resolve Minecraft server status.
 * @param resourceClients - Map of platform name (uppercase) to ResourceClient.
 * @param caches - Optional in-memory caches. When omitted all requests are
 *   passed through to the adapter and renderer without caching.
 */
export const createApp = (
  minecraftAdapter: MinecraftStatusAdapter,
  resourceClients: ResourceClients,
  caches?: AppCaches,
  repositories?: AppRepositories,
  authorClients?: AuthorClients,
  memberClients?: MemberClients,
  teamClients?: TeamClients,
  readiness?: AppReadiness,
  metrics?: AppMetrics,
  options?: AppOptions
): Hono => {
  const app = new Hono();

  app.use("*", requestLoggerMiddleware);
  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "X-Request-Id"],
      exposeHeaders: ["Content-Length", "Content-Type", "Cache-Control", "X-Request-Id"]
    })
  );
  if (options?.rateLimit !== undefined) {
    app.use("*", createRateLimitMiddleware(options.rateLimit));
  }

  // Wrap adapter with cache when provided.
  const mcAdapter: MinecraftStatusAdapter =
    caches?.mcStatus !== undefined
      ? new CachedMinecraftStatusAdapter(minecraftAdapter, caches.mcStatus)
      : minecraftAdapter;

  app.get("/health", (c) =>
    c.json({
      service: "mcbanners-api-next",
      status: "ok"
    })
  );

  app.get("/ready", async (c) => {
    const checks: {
      rendererAssets: ReadinessCheckStatus;
      savedBannerDb: ReadinessCheckStatus;
    } = {
      rendererAssets: { status: "ok" },
      savedBannerDb:
        readiness?.savedBannerDb?.enabled === true ? { status: "ok" } : { status: "disabled" }
    };

    try {
      if (readiness?.rendererAssets !== undefined) {
        await readiness.rendererAssets();
      } else {
        await validateAssetFiles();
      }
    } catch {
      checks.rendererAssets = { status: "unavailable" };
    }

    if (readiness?.savedBannerDb?.enabled === true) {
      try {
        await readiness.savedBannerDb.check?.();
      } catch {
        checks.savedBannerDb = { status: "unavailable" };
      }
    }

    const ready = Object.values(checks).every((check) => check.status !== "unavailable");

    return c.json(
      {
        service: "mcbanners-api-next",
        status: ready ? "ready" : "not-ready",
        checks
      },
      ready ? 200 : 503
    );
  });

  if (metrics !== undefined) {
    app.get("/metrics", (c) => c.json(metrics.getSnapshot()));
  }

  app.route("/mc", createMcServerRoute(mcAdapter));
  app.route("/banner/svc", createServiceCompatRoute());

  // Public compatibility route — matches legacy banner-api GET /server/:host/:port/...
  const sharedBannerImageCache = caches?.bannerRenderImage;
  const renderImageCaches = caches?.bannerRenderImages;
  app.route(
    "/banner/server",
    createServerBannerRoute(
      mcAdapter,
      renderImageCaches?.server ?? sharedBannerImageCache ?? caches?.bannerImage
    )
  );

  // Internal dev alias (not part of the public API contract)
  app.route(
    "/server",
    createServerBannerRoute(
      mcAdapter,
      renderImageCaches?.server ?? sharedBannerImageCache ?? caches?.bannerImage
    )
  );

  app.route(
    "/banner/resource",
    createResourceBannerRoute(
      resourceClients,
      renderImageCaches?.resource ?? sharedBannerImageCache ?? caches?.resourceBannerImage,
      caches?.resourceData
    )
  );

  app.route(
    "/banner/author",
    createAuthorBannerRoute(
      authorClients ?? {},
      caches?.authorData,
      renderImageCaches?.author ?? sharedBannerImageCache ?? caches?.authorBannerImage
    )
  );

  app.route(
    "/banner/member",
    createMemberBannerRoute(
      memberClients ?? {},
      caches?.memberData,
      renderImageCaches?.member ?? sharedBannerImageCache ?? caches?.memberBannerImage
    )
  );

  app.route(
    "/banner/team",
    createTeamBannerRoute(
      teamClients ?? {},
      caches?.teamData,
      renderImageCaches?.team ?? sharedBannerImageCache ?? caches?.teamBannerImage
    )
  );

  if (repositories?.savedBanners === null) {
    app.route("/banner/saved", createUnavailableSavedBannerRoute());
  } else if (repositories?.savedBanners !== undefined) {
    app.route(
      "/banner/saved",
      createSavedBannerRoute(
        repositories.savedBanners,
        mcAdapter,
        resourceClients,
        authorClients ?? {},
        memberClients ?? {},
        teamClients ?? {},
        {
          ...(caches?.savedBannerData && { savedBannerData: caches.savedBannerData }),
          ...(caches?.savedBannerImage && { savedBannerImage: caches.savedBannerImage }),
          ...(sharedBannerImageCache && { bannerRenderImage: sharedBannerImageCache }),
          ...(renderImageCaches && { bannerRenderImages: renderImageCaches }),
          ...(caches?.savedBannerImageTtl && {
            savedBannerImageTtl: caches.savedBannerImageTtl
          }),
          ...(caches?.mcStatus && { mcStatus: caches.mcStatus }),
          ...(caches?.resourceData && { resourceData: caches.resourceData }),
          ...(caches?.authorData && { authorData: caches.authorData }),
          ...(caches?.memberData && { memberData: caches.memberData }),
          ...(caches?.teamData && { teamData: caches.teamData })
        }
      )
    );
  }

  return app;
};
