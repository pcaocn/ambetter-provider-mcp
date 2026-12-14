import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { searchProviders } from "../ambetter/provider-search.js";
import { handle } from "./result.js";
import { locationSchema } from "./location-schema.js";

export const searchProvidersSchema = z.object({
  location: locationSchema.optional().describe("Geographic search: ensure local DB coverage for this location (default radius 20mi via radius_miles) and answer from SQLite. Omit for the nationwide shard scan."),
  name: z.string().optional(),
  npi: z.string().optional(),
  zip_code: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  specialty: z.string().optional(),
  taxonomy: z
    .string()
    .optional()
    .describe("Specialty text only. NUCC codes are not in the source and return unsupported_taxonomy_code."),
  plan_id: z
    .string()
    .optional()
    .describe("Bare HIOS ID or member-facing code (variant suffix stripped), e.g. 87226TX0060015-06."),
  year: z.number().int().optional(),
  near_zip: z.string().optional(),
  near_lat: z.number().optional(),
  near_lon: z.number().optional(),
  radius_miles: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe("Source has no coordinates: ZIP-proximity fallback unless provider coords exist and near_lat/near_lon are given."),
  limit: z.number().int().min(1).max(10000).optional().describe("Default 25."),
  offset: z.number().int().min(0).max(1000000).optional().describe("Default 0."),
  max_shards_to_check: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Cap candidate shards scanned. Omit for an exhaustive search; setting it makes the result explicitly partial."),
  force_download: z.boolean().optional().describe("Bypass data-file TTL for selected shards."),
  nationwide_opt_in: z
    .boolean()
    .optional()
    .describe("Explicitly opt into a nationwide source-shard scan instead of a location search. Without location or this flag the search returns missing_location and scans nothing."),
});

export function registerSearchProviders(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "search_providers",
    {
      description:
        "Search individual providers. A location is required by default: the local geographic database is ensured (built/expanded/refreshed as needed) and queried, with ZIP-centroid distances (approximate -- not street-address or driving distance; exact only when the record carries coordinates). Without a location the search returns missing_location unless nationwide_opt_in=true is set explicitly for a nationwide shard scan. Results include only the matched plan entry -- use get_provider for a record's full plans[]. Completeness (complete/partial/unavailable), files_checked, and cache hit/miss are always reported.",
      inputSchema: searchProvidersSchema,
    },
    async (args) =>
      handle(() =>
        searchProviders(ds, {
          location: args.location ?? null,
          name: args.name ?? null,
          npi: args.npi ?? null,
          zipCode: args.zip_code ?? null,
          city: args.city ?? null,
          state: args.state ?? null,
          specialty: args.specialty ?? null,
          taxonomy: args.taxonomy ?? null,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
          nearZip: args.near_zip ?? null,
          nearLat: args.near_lat ?? null,
          nearLon: args.near_lon ?? null,
          radiusMiles: args.radius_miles ?? null,
          limit: args.limit,
          offset: args.offset,
          maxShardsToCheck: args.max_shards_to_check ?? null,
          forceDownload: args.force_download ?? false,
          nationwideOptIn: args.nationwide_opt_in ?? false,
        }),
      ),
  );
}
