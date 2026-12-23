import { createHash } from "node:crypto";
import type { MemoryCache } from "@mcbanners/cache";

export interface BannerSourceFreshness {
  readonly token: symbol;
  readonly remainingTtlMs?: number;
}

export type ReadBannerSourceFreshness = () => BannerSourceFreshness | undefined;

/** Returned only when the requested entity itself was authoritatively absent. */
export const AUTHORITATIVE_SOURCE_MISSING = Symbol("authoritative-source-missing");
const cachedAuthoritativeMissing = Object.freeze({ kind: "authoritative-missing" });

/** Content address for the complete renderer input, including embedded logo data. */
const modelTokens = new Map<string, symbol>();
const sourceModelDigests = new Map<symbol, string>();
const modelDigests = new WeakMap<object, string>();
const structuredDigests = new WeakMap<object, string>();
const renderOptions = new Map<string, unknown>();
const RENDERER_REVISION = "mcbanners-renderer-v1";

const stableValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)])
    );
  }
  return value;
};

/** Reuses parsed effective settings for repeat requests while bounding query variants. */
export const getOrCreateBannerRenderOptions = <T>(
  family: string,
  rawQuery: Record<string, string>,
  create: () => T
): T => {
  const signature = JSON.stringify([
    family.toLowerCase(),
    Object.entries(rawQuery).sort(([left], [right]) => left.localeCompare(right))
  ]);
  const cached = renderOptions.get(signature);
  if (cached !== undefined) return cached as T;
  const value = create();
  renderOptions.set(signature, value);
  if (renderOptions.size > 256) renderOptions.delete(renderOptions.keys().next().value as string);
  return value;
};

/** Hashes every effective input used by a renderer into one unambiguous key. */
export const buildBannerRenderCacheKey = (input: {
  readonly family: string;
  readonly entity: unknown;
  readonly format: string;
  readonly settings: unknown;
  readonly style: unknown;
  readonly model: unknown;
  readonly sourceToken?: symbol | undefined;
}): string => {
  const renderInput = JSON.stringify([
    RENDERER_REVISION,
    input.family.toLowerCase(),
    input.entity,
    input.format.toLowerCase(),
    getStructuredDigest(input.settings),
    getStructuredDigest(input.style),
    getBannerModelDigest(input.model, input.sourceToken)
  ]);
  return `banner-render:${createHash("sha256").update(renderInput).digest("hex")}`;
};

export const bannerModelDigest = (model: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(stableValue(model)))
    .digest("hex");

const getStructuredDigest = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
  const cached = structuredDigests.get(value);
  if (cached !== undefined) return cached;
  const digest = createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex");
  structuredDigests.set(value, digest);
  return digest;
};

const getBannerModelDigest = (model: unknown, sourceToken?: symbol): string => {
  if (sourceToken !== undefined) {
    const cached = sourceModelDigests.get(sourceToken);
    if (cached !== undefined) return cached;
    const digest = bannerModelDigest(model);
    sourceModelDigests.set(sourceToken, digest);
    if (sourceModelDigests.size > 1_024) {
      sourceModelDigests.delete(sourceModelDigests.keys().next().value as symbol);
    }
    return digest;
  }
  if (model === null || typeof model !== "object") return bannerModelDigest(model);
  const cached = modelDigests.get(model);
  if (cached !== undefined) return cached;
  const digest = bannerModelDigest(model);
  modelDigests.set(model, digest);
  return digest;
};

export const bannerModelToken = (digest: string): symbol => {
  let token = modelTokens.get(digest);
  if (token === undefined) {
    token = Symbol(digest);
    modelTokens.set(digest, token);
    if (modelTokens.size > 512) modelTokens.delete(modelTokens.keys().next().value as string);
  }
  return token;
};

const imageSourceTokens = new WeakMap<Buffer, symbol | undefined>();

export const getBannerImageRemainingTtlMs = (
  cache: MemoryCache | undefined,
  imageKey: string,
  sourceRemainingTtlMs?: number
): number | undefined => {
  if (cache === undefined) return sourceRemainingTtlMs;
  const imageRemainingTtlMs = cache.getRemainingTtlMs(imageKey) ?? 0;
  return sourceRemainingTtlMs === undefined
    ? imageRemainingTtlMs
    : Math.min(sourceRemainingTtlMs, imageRemainingTtlMs);
};

export const readWarmBannerImage = (
  cache: MemoryCache | undefined,
  imageKey: string,
  source: BannerSourceFreshness | undefined
): { image: Buffer; remainingTtlMs: number } | undefined => {
  if (cache === undefined || source === undefined) return undefined;

  const image = cache.get<Buffer>(imageKey);
  if (image === undefined) return undefined;
  if (imageSourceTokens.get(image) !== source.token) {
    cache.delete(imageKey);
    return undefined;
  }

  const remainingTtlMs = getBannerImageRemainingTtlMs(cache, imageKey, source.remainingTtlMs);
  if (remainingTtlMs === undefined) return undefined;
  return { image, remainingTtlMs };
};

export const getOrRenderBannerImage = async (
  cache: MemoryCache | undefined,
  imageKey: string,
  render: () => Promise<Buffer>,
  sourceToken: symbol | undefined,
  readSourceFreshness?: ReadBannerSourceFreshness
): Promise<Buffer> => {
  const renderAndRemember = async (): Promise<Buffer> => {
    const image = await render();
    imageSourceTokens.set(image, sourceToken);
    return image;
  };

  if (cache === undefined) return renderAndRemember();

  const sourceIsCurrent = (): boolean => {
    if (readSourceFreshness === undefined) return true;
    const current = readSourceFreshness();
    return sourceToken !== undefined && current?.token === sourceToken;
  };

  const getOrSet = () =>
    cache.getOrSet(imageKey, renderAndRemember, {
      isFresh: (image) =>
        image !== null && imageSourceTokens.get(image) === sourceToken && sourceIsCurrent(),
      cacheResult: (image) => image !== null && sourceIsCurrent(),
      ...(readSourceFreshness === undefined
        ? {}
        : {
            ttlMs: () => {
              const current = readSourceFreshness();
              return current !== undefined && current.token === sourceToken
                ? Math.min(
                    cache.getDefaultTtlMs(),
                    current.remainingTtlMs ?? cache.getDefaultTtlMs()
                  )
                : 0;
            }
          }),
      byteEstimate: (image) => image.length
    });

  let image = await getOrSet();
  while (imageSourceTokens.get(image) !== sourceToken && sourceIsCurrent()) {
    image = await getOrSet();
  }
  return image;
};

export const bannerCacheControl = (remainingSourceTtlMs?: number): string => {
  if (remainingSourceTtlMs === undefined) {
    return "public, max-age=60, stale-while-revalidate=300";
  }

  const maxAgeSeconds = Math.floor(Math.min(60_000, remainingSourceTtlMs) / 1000);
  const staleWhileRevalidateSeconds = Math.floor(
    Math.min(300_000, Math.max(0, remainingSourceTtlMs - maxAgeSeconds * 1000)) / 1000
  );
  return `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`;
};

export const bannerImageResponse = (
  image: Buffer,
  outputType: string,
  remainingSourceTtlMs?: number,
  sourceIsCurrent = true
): Response =>
  new Response(image, {
    headers: {
      "Content-Type": outputType === "jpg" ? "image/jpeg" : "image/png",
      "Content-Length": String(image.length),
      "Cache-Control": sourceIsCurrent ? bannerCacheControl(remainingSourceTtlMs) : "no-store"
    }
  });

export const getSourceWithFreshness = async <T>(
  cache: MemoryCache | undefined,
  key: string,
  fetch: () => Promise<T | null | typeof AUTHORITATIVE_SOURCE_MISSING>
): Promise<{ value: T; token: symbol | undefined }> => {
  if (cache === undefined) {
    const fetched = await fetch();
    return {
      value: fetched === AUTHORITATIVE_SOURCE_MISSING ? (null as T) : (fetched as T),
      token: undefined
    };
  }

  const stored = await cache.getOrSetWithFreshness<T | typeof cachedAuthoritativeMissing | null>(
    key,
    async () => {
      const fetched = await fetch();
      return fetched === AUTHORITATIVE_SOURCE_MISSING ? cachedAuthoritativeMissing : fetched;
    },
    {
      ttlMs: (value) => (value === cachedAuthoritativeMissing ? 15_000 : cache.getDefaultTtlMs()),
      cacheResult: (value) => value !== null
    }
  );
  return {
    value: stored.value === cachedAuthoritativeMissing ? (null as T) : (stored.value as T),
    token: stored.token
  };
};
