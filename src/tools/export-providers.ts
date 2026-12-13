import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { exportProviders } from "../ambetter/export.js";
import { handle } from "./result.js";

export function registerExportProviders(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "export_providers",
    {
      description:
        "Export only the records returned by a specified search (one row per practice location) to CSV or XLSX. Like search, a location is required unless nationwide_opt_in=true is set explicitly. Missing source fields are flagged in *_status/missing_fields columns rather than left indistinguishable from verified negatives. The response reports whether the exported search was complete or partial. output_path must be under the working directory, temp dir, or local cache directory.",
      inputSchema: z.object({
        format: z.enum(["csv", "xlsx"]).optional().default("csv"),
        output_path: z.string().describe("Destination file path (restricted roots; see description)."),
        kinds: z.array(z.enum(["individual", "facility"])).optional(),
        name: z.string().optional(),
        npi: z.string().optional(),
        zip_code: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        specialty: z.string().optional(),
        facility_type: z.string().optional(),
        plan_id: z.string().optional(),
        year: z.number().int().optional(),
        limit: z.number().int().min(1).max(10000).optional().describe("Default 1000."),
        max_shards_to_check: z.number().int().min(1).optional(),
        force_download: z.boolean().optional(),
        location: z
          .union([z.string(), z.object({ city: z.string().optional(), state: z.string().optional(), zip: z.string().optional() })])
          .optional()
          .describe("Geographic export via the local database (see search_providers)."),
        nationwide_opt_in: z.boolean().optional().describe("Explicit nationwide scan instead of a location export."),
      }),
    },
    async (args) =>
      handle(() =>
        exportProviders(ds, {
          location: args.location ?? null,
          nationwideOptIn: args.nationwide_opt_in ?? false,
          format: args.format ?? "csv",
          outputPath: args.output_path,
          kinds: args.kinds,
          name: args.name ?? null,
          npi: args.npi ?? null,
          zipCode: args.zip_code ?? null,
          city: args.city ?? null,
          state: args.state ?? null,
          specialty: args.specialty ?? null,
          facilityType: args.facility_type ?? null,
          planId: args.plan_id ?? null,
          year: args.year ?? null,
          limit: args.limit ?? 1000,
          maxShardsToCheck: args.max_shards_to_check ?? null,
          forceDownload: args.force_download ?? false,
        }),
      ),
  );
}
