import { beforeAll, describe, expect, it } from "bun:test";
import type { AuthorBannerData } from "@mcbanners/banner-renderer";
import { registerRendererFonts } from "@mcbanners/banner-renderer";
import { MemoryCache } from "@mcbanners/cache";
import type { AuthorClient } from "@mcbanners/external-clients";
import { createFixtureAdapter, MC_STATUS_FIXTURES } from "@mcbanners/minecraft-status";
import { type AppCaches, createApp } from "../src/app";
import { type AuthorClients, buildAuthorBannerCacheKey } from "../src/routes/author-banner";

beforeAll(() => {
  registerRendererFonts();
});

const FIXTURE_AUTHOR: AuthorBannerData = {
  author: {
    name: "md_5",
    resourceCount: 42,
    logoBase64: null,
    downloadCount: 1_250_000,
    likes: null,
    reviews: 320
  },
  backend: "SPIGOT"
};

class FixtureAuthorClient implements AuthorClient {
  calls: string[] = [];

  constructor(private readonly data: AuthorBannerData | null = FIXTURE_AUTHOR) {}

  getAuthorBannerData(id: string): Promise<AuthorBannerData | null> {
    this.calls.push(id);
    return Promise.resolve(this.data);
  }
}

const makeApp = (authorClients: AuthorClients, caches?: AppCaches) =>
  createApp(createFixtureAdapter(MC_STATUS_FIXTURES), {}, caches, undefined, authorClients);

describe("GET /banner/author/:platform/:id/isValid", () => {
  it("returns true when an author client returns data", async () => {
    const res = await makeApp({ SPIGOT: new FixtureAuthorClient() }).request(
      "/banner/author/spigot/123/isValid"
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ valid: true });
  });

  it("returns false for missing authors and unknown platforms", async () => {
    const app = makeApp({ SPIGOT: new FixtureAuthorClient(null) });
    const missing = await app.request("/banner/author/spigot/123/isValid");
    const unknown = await app.request("/banner/author/unknown/123/isValid");

    expect(await missing.json()).toEqual({ valid: false });
    expect(await unknown.json()).toEqual({ valid: false });
  });

  it("short-caches only a typed authoritative absence", async () => {
    const client = new FixtureAuthorClient(null);
    const classified = Object.assign(client, {
      lookupAuthorBannerData: async (id: string) => {
        client.calls.push(id);
        return { kind: "absent" as const };
      }
    });
    const authorData = new MemoryCache({ ttlMs: 60_000, maxEntries: 10 });
    const app = makeApp({ SPIGOT: classified }, { authorData });

    await app.request("/banner/author/spigot/missing/isValid");
    await app.request("/banner/author/spigot/missing/isValid");

    expect(client.calls).toEqual(["missing"]);
    expect(authorData.stats().sets).toBe(1);
  });
});

describe("GET /banner/author/:platform/:id/banner", () => {
  it("renders PNG and JPG author banners", async () => {
    const app = makeApp({ SPIGOT: new FixtureAuthorClient() });
    const png = await app.request("/banner/author/spigot/123/banner.png");
    const jpg = await app.request("/banner/author/spigot/123/banner.jpg");

    expect(png.status).toBe(200);
    expect(png.headers.get("Content-Type")).toBe("image/png");
    expect((await png.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(jpg.status).toBe(200);
    expect(jpg.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("returns 404 for unknown platform or missing author", async () => {
    const app = makeApp({ SPIGOT: new FixtureAuthorClient(null) });
    const missing = await app.request("/banner/author/spigot/123/banner.png");
    const unknown = await app.request("/banner/author/unknown/123/banner.png");

    expect(missing.status).toBe(404);
    expect(unknown.status).toBe(404);
  });

  it("returns 400 for unsupported output filename", async () => {
    const res = await makeApp({ SPIGOT: new FixtureAuthorClient() }).request(
      "/banner/author/spigot/123/banner.webp"
    );

    expect(res.status).toBe(400);
  });

  it("normalizes platform casing and author id before client lookup", async () => {
    const client = new FixtureAuthorClient();
    const res = await makeApp({ MODRINTH: client }).request(
      "/banner/author/MoDrInTh/SomeUser/banner.png"
    );

    expect(res.status).toBe(200);
    expect(client.calls).toEqual(["someuser"]);
  });

  it("normalizes query order in the rendered author banner cache key", async () => {
    const cache = new MemoryCache({ ttlMs: 60_000, maxEntries: 50 });
    const app = makeApp({ SPIGOT: new FixtureAuthorClient() }, { authorBannerImage: cache });
    const first = await app.request(
      "/banner/author/spigot/123/banner.png?downloads__display=DL&author_name__display=A"
    );
    const second = await app.request(
      "/banner/author/spigot/123/banner.png?author_name__display=A&downloads__display=DL"
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(cache.stats().hits).toBeGreaterThan(0);
  });

  it("reuses a content-addressed image after reading cached author data", async () => {
    const client = new FixtureAuthorClient();
    const authorData = new MemoryCache({ ttlMs: 60_000, maxEntries: 50 });
    const authorImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 50 });
    const cachedApp = makeApp(
      { SPIGOT: client },
      {
        authorData,
        authorBannerImage: authorImage
      }
    );

    const first = await cachedApp.request("/banner/author/spigot/123/banner.png");
    const firstImage = Buffer.from(await first.arrayBuffer());
    const second = await cachedApp.request("/banner/author/spigot/123/banner.png");
    const secondImage = Buffer.from(await second.arrayBuffer());

    expect(first.status).toBe(200);
    expect(secondImage.equals(firstImage)).toBe(true);
    expect(client.calls).toEqual(["123"]);
    expect(authorData.stats().hits).toBe(1);
    expect(authorImage.stats().hits).toBe(1);
  });

  it("uses display override settings in render output", async () => {
    const app = makeApp({ SPIGOT: new FixtureAuthorClient() });
    const base = await app.request("/banner/author/spigot/123/banner.png");
    const custom = await app.request(
      "/banner/author/spigot/123/banner.png?author_name__display=Override"
    );

    expect(
      Buffer.from(await base.arrayBuffer()).equals(Buffer.from(await custom.arrayBuffer()))
    ).toBe(false);
  });

  it("canonicalizes effective settings and ignores unsupported query keys", () => {
    expect(buildAuthorBannerCacheKey("SPIGOT", "123", "PNG", { ignored: "value" })).toBe(
      buildAuthorBannerCacheKey("spigot", "123", "png", {})
    );
    expect(buildAuthorBannerCacheKey("SPIGOT", "123", "PNG", { author_name__x: "104" })).toBe(
      buildAuthorBannerCacheKey("SPIGOT", "123", "PNG", {})
    );
  });

  it("serializes rendered query values without delimiter collisions", () => {
    expect(
      buildAuthorBannerCacheKey("SPIGOT", "123", "PNG", {
        author_name__display: "A&downloads__display=B"
      })
    ).not.toBe(
      buildAuthorBannerCacheKey("SPIGOT", "123", "PNG", {
        author_name__display: "A",
        downloads__display: "B"
      })
    );
  });
});
