import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { searchFacilities } from "../ambetter/facility-search.js";
import { handle } from "./result.js";
import { locationSchema } from "./location-schema.js";

export function registerSearchFacilities(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "search_facilities",
    {
      description:
        "Search facilities/groups (FACILITY and GROUP records) by name, facility_type (HOSPITAL, CLINIC, DENTAL, PHARMACY, FQHC, ...), NPI, location, or plan. A location is required by default (local geographic database; ZIP-centroid distances are approximate, not street-address or driving distance); set nationwide_opt_in=true only for an explicit nationwide scan. Completeness and cache hit/miss are always reported.",
      inputSchema: z.object({
        location: locationSchema.optional().describe("Geographic search via the local database (see search_providers)."),
        radius_miles: z.number().min(0.1).max(500).optional().describe("Coverage radius; default 30."),
        name: z.string().optional(),
        npi: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        zip_code: z.string().optional(),
        facility_type: z.string().optional(),
        specialty: z.string().optional().describe("Facilities carry no specialty text in the source; a specialty filter honestly matches nothing."),
        plan_id: z.string().optional(),
        year: z.number().int().optional(),
        limit: z.number().int().min(1).max(10000).optional(),
        offset: z.number().int().min(0).max(1000000).optional(),
        max_shards_to_check: z.number().int().min(1).optional(),
        force_download: z.boolean().optional(),
        nationwide_opt_in: z.boolean().optional().describe("Explicit nationwide shard scan instead of a location search. Without location or this flag the search returns missing_location."),
      }),
    },
    async (args) =>
      handle(() =>
        searchFacilities(ds, {
          location: args.location ?? null,
          radiusMiles: args.radius_miles ?? null,
          name: args.name ?? null,
          npi: args.npi ?? null,
          city: args.city ?? null,
          state: args.state ?? null,
          zipCode: args.zip_code ?? null,
          facilityType: args.facility_type ?? null,
          specialty: args.specialty ?? null,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
          limit: args.limit,
          offset: args.offset,
          maxShardsToCheck: args.max_shards_to_check ?? null,
          forceDownload: args.force_download ?? false,
          nationwideOptIn: args.nationwide_opt_in ?? false,
        }),
      ),
  );
}
