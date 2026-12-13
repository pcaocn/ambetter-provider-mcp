/**
 * Facility/group search over the hybrid pipeline (facility shards only).
 * Same completeness honesty as provider search: exhaustive by default,
 * explicitly partial only when capped or when shards fail.
 */
import type { AmbetterDataSource } from "./data-source.js";
import { executeSearch, type SearchParams, type SearchResponse } from "./search-core.js";

export async function searchFacilities(
  ds: AmbetterDataSource,
  params: SearchParams = {},
): Promise<SearchResponse> {
  const res = await executeSearch(ds, "facility", params);
  return {
    ...res,
    // Echoed in the response for callers that filter on it.
    ...(params.facilityType ? { facility_type_filter: params.facilityType } : {}),
  } as SearchResponse & { facility_type_filter?: string };
}
