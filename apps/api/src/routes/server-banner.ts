import {
  buildServerBannerNodes,
  canonicalizeBannerStyleSettings,
  createCanvasSurface,
  encodeJpg,
  encodePng,
  mapStatusToServerBannerData,
  parseBannerStyleSettings,
  parseServerBannerSettings,
  registerRendererFonts,
  renderNode,
  SERVER_BANNER_HEIGHT,
  SERVER_BANNER_WIDTH,
  validateBannerStyleSettings
} from "@mcbanners/banner-renderer";
import type { MemoryCache } from "@mcbanners/cache";
import type { MinecraftStatusAdapter } from "@mcbanners/minecraft-status";
import { Hono } from "hono";
import {
  bannerImageResponse,
  bannerModelToken,
  buildBannerRenderCacheKey,
  getBannerImageRemainingTtlMs,
  getOrCreateBannerRenderOptions,
  getOrRenderBannerImage
} from "./banner-image-cache";

/** Matches `banner.png` or `banner.jpg` (case-insensitive). */
const BANNER_FILENAME_RE = /^banner\.(png|jpg)$/i;

let fontsRegistered = false;
const ensureFonts = (): void => {
  if (!fontsRegistered) {
    registerRendererFonts();
    fontsRegistered = true;
  }
};

/**
 * Builds a structured key from normalized identity and fully parsed renderer inputs.
 */
const buildBannerCacheKey = (
  host: string,
  port: number,
  outputType: string,
  rawQuery: Record<string, string>,
  model: unknown,
  sourceToken?: symbol
): string => {
  const options = getOrCreateBannerRenderOptions("server", rawQuery, () => ({
    settings: parseServerBannerSettings(rawQuery),
    style: parseBannerStyleSettings(rawQuery) ?? undefined,
    canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
  }));
  return buildBannerRenderCacheKey({
    family: "server",
    entity: [host.toLowerCase(), port],
    format: outputType,
    settings: options.settings,
    style: options.canonicalStyle,
    model,
    sourceToken
  });
};

/**
 * Mounts server banner routes:
 *
 * - GET /:host/:port/isValid             → { valid: boolean }
 * - GET /:host/:port/banner.:outputType  → PNG or JPG image
 *
 * Compatible with the legacy banner-api ServerController behavior.
 *
 * Note: The filename-based route /:host/:port/:bannerFile is used instead of
 * /:host/:port/banner.:outputType because Hono does not parse path parameters
 * that follow a literal dot within the same segment.
 */
export const createServerBannerRoute = (
  adapter: MinecraftStatusAdapter,
  bannerCache?: MemoryCache
): Hono => {
  const route = new Hono();

  route.get("/:host/:port/isValid", async (c) => {
    const { host: rawHost, port: portStr } = c.req.param();
    const host = rawHost.toLowerCase();
    const port = parseInt(portStr, 10);
    if (Number.isNaN(port)) {
      return c.json({ valid: false });
    }
    const status = await adapter.getStatus(host, port);
    return c.json({ valid: status !== null });
  });

  // Handles /banner.png and /banner.jpg — must come after /isValid.
  route.get("/:host/:port/:bannerFile", async (c) => {
    const { host: rawHost, port: portStr, bannerFile } = c.req.param();
    // Normalize host to lowercase — DNS hostnames are case-insensitive and this
    // ensures cache key determinism for mixed-case inputs.
    const host = rawHost.toLowerCase();

    const match = BANNER_FILENAME_RE.exec(bannerFile);
    if (!match?.[1]) {
      return c.json(
        { error: `Unsupported filename: ${bannerFile}. Expected banner.png or banner.jpg.` },
        400
      );
    }
    const outputType = match[1].toLowerCase(); // "png" or "jpg"

    const port = parseInt(portStr, 10);
    if (Number.isNaN(port) || port < 1 || port > 65535) {
      return c.json({ error: "Invalid port" }, 400);
    }

    const rawQuery = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    const styleErrors = validateBannerStyleSettings(rawQuery);
    if (styleErrors.length > 0) return c.json({ errors: styleErrors }, 400);
    const readSourceFreshness =
      adapter.getStatusCacheFreshness === undefined
        ? undefined
        : () => adapter.getStatusCacheFreshness?.(host, port);

    const statusResult = adapter.getStatusWithFreshness
      ? await adapter.getStatusWithFreshness(host, port)
      : { value: await adapter.getStatus(host, port), token: undefined };
    const status = statusResult.value;
    if (status === null) return c.body(null, 404);

    ensureFonts();
    const options = getOrCreateBannerRenderOptions("server", rawQuery, () => ({
      settings: parseServerBannerSettings(rawQuery),
      style: parseBannerStyleSettings(rawQuery) ?? undefined,
      canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
    }));
    const { settings, style } = options;
    const data = mapStatusToServerBannerData(status);
    const imageKey = buildBannerCacheKey(
      host,
      port,
      outputType,
      rawQuery,
      data,
      statusResult.token
    );
    const imageToken = bannerModelToken(imageKey);

    const renderBanner = async (): Promise<Buffer> => {
      const nodes = buildServerBannerNodes(data, settings, style);

      const surface = createCanvasSurface(SERVER_BANNER_WIDTH, SERVER_BANNER_HEIGHT);
      for (const node of nodes) {
        await renderNode(surface, node);
      }

      if (outputType === "jpg") {
        return encodeJpg(surface);
      }
      return encodePng(surface);
    };

    const sourceStillCurrentNow = (): boolean =>
      readSourceFreshness === undefined ||
      (statusResult.token !== undefined && readSourceFreshness()?.token === statusResult.token);
    const readModelFreshness = () => {
      const current = readSourceFreshness?.();
      return current !== undefined && sourceStillCurrentNow()
        ? { token: imageToken, remainingTtlMs: current.remainingTtlMs }
        : undefined;
    };
    const buf = await getOrRenderBannerImage(
      bannerCache,
      imageKey,
      renderBanner,
      imageToken,
      readSourceFreshness === undefined ? undefined : readModelFreshness
    );
    const currentSource = readSourceFreshness?.();
    const sourceStillCurrent =
      readSourceFreshness === undefined ||
      (statusResult.token !== undefined && currentSource?.token === statusResult.token);
    if (!sourceStillCurrent) bannerCache?.delete(imageKey);
    if (statusResult.token !== undefined && !sourceStillCurrent) return c.body(null, 503);

    return bannerImageResponse(
      buf,
      outputType,
      getBannerImageRemainingTtlMs(bannerCache, imageKey, currentSource?.remainingTtlMs),
      sourceStillCurrent
    );
  });

  return route;
};
