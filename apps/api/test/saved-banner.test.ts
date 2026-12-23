import { beforeAll, describe, expect, it } from "bun:test";
import type { AuthorBannerData } from "@mcbanners/banner-renderer";
import {
  type MemberBannerData,
  type ResourceBannerData,
  registerRendererFonts,
  type TeamBannerData
} from "@mcbanners/banner-renderer";
import { MemoryCache } from "@mcbanners/cache";
import {
  decodeBannerTypeOrdinal,
  type InsertSavedBannerInput,
  prepareSavedBannerInsert,
  type SavedBannerRepository,
  type SavedBannerRow
} from "@mcbanners/db";
import type {
  AuthorClient,
  ClientLookupResult,
  MemberClient,
  ResourceClient,
  TeamClient
} from "@mcbanners/external-clients";
import {
  createFixtureAdapter,
  MC_STATUS_FIXTURES,
  type MinecraftStatusAdapter
} from "@mcbanners/minecraft-status";
import { createApp, type ResourceClients } from "../src/app";

beforeAll(() => {
  registerRendererFonts();
});

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const FIXTURE_SPIGOT_RESOURCE: ResourceBannerData = {
  resource: {
    name: "EssentialsX",
    logoBase64: TINY_PNG_B64,
    downloadCount: 1_250_000,
    lastUpdated: null,
    rating: { count: 4320, average: 4.5 },
    price: null
  },
  author: { name: "md_5" },
  backend: "SPIGOT"
};

const FIXTURE_MODRINTH_RESOURCE: ResourceBannerData = {
  resource: {
    name: "Sodium",
    logoBase64: TINY_PNG_B64,
    downloadCount: 3_500_000,
    lastUpdated: "2024-07-01T00:00:00Z",
    rating: { count: 0, average: null },
    price: null
  },
  author: { name: "jellysquid3" },
  backend: "MODRINTH"
};

const FIXTURE_SPIGOT_AUTHOR: AuthorBannerData = {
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

const FIXTURE_BUILTBYBIT_MEMBER: MemberBannerData = {
  member: {
    name: "DevUser",
    rank: "Premium",
    joinDate: "5/15/2024",
    logoBase64: null,
    posts: 1250,
    positiveFeedback: 40,
    negativeFeedback: 5
  }
};

const FIXTURE_POLYMART_TEAM: TeamBannerData = {
  team: {
    name: "PluginTeam",
    logoBase64: null,
    resourceCount: 12,
    resourceDownloads: 250_000,
    resourceRatings: 3400,
    resourceAverageRating: 4
  }
};

class FixtureResourceClient {
  calls = 0;

  constructor(private readonly data: ResourceBannerData | null) {}

  getResourceBannerData(): Promise<ResourceBannerData | null> {
    this.calls++;
    return Promise.resolve(this.data);
  }
}

class FixtureAuthorClient {
  constructor(private readonly data: AuthorBannerData | null) {}

  getAuthorBannerData(): Promise<AuthorBannerData | null> {
    return Promise.resolve(this.data);
  }
}

class FixtureMemberClient {
  constructor(private readonly data: MemberBannerData | null) {}

  getMemberBannerData(): Promise<MemberBannerData | null> {
    return Promise.resolve(this.data);
  }
}

class FixtureTeamClient {
  constructor(private readonly data: TeamBannerData | null) {}

  getTeamBannerData(): Promise<TeamBannerData | null> {
    return Promise.resolve(this.data);
  }
}

class InMemorySavedBannerRepository implements SavedBannerRepository {
  private nextId = 1;
  readonly inserted: SavedBannerRow[] = [];
  findCalls = 0;
  private readonly rows = new Map<string, SavedBannerRow>();

  constructor(rows: readonly SavedBannerRow[] = []) {
    for (const row of rows) {
      this.rows.set(row.mnemonic, row);
      this.nextId = Math.max(this.nextId, row.id + 1);
    }
  }

  findByMnemonic(mnemonic: string): Promise<SavedBannerRow | null> {
    this.findCalls++;
    return Promise.resolve(this.rows.get(mnemonic) ?? null);
  }

  findAllByOwner(owner: string): Promise<readonly SavedBannerRow[]> {
    return Promise.resolve([...this.rows.values()].filter((row) => row.owner === owner));
  }

  insertSavedBanner(input: InsertSavedBannerInput): Promise<SavedBannerRow> {
    const insert = prepareSavedBannerInsert(input);
    const row: SavedBannerRow = {
      id: this.nextId,
      type: insert.type,
      owner: insert.owner ?? null,
      mnemonic: insert.mnemonic,
      metadata: insert.metadata,
      settings: insert.settings
    };

    this.nextId += 1;
    this.inserted.push(row);
    this.rows.set(row.mnemonic, row);
    return Promise.resolve(row);
  }
}

const makeSavedApp = (
  repository = new InMemorySavedBannerRepository(),
  resourceClients: ResourceClients = {
    SPIGOT: new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE),
    MODRINTH: new FixtureResourceClient(FIXTURE_MODRINTH_RESOURCE)
  },
  minecraftAdapter: MinecraftStatusAdapter = createFixtureAdapter(MC_STATUS_FIXTURES),
  authorClients = { SPIGOT: new FixtureAuthorClient(FIXTURE_SPIGOT_AUTHOR) },
  memberClients = { BUILTBYBIT: new FixtureMemberClient(FIXTURE_BUILTBYBIT_MEMBER) },
  teamClients = { POLYMART: new FixtureTeamClient(FIXTURE_POLYMART_TEAM) }
) =>
  createApp(
    minecraftAdapter,
    resourceClients,
    undefined,
    { savedBanners: repository },
    authorClients,
    memberClients,
    teamClients
  );

const makeLookupState = <T>(result: ClientLookupResult<T>) => ({
  result,
  calls: 0
});

const makeSharedAbsenceApp = (initial: "absent" | "unavailable" | "found" = "absent") => {
  const makeResult = <T>(data: T): ClientLookupResult<T> =>
    initial === "found"
      ? { kind: "found", data }
      : initial === "absent"
        ? { kind: "absent" }
        : { kind: "unavailable" };
  const resourceState = makeLookupState(makeResult(FIXTURE_SPIGOT_RESOURCE));
  const authorState = makeLookupState(makeResult(FIXTURE_SPIGOT_AUTHOR));
  const memberState = makeLookupState(makeResult(FIXTURE_BUILTBYBIT_MEMBER));
  const teamState = makeLookupState(makeResult(FIXTURE_POLYMART_TEAM));
  const resourceClient: ResourceClient = {
    getResourceBannerData: async () =>
      resourceState.result.kind === "found" ? resourceState.result.data : null,
    lookupResourceBannerData: async () => {
      resourceState.calls += 1;
      return resourceState.result;
    }
  };
  const authorClient: AuthorClient = {
    getAuthorBannerData: async () =>
      authorState.result.kind === "found" ? authorState.result.data : null,
    lookupAuthorBannerData: async () => {
      authorState.calls += 1;
      return authorState.result;
    }
  };
  const memberClient: MemberClient = {
    getMemberBannerData: async () =>
      memberState.result.kind === "found" ? memberState.result.data : null,
    lookupMemberBannerData: async () => {
      memberState.calls += 1;
      return memberState.result;
    }
  };
  const teamClient: TeamClient = {
    getTeamBannerData: async () =>
      teamState.result.kind === "found" ? teamState.result.data : null,
    lookupTeamBannerData: async () => {
      teamState.calls += 1;
      return teamState.result;
    }
  };
  const repository = new InMemorySavedBannerRepository([
    savedRow({ mnemonic: "abcdefghijklmn", type: 3, metadata: '{"resource_id":"shared"}' }),
    savedRow({ mnemonic: "abcdefghijklmz", type: 2, metadata: '{"author_id":"shared"}' }),
    savedRow({ mnemonic: "abcdefghijklmq", type: 11, metadata: '{"member_id":"shared"}' }),
    savedRow({ mnemonic: "abcdefghijklmw", type: 14, metadata: '{"team_id":"shared"}' })
  ]);
  const caches = {
    resourceData: new MemoryCache({ ttlMs: 60_000, maxEntries: 20 }),
    authorData: new MemoryCache({ ttlMs: 60_000, maxEntries: 20 }),
    memberData: new MemoryCache({ ttlMs: 60_000, maxEntries: 20 }),
    teamData: new MemoryCache({ ttlMs: 60_000, maxEntries: 20 })
  };
  const app = createApp(
    createFixtureAdapter(MC_STATUS_FIXTURES),
    { SPIGOT: resourceClient },
    caches,
    { savedBanners: repository },
    { SPIGOT: authorClient },
    { BUILTBYBIT: memberClient },
    { POLYMART: teamClient }
  );
  return {
    app,
    caches,
    states: { resource: resourceState, author: authorState, member: memberState, team: teamState },
    paths: [
      {
        family: "resource",
        direct: "/banner/resource/spigot/shared/banner.png",
        saved: "/banner/saved/abcdefghijklmn.png",
        cache: caches.resourceData,
        state: resourceState,
        recover: () => {
          resourceState.result = { kind: "found", data: FIXTURE_SPIGOT_RESOURCE };
        }
      },
      {
        family: "author",
        direct: "/banner/author/spigot/shared/banner.png",
        saved: "/banner/saved/abcdefghijklmz.png",
        cache: caches.authorData,
        state: authorState,
        recover: () => {
          authorState.result = { kind: "found", data: FIXTURE_SPIGOT_AUTHOR };
        }
      },
      {
        family: "member",
        direct: "/banner/member/builtbybit/shared/banner.png",
        saved: "/banner/saved/abcdefghijklmq.png",
        cache: caches.memberData,
        state: memberState,
        recover: () => {
          memberState.result = { kind: "found", data: FIXTURE_BUILTBYBIT_MEMBER };
        }
      },
      {
        family: "team",
        direct: "/banner/team/polymart/shared/banner.png",
        saved: "/banner/saved/abcdefghijklmw.png",
        cache: caches.teamData,
        state: teamState,
        recover: () => {
          teamState.result = { kind: "found", data: FIXTURE_POLYMART_TEAM };
        }
      }
    ]
  };
};

describe("direct and saved routes share authoritative absence results", () => {
  it("returns 404 for direct then saved lookups across all marketplace families", async () => {
    const { app, paths } = makeSharedAbsenceApp();

    for (const item of paths) {
      expect((await app.request(item.direct)).status).toBe(404);
      expect((await app.request(item.saved)).status).toBe(404);
      expect(item.state.calls).toBe(1);
      expect(item.cache.stats().sets).toBe(1);
    }
  });

  it("returns 404 for saved then direct lookups across all marketplace families", async () => {
    const { app, paths } = makeSharedAbsenceApp();

    for (const item of paths) {
      expect((await app.request(item.saved)).status).toBe(404);
      expect((await app.request(item.direct)).status).toBe(404);
      expect(item.state.calls).toBe(1);
      expect(item.cache.stats().sets).toBe(1);
    }
  });

  it("does not cache transient failures and recovers across direct and saved routes", async () => {
    const { app, paths } = makeSharedAbsenceApp("unavailable");

    for (const item of paths) {
      expect((await app.request(item.direct)).status).toBe(404);
      expect((await app.request(item.saved)).status).toBe(404);
      expect(item.state.calls).toBe(2);
      expect(item.cache.stats().sets).toBe(0);

      item.recover();
      expect((await app.request(item.direct)).status).toBe(200);
      expect((await app.request(item.saved)).status).toBe(200);
      expect(item.state.calls).toBe(3);
    }
  });

  it("expires authoritative absence and recovers saved then direct across all families", async () => {
    const { app, paths } = makeSharedAbsenceApp();
    for (const item of paths) expect((await app.request(item.direct)).status).toBe(404);

    await Bun.sleep(15_020);

    for (const item of paths) {
      item.recover();
      expect((await app.request(item.saved)).status).toBe(200);
      expect((await app.request(item.direct)).status).toBe(200);
      expect(item.state.calls).toBe(2);
    }
  }, 20_000);
});

const savedRow = (
  overrides: Partial<SavedBannerRow> & Pick<SavedBannerRow, "mnemonic">
): SavedBannerRow => ({
  id: 1,
  type: 4,
  owner: null,
  metadata: '{"server_host":"mc.hypixel.net","server_port":"25565"}',
  settings: "{}",
  ...overrides
});

describe("POST /banner/saved/save", () => {
  it("returns 503 when the runtime exposes saved routes without a repository", async () => {
    const app = createApp(createFixtureAdapter(MC_STATUS_FIXTURES), {}, undefined, {
      savedBanners: null
    });
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "MINECRAFT_SERVER",
        metadata: { server_host: "mc.hypixel.net" }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(503);
  });

  it("saves an anonymous banner and returns a legacy-compatible row shape", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "SPIGOT_RESOURCE",
        metadata: { resource_id: "12345" },
        settings: { resource_name__display: "EssentialsX" }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as SavedBannerRow & { bannerType: string };

    expect(body.id).toBe(1);
    expect(body.type).toBe(3);
    expect(body.bannerType).toBe("SPIGOT_RESOURCE");
    expect(body.owner).toBeNull();
    expect(body.mnemonic).toMatch(/^[A-Za-z]{14}$/);
    expect(body.metadata).toBe('{"resource_id":"12345"}');
    expect(body.settings).toBe('{"resource_name__display":"EssentialsX"}');
    expect(repository.inserted[0]?.owner).toBeNull();
  });

  it("coerces numeric metadata values to strings for legacy DB storage", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "MINECRAFT_SERVER",
        metadata: { server_host: "mc.hypixel.net", server_port: 25565 },
        settings: {}
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(200);
    expect(repository.inserted[0]?.metadata).toBe(
      '{"server_host":"mc.hypixel.net","server_port":"25565"}'
    );
  });

  it("coerces numeric, boolean, and null settings values to strings", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "SPIGOT_RESOURCE",
        metadata: { resource_id: "12345" },
        settings: {
          reviews__enable: false,
          author_name__font_size: 18,
          author_name__display: null
        }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(200);
    expect(repository.inserted[0]?.settings).toBe(
      '{"reviews__enable":"false","author_name__font_size":"18","author_name__display":"null"}'
    );
  });

  it("accepts compatible numeric BannerType ordinals", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: 4,
        metadata: { server_host: "mc.hypixel.net" },
        settings: {}
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(200);
    expect(decodeBannerTypeOrdinal(repository.inserted[0]!.type)).toBe("MINECRAFT_SERVER");
  });

  it("returns 400 when metadata is missing or empty", async () => {
    const app = makeSavedApp();

    const missing = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({ type: "SPIGOT_RESOURCE", settings: {} }),
      headers: { "Content-Type": "application/json" }
    });
    const empty = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({ type: "SPIGOT_RESOURCE", metadata: {}, settings: {} }),
      headers: { "Content-Type": "application/json" }
    });

    expect(missing.status).toBe(400);
    expect(empty.status).toBe(400);
  });

  it("returns 400 for nested metadata or settings values", async () => {
    const app = makeSavedApp();

    const nestedMetadata = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "SPIGOT_RESOURCE",
        metadata: { resource_id: { value: "12345" } },
        settings: {}
      }),
      headers: { "Content-Type": "application/json" }
    });
    const nestedSettings = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "SPIGOT_RESOURCE",
        metadata: { resource_id: "12345" },
        settings: { author_name__display: ["EssentialsX"] }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(nestedMetadata.status).toBe(400);
    expect(nestedSettings.status).toBe(400);
  });

  it("defaults missing settings to an empty JSON object", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "MINECRAFT_SERVER",
        metadata: { server_host: "mc.hypixel.net" }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(200);
    expect(repository.inserted[0]?.settings).toBe("{}");
  });

  it("returns 400 for invalid banner type", async () => {
    const app = makeSavedApp();
    const res = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "NOT_A_BANNER",
        metadata: { resource_id: "12345" },
        settings: {}
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(res.status).toBe(400);
  });

  it("recalls a banner saved with primitive metadata after values are stringified", async () => {
    const repository = new InMemorySavedBannerRepository();
    const app = makeSavedApp(repository);
    const save = await app.request("/banner/saved/save", {
      method: "POST",
      body: JSON.stringify({
        type: "MINECRAFT_SERVER",
        metadata: { server_host: "mc.hypixel.net", server_port: 25565 },
        settings: { server_version__enable: true }
      }),
      headers: { "Content-Type": "application/json" }
    });

    expect(save.status).toBe(200);
    const row = repository.inserted[0]!;
    const recall = await app.request(`/banner/saved/${row.mnemonic}.png`);

    expect(recall.status).toBe(200);
    expect(recall.headers.get("Content-Type")).toBe("image/png");
  });
});

describe("GET /banner/saved/:mnemonic.:outputType", () => {
  it("returns 503 for recall when the runtime exposes saved routes without a repository", async () => {
    const app = createApp(createFixtureAdapter(MC_STATUS_FIXTURES), {}, undefined, {
      savedBanners: null
    });
    const res = await app.request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(503);
  });

  it("returns 404 for a missing mnemonic", async () => {
    const res = await makeSavedApp().request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(404);
  });

  it("returns a safe 500 for an invalid stored ordinal", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", type: 999 })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(500);
  });

  it("returns a safe 500 for invalid stored JSON", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", metadata: "not json" })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(500);
  });

  it("recalls a Minecraft server saved banner as PNG", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn" })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60, stale-while-revalidate=300");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("recalls a Minecraft server saved banner as JPG", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn" })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.jpg");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("coalesces saved lookups and caches each output format separately", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn" })
    ]);
    const savedBannerData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const savedBannerImage = new MemoryCache({
      ttlMs: 60_000,
      maxEntries: 100,
      maxBytes: 10_000_000
    });
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      {},
      { savedBannerData, savedBannerImage },
      { savedBanners: repository }
    );

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () => app.request("/banner/saved/abcdefghijklmn.png"))
    );
    expect(concurrent.every((response) => response.status === 200)).toBe(true);
    expect(repository.findCalls).toBe(1);
    expect(savedBannerImage.stats().sets).toBe(1);
    expect(savedBannerImage.stats().coalesced).toBeGreaterThan(0);

    const jpg = await app.request("/banner/saved/abcdefghijklmn.jpg");
    expect(jpg.status).toBe(200);
    expect(jpg.headers.get("Content-Type")).toBe("image/jpeg");
    expect(repository.findCalls).toBe(1);
    expect(savedBannerImage.stats().sets).toBe(2);

    await app.request("/banner/saved/abcdefghijklmn.png");
    expect(repository.findCalls).toBe(1);
    expect(savedBannerImage.stats().hits).toBeGreaterThan(0);
  });

  it("does not retain a row larger than the saved-row cache byte budget", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        metadata: JSON.stringify({ server_host: "mc.hypixel.net", large: "x".repeat(100) })
      })
    ]);
    const savedBannerData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100, maxBytes: 100 });
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      {},
      { savedBannerData },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const second = await app.request("/banner/saved/abcdefghijklmn.png");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(repository.findCalls).toBe(2);
    expect(savedBannerData.stats().evictions).toBe(2);
  });

  it("reuses the marketplace data cache shared with resource banners", async () => {
    const client = new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE);
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      }),
      savedRow({
        id: 2,
        mnemonic: "abcdefghijklmz",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const second = await app.request("/banner/saved/abcdefghijklmz.png");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(client.calls).toBe(0);
    expect(resourceData.stats().hits).toBe(2);
  });

  it("reuses a direct render for a saved legacy-ordinal banner with matching metadata", async () => {
    const client = new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const resourceBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const savedBannerImage = new MemoryCache({
      ttlMs: 60_000,
      maxEntries: 200,
      maxBytes: 50_000_000
    });
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}',
        settings: "{}"
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData, savedBannerImage, bannerRenderImages: { resource: resourceBannerImage } },
      { savedBanners: repository }
    );

    const direct = await app.request("/banner/resource/spigot/12345/banner.png");
    const directBytes = Buffer.from(await direct.arrayBuffer());
    const saved = await app.request("/banner/saved/abcdefghijklmn.png");
    const savedBytes = Buffer.from(await saved.arrayBuffer());
    const savedAgain = await app.request("/banner/saved/abcdefghijklmn.png");
    const savedAgainBytes = Buffer.from(await savedAgain.arrayBuffer());
    resourceData.set("resource:spigot:12345", { ...FIXTURE_SPIGOT_RESOURCE });
    const refreshed = await app.request("/banner/saved/abcdefghijklmn.png");
    const refreshedBytes = Buffer.from(await refreshed.arrayBuffer());

    expect(direct.status).toBe(200);
    expect(saved.status).toBe(200);
    expect(savedBytes.equals(directBytes)).toBe(true);
    expect(savedAgainBytes.equals(directBytes)).toBe(true);
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("Cache-Control")).not.toBe("no-store");
    expect(refreshedBytes.equals(directBytes)).toBe(true);
    expect(client.calls).toBe(1);
    expect(resourceBannerImage.stats().sets).toBe(1);
    expect(resourceBannerImage.stats().hits).toBe(1);
    expect(savedBannerImage.stats().sets).toBe(1);
    expect(savedBannerImage.stats().hits).toBe(2);
  });

  it("coalesces a marketplace lookup shared by different saved banners", async () => {
    const client = new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      }),
      savedRow({
        id: 2,
        mnemonic: "abcdefghijklmz",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData },
      { savedBanners: repository }
    );

    const responses = await Promise.all([
      app.request("/banner/saved/abcdefghijklmn.png"),
      app.request("/banner/saved/abcdefghijklmz.png")
    ]);
    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(client.calls).toBe(1);
    expect(resourceData.stats().coalesced).toBeGreaterThan(0);
  });

  it("expires and invalidates an image when its source data refreshes", async () => {
    const refreshedData: ResourceBannerData = {
      ...FIXTURE_SPIGOT_RESOURCE,
      resource: { ...FIXTURE_SPIGOT_RESOURCE.resource, name: "Refreshed Resource" }
    };
    const client = new FixtureResourceClient(refreshedData);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE, 120);
    const savedBannerImage = new MemoryCache({
      ttlMs: 60_000,
      maxEntries: 100,
      maxBytes: 10_000_000
    });
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      {
        resourceData,
        savedBannerImage,
        savedBannerImageTtl: {
          server: 30_000,
          resource: 60_000,
          author: 300_000,
          member: 300_000,
          team: 300_000
        }
      },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const firstImage = new Uint8Array(await first.arrayBuffer());
    const imageTtl = savedBannerImage.getRemainingTtlMs("saved-banner:abcdefghijklmn:png");
    expect(first.status).toBe(200);
    expect(client.calls).toBe(0);
    expect(imageTtl).toBeGreaterThan(30);
    expect(imageTtl).toBeLessThanOrEqual(120);

    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await app.request("/banner/saved/abcdefghijklmn.png");
    const secondImage = new Uint8Array(await second.arrayBuffer());
    expect(second.status).toBe(200);
    expect(client.calls).toBe(1);
    expect(savedBannerImage.stats().deletes).toBe(1);
    expect(secondImage).not.toEqual(firstImage);
  });

  it("invalidates a rendered image when its source cache entry is replaced before expiry", async () => {
    const refreshedData: ResourceBannerData = {
      ...FIXTURE_SPIGOT_RESOURCE,
      resource: { ...FIXTURE_SPIGOT_RESOURCE.resource, name: "Replaced Resource" }
    };
    const client = new FixtureResourceClient(refreshedData);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE);
    const savedBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", type: 3, metadata: '{"resource_id":"12345"}' })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData, savedBannerImage },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const firstImage = new Uint8Array(await first.arrayBuffer());
    resourceData.set("resource:spigot:12345", refreshedData);
    const second = await app.request("/banner/saved/abcdefghijklmn.png");
    const secondImage = new Uint8Array(await second.arrayBuffer());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(client.calls).toBe(0);
    expect(savedBannerImage.stats().deletes).toBe(1);
    expect(secondImage).not.toEqual(firstImage);
  });

  it("returns the rendered snapshot without caching if its source changes during rendering", async () => {
    const refreshedData: ResourceBannerData = {
      ...FIXTURE_SPIGOT_RESOURCE,
      resource: { ...FIXTURE_SPIGOT_RESOURCE.resource, name: "Concurrent Replacement" }
    };
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const replacedKey = "resource:spigot:12345";
    let replaced = false;
    const renderingData: ResourceBannerData = {
      ...FIXTURE_SPIGOT_RESOURCE,
      resource: {
        ...FIXTURE_SPIGOT_RESOURCE.resource,
        get logoBase64() {
          if (!replaced) {
            replaced = true;
            resourceData.set(replacedKey, refreshedData);
          }
          return TINY_PNG_B64;
        }
      }
    };
    resourceData.set(replacedKey, renderingData);
    const savedBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", type: 3, metadata: '{"resource_id":"12345"}' })
    ]);
    const client = new FixtureResourceClient(refreshedData);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData, savedBannerImage },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const firstImage = new Uint8Array(await first.arrayBuffer());
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(firstImage.byteLength).toBeGreaterThan(0);
    expect(replaced).toBe(true);
    expect(savedBannerImage.stats().sets).toBe(0);

    const second = await app.request("/banner/saved/abcdefghijklmn.png");
    const secondImage = new Uint8Array(await second.arrayBuffer());
    expect(second.status).toBe(200);
    expect(second.headers.get("Cache-Control")).toMatch(
      /^public, max-age=\d+, stale-while-revalidate=\d+$/
    );
    expect(savedBannerImage.stats().sets).toBe(1);
    expect(secondImage).not.toEqual(firstImage);
  });

  it("invalidates a rendered image when its source cache entry is evicted before expiry", async () => {
    const refreshedData: ResourceBannerData = {
      ...FIXTURE_SPIGOT_RESOURCE,
      resource: { ...FIXTURE_SPIGOT_RESOURCE.resource, name: "Eviction Refresh" }
    };
    const client = new FixtureResourceClient(refreshedData);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 1 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE);
    const savedBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", type: 3, metadata: '{"resource_id":"12345"}' })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      { resourceData, savedBannerImage },
      { savedBanners: repository }
    );

    const first = await app.request("/banner/saved/abcdefghijklmn.png");
    const firstImage = new Uint8Array(await first.arrayBuffer());
    resourceData.set("resource:spigot:another", FIXTURE_SPIGOT_RESOURCE);
    const second = await app.request("/banner/saved/abcdefghijklmn.png");
    const secondImage = new Uint8Array(await second.arrayBuffer());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(resourceData.stats().evictions).toBeGreaterThan(0);
    expect(client.calls).toBe(1);
    expect(savedBannerImage.stats().deletes).toBe(1);
    expect(secondImage).not.toEqual(firstImage);
  });

  it("uses the matching banner family's rendered-image TTL", async () => {
    const client = new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE);
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE, 5_000);
    const savedBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: client },
      {
        resourceData,
        savedBannerImage,
        savedBannerImageTtl: {
          server: 30,
          resource: 2_000,
          author: 300_000,
          member: 300_000,
          team: 300_000
        }
      },
      { savedBanners: repository }
    );

    const response = await app.request("/banner/saved/abcdefghijklmn.png");
    const remainingImageTtl = savedBannerImage.getRemainingTtlMs("saved-banner:abcdefghijklmn:png");
    const [maxAge, staleWhileRevalidate] = (response.headers.get("Cache-Control") ?? "")
      .match(/max-age=(\d+), stale-while-revalidate=(\d+)/)
      ?.slice(1)
      .map(Number) ?? [0, 0];
    expect(response.status).toBe(200);
    expect(client.calls).toBe(0);
    expect(remainingImageTtl).toBeGreaterThan(30);
    expect(remainingImageTtl).toBeLessThanOrEqual(2_000);
    // Cache-Control is expressed in whole seconds, so allow subsecond rounding drift.
    expect((maxAge + staleWhileRevalidate) * 1000).toBeLessThanOrEqual(remainingImageTtl + 999);
  });

  it("bounds Cache-Control by the content-addressed saved-image entry TTL", async () => {
    const resourceData = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    resourceData.set("resource:spigot:12345", FIXTURE_SPIGOT_RESOURCE);
    const resourceBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const savedBannerImage = new MemoryCache({ ttlMs: 60_000, maxEntries: 100 });
    const getRemainingTtlMs = savedBannerImage.getRemainingTtlMs.bind(savedBannerImage);
    savedBannerImage.getRemainingTtlMs = (key) =>
      key.startsWith("saved-render:")
        ? Math.min(7_000, getRemainingTtlMs(key) ?? 7_000)
        : getRemainingTtlMs(key);
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const app = createApp(
      createFixtureAdapter(MC_STATUS_FIXTURES),
      { SPIGOT: new FixtureResourceClient(FIXTURE_SPIGOT_RESOURCE) },
      {
        resourceData,
        resourceBannerImage,
        savedBannerImage,
        savedBannerImageTtl: {
          server: 30_000,
          resource: 10_000,
          author: 30_000,
          member: 30_000,
          team: 30_000
        },
        bannerRenderImages: { resource: resourceBannerImage }
      },
      { savedBanners: repository }
    );

    const response = await app.request("/banner/saved/abcdefghijklmn.png");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=7, stale-while-revalidate=0"
    );
    expect(savedBannerImage.stats().sets).toBe(1);
  });

  it("recalls a Spigot resource saved banner", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 3,
        metadata: '{"resource_id":"12345"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });

  it("recalls a Modrinth resource saved banner", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 8,
        metadata: '{"resource_id":"sodium"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.jpg");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("recalls a Spigot author saved banner", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 2,
        metadata: '{"author_id":"1"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });

  it("recalls a BuiltByBit member saved banner", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 11,
        metadata: '{"member_id":"99"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });

  it("recalls a Polymart team saved banner", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 14,
        metadata: '{"team_id":"789"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.jpg");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("returns a safe 500 when member or team saved metadata is missing", async () => {
    const missingMember = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn", type: 11, metadata: "{}" })
    ]);
    const missingTeam = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmz", type: 14, metadata: "{}" })
    ]);

    expect(
      (await makeSavedApp(missingMember).request("/banner/saved/abcdefghijklmn.png")).status
    ).toBe(500);
    expect(
      (await makeSavedApp(missingTeam).request("/banner/saved/abcdefghijklmz.png")).status
    ).toBe(500);
  });

  it("returns 400 for unsupported output format", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({ mnemonic: "abcdefghijklmn" })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.webp");

    expect(res.status).toBe(400);
  });

  it("returns 501 for unsupported saved banner types", async () => {
    const repository = new InMemorySavedBannerRepository([
      savedRow({
        mnemonic: "abcdefghijklmn",
        type: 17,
        metadata: '{"user_id":"1"}'
      })
    ]);
    const res = await makeSavedApp(repository).request("/banner/saved/abcdefghijklmn.png");
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(501);
    expect(body.error).toContain("DISCORD_USER");
  });
});
