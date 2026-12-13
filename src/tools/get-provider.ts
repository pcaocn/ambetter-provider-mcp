import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { getProvider } from "../ambetter/provider-search.js";
import { handle } from "./result.js";
import { locationSchema } from "./location-schema.js";

export function registerGetProvider(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "get_provider",
    {
      description:
        "Retrieve all records for one NPI, including practice addresses, phones, specialties, organizations, and full plans[]. Scope is explicit in the response (search_scope): with a location it answers from the local geographic database (record shown is the normalized local copy); without one it checks the local DB first, then falls back to a nationwide shard scan for this direct NPI lookup. Absence is reported as not_found with completeness: only an exhaustive (complete) scan supports absence from the checked files, and even then it does not prove exact-plan participation status.",
      inputSchema: z.object({
        npi: z.string().describe("10-digit National Provider Identifier."),
        plan_id: z.string().optional().describe("Bare HIOS ID or member-facing code; used for the participation assessment."),
        year: z.number().int().optional(),
        max_shards_to_check: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Cap shards scanned per category. Omit for an exhaustive search."),
        force_download: z.boolean().optional(),
        location: locationSchema.optional().describe("Ensure geographic coverage for this location, then look up the NPI in the local DB."),
        radius_miles: z.number().min(0.1).max(500).optional(),
      }),
    },
    async (args) =>
      handle(() =>
        getProvider(ds, {
          location: args.location ?? null,
          radiusMiles: args.radius_miles ?? null,
          npi: args.npi,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
          maxShardsToCheck: args.max_shards_to_check ?? null,
          forceDownload: args.force_download ?? false,
        }),
      ),
  );
}
