import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AmbetterDataSource } from "../ambetter/data-source.js";
import { getPlanInfo } from "../ambetter/plan-lookup.js";
import { handle } from "./result.js";
import { TARGET_HIOS_PLAN_ID } from "../config.js";

export function registerGetPlanInfo(server: McpServer, ds: AmbetterDataSource): void {
  server.registerTool(
    "get_plan_info",
    {
      description:
        "Look up a plan in the cached plan catalog (plans.json from the official index) by HIOS ID or member-facing code. Default: Streamlined VALUE Silver 87226TX0060015 (2027). Plans carry only network_tier -- there is no network id to join; provider linkage is via plans[] in provider records.",
      inputSchema: z.object({
        plan_id: z.string().optional().default(TARGET_HIOS_PLAN_ID),
        year: z.number().int().optional(),
        force_download: z.boolean().optional(),
      }),
    },
    async (args) =>
      handle(() =>
        getPlanInfo(ds, {
          planId: args.plan_id ?? TARGET_HIOS_PLAN_ID,
          year: args.year ?? null,
          forceDownload: args.force_download ?? false,
        }),
      ),
  );
}
