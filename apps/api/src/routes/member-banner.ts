import {
  buildMemberBannerNodes,
  canonicalizeBannerStyleSettings,
  createCanvasSurface,
  encodeJpg,
  encodePng,
  MEMBER_BANNER_HEIGHT,
  MEMBER_BANNER_WIDTH,
  parseBannerStyleSettings,
  parseMemberBannerSettings,
  registerRendererFonts,
  renderNode,
  validateBannerStyleSettings
} from "@mcbanners/banner-renderer";
import type { MemoryCache } from "@mcbanners/cache";
import { type MemberClient, normalizeResourceId } from "@mcbanners/external-clients";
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

export type MemberClients = Record<string, MemberClient>;

let fontsRegistered = false;
const ensureFonts = (): void => {
  if (!fontsRegistered) {
    registerRendererFonts();
    fontsRegistered = true;
  }
};

export const buildMemberBannerCacheKey = (
  platform: string,
  id: string,
  outputType: string,
  rawQuery: Record<string, string>,
  model: unknown = null,
  sourceToken?: symbol
): string => {
  const options = getOrCreateBannerRenderOptions("member", rawQuery, () => ({
    settings: parseMemberBannerSettings(rawQuery),
    style: parseBannerStyleSettings(rawQuery) ?? undefined,
    canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
  }));
  return buildBannerRenderCacheKey({
    family: "member",
    entity: [platform.toLowerCase(), normalizeResourceId(platform, id)],
    format: outputType,
    settings: options.settings,
    style: options.canonicalStyle,
    model,
    sourceToken
  });
};

export const createMemberBannerRoute = (
  clients: MemberClients,
  memberCache?: MemoryCache,
  bannerCache?: MemoryCache
): Hono => {
  const route = new Hono();

  route.get("/:platform/*", async (c) => {
    const { platform: rawPlatform } = c.req.param();
    const platform = rawPlatform.toUpperCase();
    const client = clients[platform];
    const pathname = new URL(c.req.url).pathname;
    const remainder = extractRouteRemainder(pathname, rawPlatform);
    if (remainder === null) return c.json({ error: "Not found" }, 404);

    const parts = parseResourceRoutePath(remainder);
    if (parts === null) return c.json({ error: "Not found" }, 404);

    const { id, action } = parts;
    const normalizedId = normalizeResourceId(platform, id);
    const sourceKey = `member:${platform.toLowerCase()}:${normalizedId}`;
    const readSourceFreshness = () => memberCache?.getEntryFreshness(sourceKey);
    const getMember = () =>
      client === undefined
        ? Promise.resolve(null)
        : getSourceWithFreshness(memberCache, sourceKey, () =>
            client.lookupMemberBannerData === undefined
              ? client.getMemberBannerData(normalizedId)
              : client
                  .lookupMemberBannerData(normalizedId)
                  .then((result) =>
                    result.kind === "absent"
                      ? AUTHORITATIVE_SOURCE_MISSING
                      : result.kind === "found"
                        ? result.data
                        : null
                  )
          ).then(({ value }) => value);

    if (action === "isValid") {
      const data = await getMember();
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
    if (client === undefined)
      return c.json({ error: `Unsupported platform: ${rawPlatform}.` }, 404);

    const outputType = match[1].toLowerCase();
    const rawQuery = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    const styleErrors = validateBannerStyleSettings(rawQuery);
    if (styleErrors.length > 0) return c.json({ errors: styleErrors }, 400);

    const { value: data, token: sourceToken } = await getSourceWithFreshness(
      memberCache,
      sourceKey,
      () =>
        client.lookupMemberBannerData === undefined
          ? client.getMemberBannerData(normalizedId)
          : client
              .lookupMemberBannerData(normalizedId)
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

    const options = getOrCreateBannerRenderOptions("member", rawQuery, () => ({
      settings: parseMemberBannerSettings(rawQuery),
      style: parseBannerStyleSettings(rawQuery) ?? undefined,
      canonicalStyle: canonicalizeBannerStyleSettings(rawQuery)
    }));
    const { settings, style } = options;

    const renderBanner = async (): Promise<Buffer> => {
      const nodes = buildMemberBannerNodes(data, settings, style);
      const surface = createCanvasSurface(MEMBER_BANNER_WIDTH, MEMBER_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return outputType === "jpg" ? encodeJpg(surface) : encodePng(surface);
    };

    const imageKey = buildMemberBannerCacheKey(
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
      memberCache === undefined ? undefined : readModelFreshness
    );
    const currentSource = readSourceFreshness();
    const sourceStillCurrent =
      memberCache === undefined ||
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
