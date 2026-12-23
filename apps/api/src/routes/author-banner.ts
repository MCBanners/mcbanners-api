import {
  AUTHOR_BANNER_HEIGHT,
  AUTHOR_BANNER_WIDTH,
  buildAuthorBannerNodes,
  canonicalizeBannerStyleSettings,
  createCanvasSurface,
  encodeJpg,
  encodePng,
  parseAuthorBannerSettings,
  parseBannerStyleSettings,
  registerRendererFonts,
  renderNode,
  validateBannerStyleSettings
} from "@mcbanners/banner-renderer";
import type { MemoryCache } from "@mcbanners/cache";
import { type AuthorClient, normalizeResourceId } from "@mcbanners/external-clients";
import { Hono } from "hono";
import {
  AUTHORITATIVE_SOURCE_MISSING,
  bannerImageResponse,
  bannerModelToken,
  buildBannerRenderCacheKey,
  getBannerImageRemainingTtlMs,
  getOrCreateBannerRenderOptions,
  getOrRenderBannerImage,
  getSourceWithFreshness
} from "./banner-image-cache";
import { extractRouteRemainder, parseResourceRoutePath } from "./resource-route-parser";

const BANNER_FILENAME_RE = /^banner\.(png|jpg)$/i;

export type AuthorClients = Record<string, AuthorClient>;

let fontsRegistered = false;
const ensureFonts = (): void => {
  if (!fontsRegistered) {
    registerRendererFonts();
    fontsRegistered = true;
  }
};

export const buildAuthorBannerCacheKey = (
  platform: string,
  id: string,
  outputType: string,
  rawQuery: Record<string, string>,
  model: unknown = null,
  sourceToken?: symbol
): string => {
  const options = getOrCreateBannerRenderOptions("author", rawQuery, () => ({
    settings: parseAuthorBannerSettings(rawQuery),
    style: parseBannerStyleSettings(rawQuery) ?? undefined,
    canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
  }));
  return buildBannerRenderCacheKey({
    family: "author",
    entity: [platform.toLowerCase(), normalizeResourceId(platform, id)],
    format: outputType,
    settings: options.settings,
    style: options.canonicalStyle,
    model,
    sourceToken
  });
};

export const createAuthorBannerRoute = (
  clients: AuthorClients,
  authorCache?: MemoryCache,
  bannerCache?: MemoryCache
): Hono => {
  const route = new Hono();

  route.get("/:platform/*", async (c) => {
    const { platform: rawPlatform } = c.req.param();
    const platform = rawPlatform.toUpperCase();
    const client = clients[platform];
    const pathname = new URL(c.req.url).pathname;
    const remainder = extractRouteRemainder(pathname, rawPlatform);
    if (remainder === null) {
      return c.json({ error: "Not found" }, 404);
    }

    const parts = parseResourceRoutePath(remainder);
    if (parts === null) {
      return c.json({ error: "Not found" }, 404);
    }
    const { id, action } = parts;
    const normalizedId = normalizeResourceId(platform, id);

    const sourceKey = `author:${platform.toLowerCase()}:${normalizedId}`;
    const getAuthor = () =>
      client === undefined
        ? Promise.resolve(null)
        : getSourceWithFreshness(authorCache, sourceKey, () =>
            client.lookupAuthorBannerData === undefined
              ? client.getAuthorBannerData(normalizedId)
              : client
                  .lookupAuthorBannerData(normalizedId)
                  .then((result) =>
                    result.kind === "absent"
                      ? AUTHORITATIVE_SOURCE_MISSING
                      : result.kind === "found"
                        ? result.data
                        : null
                  )
          ).then(({ value }) => value);

    if (action === "isValid") {
      const data = await getAuthor();
      const res = c.json({ valid: data !== null });
      res.headers.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
      return res;
    }

    const match = BANNER_FILENAME_RE.exec(action);
    if (!match?.[1]) {
      return c.json(
        { error: `Unsupported filename: ${action}. Expected banner.png or banner.jpg.` },
        400
      );
    }
    if (client === undefined) {
      return c.json({ error: `Unsupported platform: ${rawPlatform}.` }, 404);
    }

    const outputType = match[1].toLowerCase();
    const rawQuery = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    const readSourceFreshness = () => authorCache?.getEntryFreshness(sourceKey);
    const styleErrors = validateBannerStyleSettings(rawQuery);
    if (styleErrors.length > 0) return c.json({ errors: styleErrors }, 400);

    const { value: data, token: sourceToken } = await getSourceWithFreshness(
      authorCache,
      sourceKey,
      () =>
        client.lookupAuthorBannerData === undefined
          ? client.getAuthorBannerData(normalizedId)
          : client
              .lookupAuthorBannerData(normalizedId)
              .then((result) =>
                result.kind === "absent"
                  ? AUTHORITATIVE_SOURCE_MISSING
                  : result.kind === "found"
                    ? result.data
                    : null
              )
    );
    if (data === null) return c.body(null, 404);

    ensureFonts();

    const options = getOrCreateBannerRenderOptions("author", rawQuery, () => ({
      settings: parseAuthorBannerSettings(rawQuery),
      style: parseBannerStyleSettings(rawQuery) ?? undefined,
      canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
    }));
    const { settings, style } = options;

    const renderBanner = async (): Promise<Buffer> => {
      const nodes = buildAuthorBannerNodes(data, settings, style);
      const surface = createCanvasSurface(AUTHOR_BANNER_WIDTH, AUTHOR_BANNER_HEIGHT);
      for (const node of nodes) {
        await renderNode(surface, node);
      }
      return outputType === "jpg" ? encodeJpg(surface) : encodePng(surface);
    };

    const imageKey = buildAuthorBannerCacheKey(
      platform,
      normalizedId,
      outputType,
      rawQuery,
      data,
      sourceToken
    );
    const imageToken = bannerModelToken(imageKey);
    const readModelFreshness = () => {
      const current = readSourceFreshness();
      return sourceToken !== undefined && current?.token === sourceToken
        ? { token: imageToken, remainingTtlMs: current.remainingTtlMs }
        : undefined;
    };
    const buf = await getOrRenderBannerImage(
      bannerCache,
      imageKey,
      renderBanner,
      imageToken,
      authorCache === undefined ? undefined : readModelFreshness
    );
    const currentSource = readSourceFreshness();
    const sourceStillCurrent =
      authorCache === undefined ||
      (sourceToken !== undefined && currentSource?.token === sourceToken);
    if (!sourceStillCurrent) bannerCache?.delete(imageKey);
    if (!sourceStillCurrent) return c.body(null, 503);

    return bannerImageResponse(
      buf,
      outputType,
      getBannerImageRemainingTtlMs(bannerCache, imageKey, currentSource?.remainingTtlMs),
      sourceStillCurrent
    );
  });

  return route;
};
