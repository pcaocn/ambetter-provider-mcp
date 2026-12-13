import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { refreshData } from "../ambetter/refresh.js";
import { handle } from "./result.js";
import { locationSchema } from "./location-schema.js";

export function registerRefreshData(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "refresh_data",
    {
      description:
        "Refresh the official Ambetter/Centene index (small, short-TTL cached) and optionally selected small metadata files (plan catalog). By default downloads NO provider/facility shards (the index has no state/plan partition metadata to justify a narrow bulk selection); pass max_shards_per_kind to explicitly download that many shards per category for subsequent searches. Searches otherwise download selected shards on demand into a temporary TTL cache.",
      inputSchema: z.object({
        category: z
          .enum(["providers", "facilities", "plans", "formulary", "all"])
          .optional()
          .describe("providers | facilities | plans | formulary | all (default all). 'all' never means download every shard."),
        state: z.string().optional().describe("Accepted for targeting; cannot narrow shard selection (index has no geography metadata) -- noted in the report."),
        force: z.boolean().optional().describe("Bypass TTL for the index and any selected files."),
        max_shards_per_kind: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Explicitly download at most this many provider/facility shards per category. Omit/0 downloads none."),
        location: locationSchema.optional().describe("Refresh geographic coverage for this location in the local database (batched ingestion, raw shards deleted after processing)."),
        radius_miles: z.number().min(0.1).max(500).optional(),
        plan_id: z.string().optional(),
        year: z.number().int().optional(),
      }),
    },
    async (args) =>
      handle(() =>
        refreshData(ds, {
          category: args.category,
          state: args.state ?? null,
          force: args.force ?? false,
          maxShardsPerKind: args.max_shards_per_kind ?? null,
          location: args.location ?? null,
          radiusMiles: args.radius_miles ?? null,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
        }),
      ),
  );
}
