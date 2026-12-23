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

const MODRINTH_BASE_URL = "https://api.modrinth.com/v2";

const ModrinthProjectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  team: z.string(),
  title: z.string(),
  updated: z.string(),
  downloads: z.number(),
  followers: z.number().optional().default(0),
  icon_url: z.string().nullable().optional()
});

const ModrinthMemberSchema = z.object({
  role: z.string().optional(),
  user: z.object({
    id: z.string(),
    username: z.string(),
    name: z.string().nullable().optional(),
    avatar_url: z.string().nullable().optional()
  })
});

const ModrinthMembersSchema = z.array(ModrinthMemberSchema);

const ModrinthProjectsSchema = z.array(ModrinthProjectSchema);

export class ModrinthResourceClient implements ResourceClient, AuthorClient {
  constructor(
    private readonly options: HttpClientOptions = {},
    private readonly fetchFn: FetchFn = fetch
  ) {}

  async getResourceBannerData(id: string): Promise<ResourceBannerData | null> {
    return legacyValue(await this.lookupResourceBannerData(id));
  }

  async lookupResourceBannerData(id: string): Promise<ClientLookupResult<ResourceBannerData>> {
    const resourceId = normalizeResourceId("MODRINTH", id);
    const lookup = await fetchJsonLookup(
      `${MODRINTH_BASE_URL}/project/${encodeURIComponent(resourceId)}`,
      ModrinthProjectSchema,
      this.options,
      this.fetchFn
    );
    if (lookup.kind === "absent") return absent;
    if (lookup.kind !== "found") return unavailable;
    const project = lookup.data;

    const members = await fetchJson(
      `${MODRINTH_BASE_URL}/project/${encodeURIComponent(resourceId)}/members`,
      ModrinthMembersSchema,
      this.options,
      this.fetchFn
    );
    if (members === null || members.length === 0) return unavailable;

    const firstMember = members[0];
    if (firstMember === undefined) return unavailable;
    const authorName = firstMember.user.username;

    const iconUrl = project.icon_url ?? null;
    const logoBase64 = iconUrl ? await fetchImageBase64(iconUrl, this.options, this.fetchFn) : null;

    return found({
      resource: {
        name: project.title,
        logoBase64: logoBase64 ?? null,
        downloadCount: project.downloads,
        lastUpdated: project.updated,
        rating: { count: 0, average: null },
        price: null
      },
      author: { name: authorName },
      backend: "MODRINTH"
    });
  }

  async getAuthorBannerData(id: string): Promise<AuthorBannerData | null> {
    return legacyValue(await this.lookupAuthorBannerData(id));
  }

  async lookupAuthorBannerData(id: string): Promise<ClientLookupResult<AuthorBannerData>> {
    const username = normalizeResourceId("MODRINTH", id);
    const lookup = await fetchJsonLookup(
      `${MODRINTH_BASE_URL}/user/${encodeURIComponent(username)}`,
      ModrinthMemberSchema.shape.user,
      this.options,
      this.fetchFn
    );
    if (lookup.kind === "absent") return absent;
    if (lookup.kind !== "found") return unavailable;
    const user = lookup.data;

    const projects = await fetchJson(
      `${MODRINTH_BASE_URL}/user/${encodeURIComponent(username)}/projects`,
      ModrinthProjectsSchema,
      this.options,
      this.fetchFn
    );
    if (projects === null) return unavailable;

    const logoBase64 = user.avatar_url
      ? await fetchImageBase64(user.avatar_url, this.options, this.fetchFn)
      : null;
    const totals = projects.reduce(
      (acc, project) => ({
        downloads: acc.downloads + project.downloads,
        followers: acc.followers + project.followers
      }),
      { downloads: 0, followers: 0 }
    );

    return found({
      author: {
        name: user.username,
        resourceCount: projects.length,
        logoBase64,
        downloadCount: totals.downloads,
        likes: totals.followers,
        reviews: null
      },
      backend: "MODRINTH"
    });
  }
}
