import type {
  AuthorBannerData,
  MemberBannerData,
  ResourceBannerData,
  TeamBannerData
} from "@mcbanners/banner-renderer";

export interface ResourceClient {
  getResourceBannerData(id: string): Promise<ResourceBannerData | null>;
  lookupResourceBannerData?(id: string): Promise<ClientLookupResult<ResourceBannerData>>;
}

export interface AuthorClient {
  getAuthorBannerData(id: string): Promise<AuthorBannerData | null>;
  lookupAuthorBannerData?(id: string): Promise<ClientLookupResult<AuthorBannerData>>;
}

export interface MemberClient {
  getMemberBannerData(id: string): Promise<MemberBannerData | null>;
  lookupMemberBannerData?(id: string): Promise<ClientLookupResult<MemberBannerData>>;
}

export interface TeamClient {
  getTeamBannerData(id: string): Promise<TeamBannerData | null>;
  lookupTeamBannerData?(id: string): Promise<ClientLookupResult<TeamBannerData>>;
}

/** Typed outcome for cache consumers; legacy methods continue to return data or null. */
export type ClientLookupResult<T> =
  | { readonly kind: "found"; readonly data: T }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" };

export const found = <T>(data: T): ClientLookupResult<T> => ({ kind: "found", data });
export const absent: ClientLookupResult<never> = { kind: "absent" };
export const unavailable: ClientLookupResult<never> = { kind: "unavailable" };
export const legacyValue = <T>(result: ClientLookupResult<T>): T | null =>
  result.kind === "found" ? result.data : null;
