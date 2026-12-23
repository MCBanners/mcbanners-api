import { describe, expect, it } from "bun:test";
import { MemoryCache } from "@mcbanners/cache";
import {
  AUTHORITATIVE_SOURCE_MISSING,
  bannerModelDigest,
  bannerModelToken,
  getBannerImageRemainingTtlMs,
  getOrRenderBannerImage,
  getSourceWithFreshness,
  readWarmBannerImage
} from "../src/routes/banner-image-cache";

describe("banner image freshness", () => {
  it("addresses rendered output by model content, including changed logo bytes", () => {
    expect(bannerModelDigest({ title: "same", logo: "YWJj" })).toBe(
      bannerModelDigest({ title: "same", logo: "YWJj" })
    );
    expect(bannerModelDigest({ title: "same", logo: "YWJj" })).not.toBe(
      bannerModelDigest({ title: "same", logo: "ZGVm" })
    );
    expect(bannerModelDigest({ title: "changed", logo: "YWJj" })).not.toBe(
      bannerModelDigest({ title: "same", logo: "YWJj" })
    );
  });

  it("reuses encoded bytes for unchanged model content after a source refresh", async () => {
    const imageCache = new MemoryCache({ ttlMs: 60_000, maxEntries: 4, maxBytes: 1024 });
    const digest = bannerModelDigest({ title: "same", logo: "YWJj" });
    const token = bannerModelToken(digest);
    const image = Buffer.from("encoded png bytes");
    let renders = 0;
    const render = async () => {
      renders += 1;
      return image;
    };
    await getOrRenderBannerImage(imageCache, `banner:${digest}`, render, token);
    await getOrRenderBannerImage(imageCache, `banner:${digest}`, render, bannerModelToken(digest));
    expect(renders).toBe(1);
  });

  it("retains a content-addressed image across source refresh with unchanged model", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 60_000, maxEntries: 4 });
    const imageCache = new MemoryCache({ ttlMs: 60_000, maxEntries: 4 });
    const model = { title: "unchanged", logo: "YWJj" };
    const key = `banner:${bannerModelDigest(model)}`;
    const token = bannerModelToken(key);
    const image = Buffer.from("encoded image");
    let renders = 0;
    const render = async () => {
      renders += 1;
      return image;
    };
    sourceCache.set("source", model);
    const readFreshness = () => {
      const current = sourceCache.getEntryFreshness("source");
      return current === undefined ? undefined : { token, remainingTtlMs: current.remainingTtlMs };
    };

    await getOrRenderBannerImage(imageCache, key, render, token, readFreshness);
    sourceCache.set("source", structuredClone(model));
    await getOrRenderBannerImage(imageCache, key, render, token, readFreshness);

    expect(renders).toBe(1);
    expect(imageCache.stats().hits).toBe(1);
  });

  it("short-caches authoritative absence and retries after its TTL", async () => {
    const cache = new MemoryCache({ ttlMs: 60_000 });
    let now = 10_000;
    const realNow = Date.now;
    Date.now = () => now;
    let requests = 0;
    try {
      const absent = async () => {
        requests += 1;
        return AUTHORITATIVE_SOURCE_MISSING;
      };
      expect((await getSourceWithFreshness(cache, "source", absent)).value).toBeNull();
      expect((await getSourceWithFreshness(cache, "source", absent)).value).toBeNull();
      expect(requests).toBe(1);
      now += 15_001;
      expect(
        (
          await getSourceWithFreshness(cache, "source", async () => {
            requests += 1;
            return { recovered: true };
          })
        ).value
      ).toEqual({ recovered: true });
      expect(requests).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  it("does not cache unclassified null results", async () => {
    const cache = new MemoryCache({ ttlMs: 60_000 });
    let requests = 0;
    const unavailable = async () => {
      requests += 1;
      return null;
    };

    expect((await getSourceWithFreshness(cache, "source", unavailable)).value).toBeNull();
    expect((await getSourceWithFreshness(cache, "source", unavailable)).value).toBeNull();
    expect(requests).toBe(2);
    expect(cache.stats().sets).toBe(0);
  });

  it("does not negative-cache transient source failures and recovers on retry", async () => {
    const cache = new MemoryCache({ ttlMs: 60_000, maxEntries: 4 });
    let requests = 0;
    await expect(
      getSourceWithFreshness(cache, "source", async () => {
        requests += 1;
        throw new Error("upstream timeout");
      })
    ).rejects.toThrow("upstream timeout");
    const recovered = await getSourceWithFreshness(cache, "source", async () => {
      requests += 1;
      return { recovered: true };
    });

    expect(recovered.value).toEqual({ recovered: true });
    expect(requests).toBe(2);
    expect(cache.stats().sets).toBe(1);
  });

  it("returns warm images only while their source token is current", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 60_000 });
    const imageCache = new MemoryCache({ ttlMs: 60_000 });
    sourceCache.set("source", "original");
    const originalSource = sourceCache.getEntryFreshness("source");
    expect(originalSource).toBeDefined();

    await getOrRenderBannerImage(
      imageCache,
      "image",
      async () => Buffer.from("original image"),
      originalSource?.token,
      () => sourceCache.getEntryFreshness("source")
    );
    expect(readWarmBannerImage(imageCache, "image", originalSource)).toBeDefined();

    sourceCache.set("source", "replacement");
    expect(readWarmBannerImage(imageCache, "image", sourceCache.getEntryFreshness("source"))).toBe(
      undefined
    );
    expect(imageCache.get<Buffer>("image")).toBeUndefined();
  });

  it("keeps family render TTL and caps response freshness at the source TTL", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 40 });
    const imageCache = new MemoryCache({ ttlMs: 60_000 });
    sourceCache.set("source", "value");
    const source = sourceCache.getEntryFreshness("source");

    await getOrRenderBannerImage(
      imageCache,
      "image",
      async () => Buffer.from("image"),
      source?.token,
      () => sourceCache.getEntryFreshness("source")
    );

    expect(imageCache.getRemainingTtlMs("image")).toBeGreaterThan(40);
    expect(
      getBannerImageRemainingTtlMs(imageCache, "image", source?.remainingTtlMs)
    ).toBeLessThanOrEqual(40);
  });

  it("does not cache a render if its source changes while rendering", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 60_000 });
    const imageCache = new MemoryCache({ ttlMs: 60_000 });
    sourceCache.set("source", "original");
    const originalSource = sourceCache.getEntryFreshness("source");
    let finishRender: ((image: Buffer) => void) | undefined;

    const rendered = getOrRenderBannerImage(
      imageCache,
      "image",
      () =>
        new Promise<Buffer>((resolve) => {
          finishRender = resolve;
        }),
      originalSource?.token,
      () => sourceCache.getEntryFreshness("source")
    );
    sourceCache.set("source", "replacement");
    finishRender?.(Buffer.from("outdated image"));
    await rendered;

    expect(imageCache.get<Buffer>("image")).toBeUndefined();
  });

  it("does not share an old in-flight image with a request for a replacement source", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 60_000 });
    const imageCache = new MemoryCache({ ttlMs: 60_000 });
    sourceCache.set("source", "original");
    const originalSource = sourceCache.getEntryFreshness("source");
    let finishOldRender: ((image: Buffer) => void) | undefined;
    const oldRequest = getOrRenderBannerImage(
      imageCache,
      "image",
      () =>
        new Promise<Buffer>((resolve) => {
          finishOldRender = resolve;
        }),
      originalSource?.token,
      () => sourceCache.getEntryFreshness("source")
    );

    sourceCache.set("source", "replacement");
    const replacementSource = sourceCache.getEntryFreshness("source");
    const replacementImage = Buffer.from("replacement image");
    let replacementRenders = 0;
    const replacementRequest = getOrRenderBannerImage(
      imageCache,
      "image",
      async () => {
        replacementRenders += 1;
        return replacementImage;
      },
      replacementSource?.token,
      () => sourceCache.getEntryFreshness("source")
    );

    finishOldRender?.(Buffer.from("outdated image"));
    await oldRequest;

    expect(await replacementRequest).toBe(replacementImage);
    expect(replacementRenders).toBe(1);
    expect(imageCache.get<Buffer>("image")).toBe(replacementImage);
  });

  it("treats expired source entries as unavailable for warm image hits", async () => {
    const sourceCache = new MemoryCache({ ttlMs: 1 });
    const imageCache = new MemoryCache({ ttlMs: 60_000 });
    sourceCache.set("source", "value", 1);
    const source = sourceCache.getEntryFreshness("source");
    expect(source).toBeDefined();
    await getOrRenderBannerImage(
      imageCache,
      "image",
      async () => Buffer.from("image"),
      source?.token,
      () => sourceCache.getEntryFreshness("source")
    );
    await Bun.sleep(5);

    expect(readWarmBannerImage(imageCache, "image", sourceCache.getEntryFreshness("source"))).toBe(
      undefined
    );
  });
});
