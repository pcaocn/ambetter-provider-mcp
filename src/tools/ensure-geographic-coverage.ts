import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { handle } from "./result.js";
import { locationSchema } from "./location-schema.js";

export function registerEnsureGeographicCoverage(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "ensure_geographic_coverage",
    {
      description:
        "Ensure the persistent local geographic SQLite database covers a location (default radius 20 miles). Resolves the location to coordinates via ZIP-centroid data (approximate geography: ZIP areas are not Census ZCTAs and centroid distance is not street-address or driving distance), reuses fresh (7-day) complete coverage when available, otherwise builds/expands by downloading Ambetter shards in parallel jobs of 5, retaining only records whose ZIP falls in the candidate geographic set, then deleting each raw shard. Returns progress, retained counts, freshness, and completeness (complete/partial/unavailable). Searches with a location call this automatically.",
      inputSchema: z.object({
        location: locationSchema.describe('Examples: "Allen, TX", "75013", or {city:"Allen",state:"TX"}.'),
        radius_miles: z.number().min(0.1).max(500).optional().describe("Default 30."),
        plan_id: z.string().optional().describe("Recorded on the coverage area; plan filtering itself happens at search time."),
        year: z.number().int().optional(),
        force: z.boolean().optional().describe("Force refresh/reprocessing even when coverage is fresh."),
      }),
    },
    async (args) =>
      handle(() =>
        ds.geo.ensure({
          location: args.location,
          radiusMiles: args.radius_miles ?? null,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
          force: args.force ?? false,
        }),
      ),
  );
}
