/**
 * Individual-provider search and NPI lookup over the hybrid pipeline.
 * Selection scans every individual shard in the official index unless the
 * caller explicitly caps the scan (max_shards_to_check), which is then
 * reported as a partial search -- never silently exhaustive.
 */
import type { AmbetterDataSource } from "./data-source.js";
import {
  executeSearch,
  getProvider as getProviderCore,
  type GetProviderParams,
  type SearchParams,
  type SearchResponse,
} from "./search-core.js";

export type { GetProviderParams, SearchParams, SearchResponse };

export async function searchProviders(
  ds: AmbetterDataSource,
  params: SearchParams = {},
): Promise<SearchResponse> {
  return executeSearch(ds, "individual", params);
}

export async function getProvider(
  ds: AmbetterDataSource,
  params: GetProviderParams,
): Promise<Record<string, unknown>> {
  return getProviderCore(ds, params);
}
