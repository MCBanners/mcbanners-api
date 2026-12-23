import type { AuthorBannerData, ResourceBannerData } from "@mcbanners/banner-renderer";
import { z } from "zod";
import {
  type FetchFn,
  fetchImageBase64,
  fetchJson,
  fetchJsonLookup,
  type HttpClientOptions
} from "./http-client";
import {
  type AuthorClient,
  absent,
  type ClientLookupResult,
  found,
  legacyValue,
  type ResourceClient,
  unavailable
} from "./resource-client";
import { normalizeResourceId } from "./resource-id";

const CFWIDGET_BASE_URL = "https://api.cfwidget.com/";
const AUTHOR_PROJECT_FETCH_CONCURRENCY = 4;

const CfWidgetMemberSchema = z.object({
  id: z.number(),
  title: z.string(),
  username: z.string()
});

/**
 * cfwidget.com proxy response for a CurseForge project.
 *
 * Note: cfwidget returns HTTP 202 while indexing a new project.
 * That response body will not match this schema, so fetchJson returns null — no
 * special 202 handling is required.
 */
const CfWidgetResourceSchema = z.object({
  id: z.number(),
  title: z.string(),
  thumbnail: z.string().default(""),
  downloads: z.object({
    monthly: z.number().default(0),
    total: z.number().default(0)
  }),
  download: z
    .object({
      uploaded_at: z.string().default("")
    })
    .default({ uploaded_at: "" }),
  members: z.array(CfWidgetMemberSchema).default([])
});

const CfWidgetAuthorSchema = z.object({
  id: z.number(),
  username: z.string(),
  projects: z.array(z.object({ id: z.number(), name: z.string().optional() })).default([])
});

export class CurseForgeResourceClient implements ResourceClient, AuthorClient {
  constructor(
    private readonly options: HttpClientOptions = {},
    private readonly fetchFn: FetchFn = fetch
  ) {}

  async getResourceBannerData(id: string): Promise<ResourceBannerData | null> {
    return legacyValue(await this.lookupResourceBannerData(id));
  }

  async lookupResourceBannerData(id: string): Promise<ClientLookupResult<ResourceBannerData>> {
    const resourceId = normalizeResourceId("CURSEFORGE", id);
    const lookup = await fetchJsonLookup(
      `${CFWIDGET_BASE_URL}${encodeURIComponent(resourceId)}`,
      CfWidgetResourceSchema,
      this.options,
      this.fetchFn
    );
    if (lookup.kind === "absent") return absent;
    if (lookup.kind !== "found") return unavailable;
    const resource = lookup.data;

    // Java: members.stream().filter(m -> m.title().equalsIgnoreCase("Owner")).findFirst().orElse(null)
    const ownerMember = resource.members.find((m) => m.title.toLowerCase() === "owner");
    if (ownerMember === undefined) return unavailable;

    const logoBase64 = resource.thumbnail
      ? await fetchImageBase64(resource.thumbnail, this.options, this.fetchFn)
      : null;

    // Java: new RatingInformation(0, 0.0) — CurseForge has no rating system.
    // Java: uploadedAt from download.uploaded_at
    const uploadedAt = resource.download.uploaded_at || null;

    return found({
      resource: {
        name: resource.title,
        logoBase64: logoBase64 ?? null,
        downloadCount: resource.downloads.total,
        lastUpdated: uploadedAt,
        rating: { count: 0, average: 0 },
        price: null
      },
      author: { name: ownerMember.username },
      backend: "CURSEFORGE"
    });
  }

  async getAuthorBannerData(id: string): Promise<AuthorBannerData | null> {
    return legacyValue(await this.lookupAuthorBannerData(id));
  }

  async lookupAuthorBannerData(id: string): Promise<ClientLookupResult<AuthorBannerData>> {
    const normalizedId = normalizeResourceId("CURSEFORGE", id);
    const numericId = Number.parseInt(normalizedId, 10);
    const authorPath = Number.isInteger(numericId)
      ? `author/${encodeURIComponent(normalizedId)}`
      : `author/search/${encodeURIComponent(normalizedId)}`;
    const lookup = await fetchJsonLookup(
      `${CFWIDGET_BASE_URL}${authorPath}`,
      CfWidgetAuthorSchema,
      this.options,
      this.fetchFn
    );
    if (lookup.kind === "absent") return absent;
    if (lookup.kind !== "found") return unavailable;
    const author = lookup.data;

    let totalDownloads = 0;
    for (
      let offset = 0;
      offset < author.projects.length;
      offset += AUTHOR_PROJECT_FETCH_CONCURRENCY
    ) {
      const projects = author.projects.slice(offset, offset + AUTHOR_PROJECT_FETCH_CONCURRENCY);
      const resources = await Promise.all(
        projects.map((project) =>
          fetchJson(
            `${CFWIDGET_BASE_URL}${String(project.id)}`,
            CfWidgetResourceSchema,
            this.options,
            this.fetchFn
          )
        )
      );
      for (const resource of resources) {
        if (resource !== null) {
          totalDownloads += resource.downloads.total;
        }
      }
    }

    return found({
      author: {
        name: author.username,
        resourceCount: author.projects.length,
        logoBase64: null,
        downloadCount: totalDownloads,
        likes: null,
        reviews: null
      },
      backend: "CURSEFORGE"
    });
  }
}
