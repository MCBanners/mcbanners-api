import {
  AUTHOR_BANNER_HEIGHT,
  AUTHOR_BANNER_WIDTH,
  buildAuthorBannerNodes,
  buildMemberBannerNodes,
  buildResourceBannerNodes,
  buildServerBannerNodes,
  buildTeamBannerNodes,
  canonicalizeBannerStyleSettings,
  createCanvasSurface,
  encodeJpg,
  encodePng,
  MEMBER_BANNER_HEIGHT,
  MEMBER_BANNER_WIDTH,
  mapStatusToServerBannerData,
  parseAuthorBannerSettings,
  parseBannerStyleSettings,
  parseMemberBannerSettings,
  parseResourceBannerSettings,
  parseServerBannerSettings,
  parseTeamBannerSettings,
  RESOURCE_BANNER_HEIGHT,
  RESOURCE_BANNER_WIDTH,
  registerRendererFonts,
  renderNode,
  SERVER_BANNER_HEIGHT,
  SERVER_BANNER_WIDTH,
  TEAM_BANNER_HEIGHT,
  TEAM_BANNER_WIDTH,
  validateBannerStyleSettings
} from "@mcbanners/banner-renderer";
import type { MemoryCache } from "@mcbanners/cache";
import {
  decodeBannerTypeOrdinal,
  parseSavedBannerMetadata,
  parseSavedBannerSettings,
  type SavedBannerJsonMap,
  type SavedBannerRepository,
  type SavedBannerRow
} from "@mcbanners/db";
import { type BannerType, bannerTypeSchema, type ServiceBackend } from "@mcbanners/domain";
import type {
  AuthorClient,
  ClientLookupResult,
  MemberClient,
  ResourceClient,
  TeamClient
} from "@mcbanners/external-clients";
import { normalizeResourceId } from "@mcbanners/external-clients";
import type { MinecraftServerStatus, MinecraftStatusAdapter } from "@mcbanners/minecraft-status";
import { type Context, Hono } from "hono";
import type { AuthorClients } from "./author-banner";
import {
  AUTHORITATIVE_SOURCE_MISSING,
  bannerModelToken,
  buildBannerRenderCacheKey,
  getOrRenderBannerImage,
  getSourceWithFreshness
} from "./banner-image-cache";
import type { MemberClients } from "./member-banner";
import type { ResourceClients } from "./resource-banner";
import type { TeamClients } from "./team-banner";

const SAVED_BANNER_FILENAME_RE = /^([A-Za-z]{14})\.(png|jpg)$/i;

let fontsRegistered = false;
const ensureFonts = (): void => {
  if (!fontsRegistered) {
    registerRendererFonts();
    fontsRegistered = true;
  }
};

const sourceFromLookup = async <T>(
  lookup: Promise<ClientLookupResult<T>>
): Promise<T | null | typeof AUTHORITATIVE_SOURCE_MISSING> => {
  const result = await lookup;
  if (result.kind === "absent") return AUTHORITATIVE_SOURCE_MISSING;
  return result.kind === "found" ? result.data : null;
};

type SavedBannerOutputType = "png" | "jpg";

interface SaveBody {
  readonly type: BannerType;
  readonly metadata: SavedBannerJsonMap;
  readonly settings: SavedBannerJsonMap;
}

export const supportedSavedBannerTypes = [
  "SPONGE_AUTHOR",
  "SPONGE_RESOURCE",
  "SPIGOT_AUTHOR",
  "SPIGOT_RESOURCE",
  "MINECRAFT_SERVER",
  "CURSEFORGE_AUTHOR",
  "CURSEFORGE_RESOURCE",
  "MODRINTH_AUTHOR",
  "MODRINTH_RESOURCE",
  "BUILTBYBIT_AUTHOR",
  "BUILTBYBIT_RESOURCE",
  "BUILTBYBIT_MEMBER",
  "POLYMART_AUTHOR",
  "POLYMART_RESOURCE",
  "POLYMART_TEAM",
  "HANGAR_AUTHOR",
  "HANGAR_RESOURCE"
] as const satisfies readonly BannerType[];

export const unsupportedSavedBannerTypes = [
  "DISCORD_USER"
] as const satisfies readonly BannerType[];

export const requiredMetadataByBannerType = {
  SPONGE_AUTHOR: ["author_id"],
  SPONGE_RESOURCE: ["resource_id"],
  SPIGOT_AUTHOR: ["author_id"],
  SPIGOT_RESOURCE: ["resource_id"],
  MINECRAFT_SERVER: ["server_host"],
  CURSEFORGE_AUTHOR: ["author_id"],
  CURSEFORGE_RESOURCE: ["resource_id"],
  MODRINTH_AUTHOR: ["author_id"],
  MODRINTH_RESOURCE: ["resource_id"],
  BUILTBYBIT_AUTHOR: ["author_id"],
  BUILTBYBIT_RESOURCE: ["resource_id"],
  BUILTBYBIT_MEMBER: ["member_id"],
  POLYMART_AUTHOR: ["author_id"],
  POLYMART_RESOURCE: ["resource_id"],
  POLYMART_TEAM: ["team_id"],
  HANGAR_AUTHOR: ["author_id"],
  HANGAR_RESOURCE: ["resource_id"],
  DISCORD_USER: ["user_id"]
} as const satisfies Record<BannerType, readonly string[]>;

const supportedSavedBannerTypeSet = new Set<BannerType>(supportedSavedBannerTypes);
const unsupportedSavedBannerTypeSet = new Set<BannerType>(unsupportedSavedBannerTypes);

export class SavedBannerDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SavedBannerDataError";
  }
}

export class UnsupportedSavedBannerTypeError extends Error {
  constructor(readonly bannerType: BannerType) {
    super(`Unsupported saved banner type: ${bannerType}`);
    this.name = "UnsupportedSavedBannerTypeError";
  }
}

interface SavedBannerCaches {
  readonly mcStatus?: MemoryCache;
  readonly savedBannerData?: MemoryCache;
  readonly savedBannerImage?: MemoryCache;
  readonly bannerRenderImage?: MemoryCache;
  readonly bannerRenderImages?: {
    readonly server?: MemoryCache;
    readonly resource?: MemoryCache;
    readonly author?: MemoryCache;
    readonly member?: MemoryCache;
    readonly team?: MemoryCache;
  };
  readonly resourceData?: MemoryCache;
  readonly authorData?: MemoryCache;
  readonly memberData?: MemoryCache;
  readonly teamData?: MemoryCache;
  readonly savedBannerImageTtl?: {
    readonly server: number;
    readonly resource: number;
    readonly author: number;
    readonly member: number;
    readonly team: number;
  };
}

const coerceLegacyStringMap = (value: unknown): SavedBannerJsonMap | null => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const entries: [string, string][] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (
      entry !== null &&
      typeof entry !== "string" &&
      typeof entry !== "number" &&
      typeof entry !== "boolean"
    ) {
      return null;
    }

    entries.push([key, String(entry)]);
  }

  return Object.freeze(Object.fromEntries(entries) as Record<string, string>);
};

const parseBannerType = (value: unknown): BannerType | null => {
  if (typeof value === "string") {
    const parsed = bannerTypeSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  }

  if (typeof value === "number" && Number.isInteger(value)) {
    try {
      return decodeBannerTypeOrdinal(value);
    } catch {
      return null;
    }
  }

  return null;
};

const parseSaveBody = (body: unknown): SaveBody | null => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }

  const raw = body as Record<string, unknown>;
  const type = parseBannerType(raw["type"]);
  if (type === null) {
    return null;
  }

  const metadata = raw["metadata"];
  const settings = raw["settings"];

  const parsedMetadata = coerceLegacyStringMap(metadata);
  if (parsedMetadata === null || Object.keys(parsedMetadata).length === 0) {
    return null;
  }

  const parsedSettings = settings === undefined ? {} : coerceLegacyStringMap(settings);
  if (parsedSettings === null) {
    return null;
  }

  return {
    type,
    metadata: parsedMetadata,
    settings: parsedSettings
  };
};

const validateSavedBannerMetadata = (
  bannerType: BannerType,
  metadata: SavedBannerJsonMap
): void => {
  for (const key of requiredMetadataByBannerType[bannerType]) {
    if (metadata[key] === undefined || metadata[key] === "") {
      throw new SavedBannerDataError(`Saved ${bannerType} banner is missing ${key}`);
    }
  }
};

const toSavedBannerResponse = (row: SavedBannerRow): Record<string, unknown> => ({
  id: row.id,
  type: row.type,
  bannerType: decodeBannerTypeOrdinal(row.type),
  owner: row.owner,
  mnemonic: row.mnemonic,
  metadata: row.metadata,
  settings: row.settings
});

const contentTypeFor = (outputType: SavedBannerOutputType): string =>
  outputType === "jpg" ? "image/jpeg" : "image/png";

const encodeSurface = (
  surface: Parameters<typeof encodePng>[0],
  outputType: SavedBannerOutputType
): Promise<Buffer> => (outputType === "jpg" ? encodeJpg(surface) : encodePng(surface));

const backendForResourceBannerType = (bannerType: BannerType): ServiceBackend | null => {
  switch (bannerType) {
    case "SPIGOT_RESOURCE":
      return "SPIGOT";
    case "MODRINTH_RESOURCE":
      return "MODRINTH";
    case "CURSEFORGE_RESOURCE":
      return "CURSEFORGE";
    case "HANGAR_RESOURCE":
      return "HANGAR";
    case "SPONGE_RESOURCE":
      return "ORE";
    case "BUILTBYBIT_RESOURCE":
      return "BUILTBYBIT";
    case "POLYMART_RESOURCE":
      return "POLYMART";
    default:
      return null;
  }
};

const backendForAuthorBannerType = (bannerType: BannerType): ServiceBackend | null => {
  switch (bannerType) {
    case "SPIGOT_AUTHOR":
      return "SPIGOT";
    case "MODRINTH_AUTHOR":
      return "MODRINTH";
    case "CURSEFORGE_AUTHOR":
      return "CURSEFORGE";
    case "HANGAR_AUTHOR":
      return "HANGAR";
    case "SPONGE_AUTHOR":
      return "ORE";
    case "BUILTBYBIT_AUTHOR":
      return "BUILTBYBIT";
    case "POLYMART_AUTHOR":
      return "POLYMART";
    default:
      return null;
  }
};

export class SavedBannerRecallService {
  private readonly sourceTokenByImage = new WeakMap<Buffer, symbol | undefined>();
  private readonly imageCacheByBuffer = new WeakMap<Buffer, { cache: MemoryCache; key: string }>();

  constructor(
    private readonly minecraftAdapter: MinecraftStatusAdapter,
    private readonly resourceClients: ResourceClients,
    private readonly authorClients: AuthorClients,
    private readonly memberClients: MemberClients,
    private readonly teamClients: TeamClients,
    private readonly caches: SavedBannerCaches = {}
  ) {}

  /** Returns how long an image can stay fresh without outliving its source data. */
  imageCacheTtlMs(row: SavedBannerRow): number | undefined {
    return this.imageCacheFreshness(row).ttlMs;
  }

  /** Returns source entry identity as well as its TTL to detect early replacement/eviction. */
  imageCacheFreshness(row: SavedBannerRow): {
    ttlMs: number | undefined;
    sourceToken: symbol | undefined;
  } {
    let bannerType: BannerType;
    let metadata: SavedBannerJsonMap;
    try {
      bannerType = decodeBannerTypeOrdinal(row.type);
      metadata = parseSavedBannerMetadata(row.metadata);
    } catch (error) {
      throw new SavedBannerDataError(String(error));
    }

    const imageTtls = this.caches.savedBannerImageTtl;
    const getTtl = (
      sourceCache: MemoryCache | undefined,
      sourceKey: string,
      renderTtl?: number
    ): { ttlMs: number | undefined; sourceToken: symbol | undefined } => {
      if (sourceCache === undefined) return { ttlMs: renderTtl, sourceToken: undefined };
      const source = sourceCache.getEntryFreshness(sourceKey);
      if (source === undefined) return { ttlMs: 0, sourceToken: undefined };
      return {
        ttlMs: Math.min(source.remainingTtlMs, renderTtl ?? Number.POSITIVE_INFINITY),
        sourceToken: source.token
      };
    };

    if (bannerType === "MINECRAFT_SERVER") {
      const host = metadata["server_host"];
      if (host === undefined) {
        throw new SavedBannerDataError("Saved Minecraft server banner is missing server_host");
      }
      const parsedPort =
        metadata["server_port"] === undefined
          ? 25565
          : Number.parseInt(metadata["server_port"], 10);
      const port = Number.isFinite(parsedPort) ? parsedPort : 25565;
      return getTtl(
        this.caches.mcStatus,
        `mc:status:${host.toLowerCase()}:${String(port)}`,
        imageTtls?.server
      );
    }

    const resourceBackend = backendForResourceBannerType(bannerType);
    if (resourceBackend !== null) {
      const resourceId = metadata["resource_id"];
      if (resourceId === undefined) {
        throw new SavedBannerDataError(`Saved ${bannerType} banner is missing resource_id`);
      }
      const normalizedId = normalizeResourceId(resourceBackend, resourceId);
      return getTtl(
        this.caches.resourceData,
        `resource:${resourceBackend.toLowerCase()}:${normalizedId}`,
        imageTtls?.resource
      );
    }

    const authorBackend = backendForAuthorBannerType(bannerType);
    if (authorBackend !== null) {
      const authorId = metadata["author_id"];
      if (authorId === undefined) {
        throw new SavedBannerDataError(`Saved ${bannerType} banner is missing author_id`);
      }
      const normalizedId = normalizeResourceId(authorBackend, authorId);
      return getTtl(
        this.caches.authorData,
        `author:${authorBackend.toLowerCase()}:${normalizedId}`,
        imageTtls?.author
      );
    }

    if (bannerType === "BUILTBYBIT_MEMBER") {
      const memberId = metadata["member_id"];
      if (memberId === undefined) {
        throw new SavedBannerDataError("Saved BUILTBYBIT_MEMBER banner is missing member_id");
      }
      const normalizedId = normalizeResourceId("BUILTBYBIT", memberId);
      return getTtl(this.caches.memberData, `member:builtbybit:${normalizedId}`, imageTtls?.member);
    }

    if (bannerType === "POLYMART_TEAM") {
      const teamId = metadata["team_id"];
      if (teamId === undefined) {
        throw new SavedBannerDataError("Saved POLYMART_TEAM banner is missing team_id");
      }
      const normalizedId = normalizeResourceId("POLYMART", teamId);
      return getTtl(this.caches.teamData, `team:polymart:${normalizedId}`, imageTtls?.team);
    }

    return { ttlMs: undefined, sourceToken: undefined };
  }

  rememberImageSource(image: Buffer, sourceToken: symbol | undefined): void {
    this.sourceTokenByImage.set(image, sourceToken);
  }

  imageMatchesCurrentSource(row: SavedBannerRow, image: Buffer): boolean {
    const current = this.imageCacheFreshness(row);
    return current.ttlMs !== 0 && this.sourceTokenByImage.get(image) === current.sourceToken;
  }

  rememberImageCache(image: Buffer, cache: MemoryCache, key: string): void {
    this.imageCacheByBuffer.set(image, { cache, key });
  }

  imageRemainingTtlMs(row: SavedBannerRow, image: Buffer): number | undefined {
    const sourceTtlMs = this.imageCacheFreshness(row).ttlMs;
    if (sourceTtlMs === 0) return 0;
    const imageCache = this.imageCacheByBuffer.get(image);
    if (imageCache === undefined) return sourceTtlMs;
    const imageTtlMs = imageCache.cache.getRemainingTtlMs(imageCache.key);
    if (imageTtlMs === undefined) return 0;
    return sourceTtlMs === undefined ? imageTtlMs : Math.min(sourceTtlMs, imageTtlMs);
  }

  private async renderContentAddressed(
    row: SavedBannerRow,
    key: string,
    sourceToken: symbol | undefined,
    render: () => Promise<Buffer>
  ): Promise<Buffer> {
    const cache = this.renderImageCacheFor(row);
    if (cache === undefined) return render();
    const imageToken = bannerModelToken(key);
    const readFreshness = () => {
      const current = this.imageCacheFreshness(row);
      if (
        current.ttlMs === 0 ||
        (sourceToken !== undefined && current.sourceToken !== sourceToken)
      ) {
        return undefined;
      }
      return {
        token: imageToken,
        remainingTtlMs: current.ttlMs ?? cache.getDefaultTtlMs()
      };
    };
    const renderFromFamilyCache = async (): Promise<Buffer> => {
      const image = await getOrRenderBannerImage(
        cache,
        key,
        render,
        imageToken,
        sourceToken === undefined ? undefined : readFreshness
      );
      this.rememberImageSource(image, sourceToken);
      return image;
    };
    const savedCache = this.caches.savedBannerImage;
    if (savedCache === undefined) {
      const image = await renderFromFamilyCache();
      this.rememberImageCache(image, cache, key);
      return image;
    }
    const savedKey = `saved-render:${key}`;
    const image = await savedCache.getOrSet(savedKey, renderFromFamilyCache, {
      isFresh: () => this.sourceMatchesToken(row, sourceToken),
      cacheResult: () => this.sourceMatchesToken(row, sourceToken),
      ttlMs: Math.min(
        savedCache.getDefaultTtlMs(),
        cache.getDefaultTtlMs(),
        this.imageCacheFreshness(row).ttlMs ?? Number.POSITIVE_INFINITY
      ),
      byteEstimate: (buffer) => buffer.length
    });
    this.rememberImageSource(image, sourceToken);
    this.rememberImageCache(image, savedCache, savedKey);
    return image;
  }

  private sourceMatchesToken(row: SavedBannerRow, sourceToken: symbol | undefined): boolean {
    const current = this.imageCacheFreshness(row);
    return current.ttlMs !== 0 && current.sourceToken === sourceToken;
  }

  private renderImageCacheFor(row: SavedBannerRow): MemoryCache | undefined {
    const familyCaches = this.caches.bannerRenderImages;
    if (familyCaches === undefined) return this.caches.bannerRenderImage;
    try {
      const type = decodeBannerTypeOrdinal(row.type);
      if (type === "MINECRAFT_SERVER") return familyCaches.server ?? this.caches.bannerRenderImage;
      if (backendForResourceBannerType(type) !== null)
        return familyCaches.resource ?? this.caches.bannerRenderImage;
      if (backendForAuthorBannerType(type) !== null)
        return familyCaches.author ?? this.caches.bannerRenderImage;
      if (type === "BUILTBYBIT_MEMBER") return familyCaches.member ?? this.caches.bannerRenderImage;
      if (type === "POLYMART_TEAM") return familyCaches.team ?? this.caches.bannerRenderImage;
    } catch {
      return this.caches.bannerRenderImage;
    }
    return this.caches.bannerRenderImage;
  }

  private async getSourceData<T>(
    cache: MemoryCache | undefined,
    key: string,
    fetch: () => Promise<T | null | typeof AUTHORITATIVE_SOURCE_MISSING>,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<T> {
    const result = await getSourceWithFreshness(cache, key, fetch);
    onSourceToken?.(result.token);
    return result.value;
  }

  async render(
    row: SavedBannerRow,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    let bannerType: BannerType;
    let metadata: SavedBannerJsonMap;
    let settings: SavedBannerJsonMap;

    try {
      bannerType = decodeBannerTypeOrdinal(row.type);
      metadata = parseSavedBannerMetadata(row.metadata);
      settings = parseSavedBannerSettings(row.settings);
    } catch (error) {
      throw new SavedBannerDataError(String(error));
    }

    if (unsupportedSavedBannerTypeSet.has(bannerType)) {
      throw new UnsupportedSavedBannerTypeError(bannerType);
    }
    if (!supportedSavedBannerTypeSet.has(bannerType)) {
      throw new UnsupportedSavedBannerTypeError(bannerType);
    }

    validateSavedBannerMetadata(bannerType, metadata);

    if (bannerType === "MINECRAFT_SERVER") {
      return await this.renderMinecraftServer(row, metadata, settings, outputType, onSourceToken);
    }

    const backend = backendForResourceBannerType(bannerType);
    if (backend !== null) {
      return await this.renderResource(row, backend, metadata, settings, outputType, onSourceToken);
    }

    const authorBackend = backendForAuthorBannerType(bannerType);
    if (authorBackend !== null) {
      return await this.renderAuthor(
        row,
        authorBackend,
        metadata,
        settings,
        outputType,
        onSourceToken
      );
    }

    if (bannerType === "BUILTBYBIT_MEMBER") {
      return await this.renderMember(row, metadata, settings, outputType, onSourceToken);
    }

    if (bannerType === "POLYMART_TEAM") {
      return await this.renderTeam(row, metadata, settings, outputType, onSourceToken);
    }

    throw new UnsupportedSavedBannerTypeError(bannerType);
  }

  private async renderMinecraftServer(
    row: SavedBannerRow,
    metadata: SavedBannerJsonMap,
    settings: SavedBannerJsonMap,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    const host = metadata["server_host"];
    if (host === undefined)
      throw new SavedBannerDataError("Saved Minecraft server banner is missing server_host");

    const parsedPort =
      metadata["server_port"] === undefined ? 25565 : Number.parseInt(metadata["server_port"], 10);
    const port = Number.isFinite(parsedPort) ? parsedPort : 25565;
    const statusResult = this.minecraftAdapter.getStatusWithFreshness;
    let status: MinecraftServerStatus | null;
    let sourceToken: symbol | undefined;
    if (statusResult === undefined) {
      status = await this.minecraftAdapter.getStatus(host.toLowerCase(), port);
      onSourceToken?.(undefined);
    } else {
      const result = await statusResult.call(this.minecraftAdapter, host.toLowerCase(), port);
      status = result.value;
      sourceToken = result.token;
      onSourceToken?.(sourceToken);
    }
    if (status === null) {
      return null;
    }

    ensureFonts();
    const style = parseBannerStyleSettings(settings) ?? undefined;
    const data = mapStatusToServerBannerData(status);
    const parsedSettings = parseServerBannerSettings(settings);
    const key = buildBannerRenderCacheKey({
      family: "server",
      entity: [host.toLowerCase(), port],
      format: outputType,
      settings: parsedSettings,
      style: canonicalizeBannerStyleSettings(settings),
      model: data,
      sourceToken
    });
    return this.renderContentAddressed(row, key, sourceToken, async () => {
      const nodes = buildServerBannerNodes(data, parsedSettings, style);
      const surface = createCanvasSurface(SERVER_BANNER_WIDTH, SERVER_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return encodeSurface(surface, outputType);
    });
  }

  private async renderResource(
    row: SavedBannerRow,
    backend: ServiceBackend,
    metadata: SavedBannerJsonMap,
    settings: SavedBannerJsonMap,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    const resourceId = metadata["resource_id"];
    if (resourceId === undefined)
      throw new SavedBannerDataError("Saved resource banner is missing resource_id");

    const client: ResourceClient | undefined = this.resourceClients[backend];
    if (client === undefined) {
      return null;
    }

    const normalizedId = normalizeResourceId(backend, resourceId);
    const key = `resource:${backend.toLowerCase()}:${normalizedId}`;
    let sourceToken: symbol | undefined;
    const data = await this.getSourceData(
      this.caches.resourceData,
      key,
      () =>
        client.lookupResourceBannerData === undefined
          ? client.getResourceBannerData(normalizedId)
          : sourceFromLookup(client.lookupResourceBannerData(normalizedId)),
      (token) => {
        sourceToken = token;
        onSourceToken?.(token);
      }
    );
    if (data === null) {
      return null;
    }

    ensureFonts();
    const style = parseBannerStyleSettings(settings) ?? undefined;
    const parsedSettings = parseResourceBannerSettings(settings);
    const renderKey = buildBannerRenderCacheKey({
      family: "resource",
      entity: [backend.toLowerCase(), normalizedId],
      format: outputType,
      settings: parsedSettings,
      style: canonicalizeBannerStyleSettings(settings),
      model: data,
      sourceToken
    });
    return this.renderContentAddressed(row, renderKey, sourceToken, async () => {
      const nodes = buildResourceBannerNodes(data, parsedSettings, style);
      const surface = createCanvasSurface(RESOURCE_BANNER_WIDTH, RESOURCE_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return encodeSurface(surface, outputType);
    });
  }

  private async renderAuthor(
    row: SavedBannerRow,
    backend: ServiceBackend,
    metadata: SavedBannerJsonMap,
    settings: SavedBannerJsonMap,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    const authorId = metadata["author_id"];
    if (authorId === undefined)
      throw new SavedBannerDataError("Saved author banner is missing author_id");

    const client: AuthorClient | undefined = this.authorClients[backend];
    if (client === undefined) {
      return null;
    }

    const normalizedId = normalizeResourceId(backend, authorId);
    const key = `author:${backend.toLowerCase()}:${normalizedId}`;
    let sourceToken: symbol | undefined;
    const data = await this.getSourceData(
      this.caches.authorData,
      key,
      () =>
        client.lookupAuthorBannerData === undefined
          ? client.getAuthorBannerData(normalizedId)
          : sourceFromLookup(client.lookupAuthorBannerData(normalizedId)),
      (token) => {
        sourceToken = token;
        onSourceToken?.(token);
      }
    );
    if (data === null) {
      return null;
    }

    ensureFonts();
    const style = parseBannerStyleSettings(settings) ?? undefined;
    const parsedSettings = parseAuthorBannerSettings(settings);
    const renderKey = buildBannerRenderCacheKey({
      family: "author",
      entity: [backend.toLowerCase(), normalizedId],
      format: outputType,
      settings: parsedSettings,
      style: canonicalizeBannerStyleSettings(settings),
      model: data,
      sourceToken
    });
    return this.renderContentAddressed(row, renderKey, sourceToken, async () => {
      const nodes = buildAuthorBannerNodes(data, parsedSettings, style);
      const surface = createCanvasSurface(AUTHOR_BANNER_WIDTH, AUTHOR_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return encodeSurface(surface, outputType);
    });
  }

  private async renderMember(
    row: SavedBannerRow,
    metadata: SavedBannerJsonMap,
    settings: SavedBannerJsonMap,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    const memberId = metadata["member_id"];
    if (memberId === undefined)
      throw new SavedBannerDataError("Saved member banner is missing member_id");

    const client: MemberClient | undefined = this.memberClients["BUILTBYBIT"];
    if (client === undefined) {
      return null;
    }

    const normalizedId = normalizeResourceId("BUILTBYBIT", memberId);
    let sourceToken: symbol | undefined;
    const data = await this.getSourceData(
      this.caches.memberData,
      `member:builtbybit:${normalizedId}`,
      () =>
        client.lookupMemberBannerData === undefined
          ? client.getMemberBannerData(normalizedId)
          : sourceFromLookup(client.lookupMemberBannerData(normalizedId)),
      (token) => {
        sourceToken = token;
        onSourceToken?.(token);
      }
    );
    if (data === null) {
      return null;
    }

    ensureFonts();
    const style = parseBannerStyleSettings(settings) ?? undefined;
    const parsedSettings = parseMemberBannerSettings(settings);
    const renderKey = buildBannerRenderCacheKey({
      family: "member",
      entity: ["builtbybit", normalizedId],
      format: outputType,
      settings: parsedSettings,
      style: canonicalizeBannerStyleSettings(settings),
      model: data,
      sourceToken
    });
    return this.renderContentAddressed(row, renderKey, sourceToken, async () => {
      const nodes = buildMemberBannerNodes(data, parsedSettings, style);
      const surface = createCanvasSurface(MEMBER_BANNER_WIDTH, MEMBER_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return encodeSurface(surface, outputType);
    });
  }

  private async renderTeam(
    row: SavedBannerRow,
    metadata: SavedBannerJsonMap,
    settings: SavedBannerJsonMap,
    outputType: SavedBannerOutputType,
    onSourceToken?: (token: symbol | undefined) => void
  ): Promise<Buffer | null> {
    const teamId = metadata["team_id"];
    if (teamId === undefined)
      throw new SavedBannerDataError("Saved team banner is missing team_id");

    const client: TeamClient | undefined = this.teamClients["POLYMART"];
    if (client === undefined) {
      return null;
    }

    const normalizedId = normalizeResourceId("POLYMART", teamId);
    let sourceToken: symbol | undefined;
    const data = await this.getSourceData(
      this.caches.teamData,
      `team:polymart:${normalizedId}`,
      () =>
        client.lookupTeamBannerData === undefined
          ? client.getTeamBannerData(normalizedId)
          : sourceFromLookup(client.lookupTeamBannerData(normalizedId)),
      (token) => {
        sourceToken = token;
        onSourceToken?.(token);
      }
    );
    if (data === null) {
      return null;
    }

    ensureFonts();
    const style = parseBannerStyleSettings(settings) ?? undefined;
    const parsedSettings = parseTeamBannerSettings(settings);
    const renderKey = buildBannerRenderCacheKey({
      family: "team",
      entity: ["polymart", normalizedId],
      format: outputType,
      settings: parsedSettings,
      style: canonicalizeBannerStyleSettings(settings),
      model: data,
      sourceToken
    });
    return this.renderContentAddressed(row, renderKey, sourceToken, async () => {
      const nodes = buildTeamBannerNodes(data, parsedSettings, style);
      const surface = createCanvasSurface(TEAM_BANNER_WIDTH, TEAM_BANNER_HEIGHT);
      for (const node of nodes) await renderNode(surface, node);
      return encodeSurface(surface, outputType);
    });
  }
}

export const createSavedBannerRoute = (
  repository: SavedBannerRepository,
  minecraftAdapter: MinecraftStatusAdapter,
  resourceClients: ResourceClients,
  authorClients: AuthorClients = {},
  memberClients: MemberClients = {},
  teamClients: TeamClients = {},
  caches: SavedBannerCaches = {}
): Hono => {
  const route = new Hono();
  const recall = new SavedBannerRecallService(
    minecraftAdapter,
    resourceClients,
    authorClients,
    memberClients,
    teamClients,
    caches
  );

  route.post("/save", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = parseSaveBody(body);
    if (parsed === null) {
      return c.json({ error: "Invalid saved banner body" }, 400);
    }

    const styleErrors = validateBannerStyleSettings(parsed.settings);
    if (styleErrors.length > 0) {
      return c.json({ errors: styleErrors }, 400);
    }

    // Merge canonicalized style fields on top of the coerced settings so that
    // existing non-style settings (e.g. reviews__enable, logo_size) are preserved
    // and style fields are stored in canonical form.
    const canonicalStyleFields = canonicalizeBannerStyleSettings(parsed.settings);
    const mergedSettings = { ...parsed.settings, ...canonicalStyleFields };

    const row = await repository.insertSavedBanner({
      bannerType: parsed.type,
      metadata: parsed.metadata,
      settings: mergedSettings,
      owner: null
    });

    return c.json(toSavedBannerResponse(row));
  });

  route.get("/:savedBannerFile", async (c) => {
    const { savedBannerFile } = c.req.param();
    const match = SAVED_BANNER_FILENAME_RE.exec(savedBannerFile);
    if (!match?.[1] || !match[2]) {
      return c.json(
        {
          error: `Unsupported filename: ${savedBannerFile}. Expected {mnemonic}.png or {mnemonic}.jpg.`
        },
        400
      );
    }

    const mnemonic = match[1];
    const outputType = match[2].toLowerCase() as SavedBannerOutputType;
    const imageCacheKey = `saved-banner:${mnemonic}:${outputType}`;
    try {
      const row =
        caches.savedBannerData === undefined
          ? await repository.findByMnemonic(mnemonic)
          : await caches.savedBannerData.getOrSet(
              `saved-banner:${mnemonic}`,
              () => repository.findByMnemonic(mnemonic),
              {
                byteEstimate: (savedRow) =>
                  savedRow === null
                    ? 0
                    : Buffer.byteLength(savedRow.mnemonic) +
                      Buffer.byteLength(savedRow.metadata) +
                      Buffer.byteLength(savedRow.settings) +
                      Buffer.byteLength(savedRow.owner ?? "") +
                      128
              }
            );
      if (row === null) return c.body(null, 404);

      const imageFreshness = recall.imageCacheFreshness(row);
      if (imageFreshness.ttlMs === 0) caches.savedBannerImage?.delete(imageCacheKey);
      const hasSharedRenderCache =
        caches.bannerRenderImage !== undefined || caches.bannerRenderImages !== undefined;
      const renderSavedBanner = async (): Promise<Buffer | null> => {
        let sourceToken: symbol | undefined;
        const image = await recall.render(row, outputType, (token) => {
          sourceToken = token;
        });
        if (image !== null) recall.rememberImageSource(image, sourceToken);
        return image;
      };
      const buf =
        hasSharedRenderCache || caches.savedBannerImage === undefined
          ? await renderSavedBanner()
          : await caches.savedBannerImage.getOrSet(imageCacheKey, renderSavedBanner, {
              isFresh: (image) => image !== null && recall.imageMatchesCurrentSource(row, image),
              cacheResult: (image) =>
                image !== null && recall.imageMatchesCurrentSource(row, image),
              ...(imageFreshness.ttlMs === undefined
                ? {}
                : {
                    ttlMs: () => recall.imageCacheTtlMs(row) ?? imageFreshness.ttlMs ?? 0
                  }),
              byteEstimate: (image) => image?.length ?? 0
            });
      if (buf === null) {
        return c.body(null, 404);
      }
      if (!hasSharedRenderCache && caches.savedBannerImage !== undefined) {
        recall.rememberImageCache(buf, caches.savedBannerImage, imageCacheKey);
      }

      const sourceStillCurrent = recall.imageMatchesCurrentSource(row, buf);
      if (!sourceStillCurrent) caches.savedBannerImage?.delete(imageCacheKey);
      const remainingImageTtlMs = recall.imageRemainingTtlMs(row, buf);
      const maxAgeSeconds = Math.floor(Math.min(60_000, remainingImageTtlMs ?? 60_000) / 1000);
      const staleWhileRevalidateSeconds =
        remainingImageTtlMs === undefined
          ? 300
          : Math.floor(
              Math.min(300_000, Math.max(0, remainingImageTtlMs - maxAgeSeconds * 1000)) / 1000
            );
      return new Response(buf, {
        headers: {
          "Content-Type": contentTypeFor(outputType),
          "Content-Length": String(buf.length),
          "Cache-Control": sourceStillCurrent
            ? `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`
            : "no-store"
        }
      });
    } catch (error) {
      if (error instanceof UnsupportedSavedBannerTypeError) {
        return c.json({ error: error.message }, 501);
      }
      if (error instanceof SavedBannerDataError || error instanceof RangeError) {
        return c.json({ error: "Stored saved banner data is invalid" }, 500);
      }
      throw error;
    }
  });

  return route;
};

export const createUnavailableSavedBannerRoute = (): Hono => {
  const route = new Hono();
  const unavailable = (c: Context) =>
    c.json({ error: "Saved banner database is not configured" }, 503);

  route.post("/save", unavailable);
  route.get("/:savedBannerFile", unavailable);

  return route;
};
