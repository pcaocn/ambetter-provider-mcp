/**
 * MCP server wiring (STDIO transport). Stdout is reserved for the MCP
 * protocol; all diagnostics go to stderr via the data-source logger.
 * Startup performs NO network downloads: the official index is fetched
 * lazily on first tool use and cached briefly; shards download on demand.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { PACKAGE_VERSION, TARGET_HIOS_PLAN_ID, TARGET_YEAR, loadConfig } from "./config.js";
import { AmbetterDataSource } from "./ambetter/data-source.js";
import { registerRefreshData } from "./tools/refresh-data.js";
import { registerSearchProviders } from "./tools/search-providers.js";
import { registerGetProvider } from "./tools/get-provider.js";
import { registerSearchFacilities } from "./tools/search-facilities.js";
import { registerGetPlanInfo } from "./tools/get-plan-info.js";
import { registerExportProviders } from "./tools/export-providers.js";
import { registerEnsureGeographicCoverage } from "./tools/ensure-geographic-coverage.js";

export function createAmbetterServer(ds: AmbetterDataSource): McpServer {
  const server = new McpServer(
    { name: "ambetter-provider-mcp", version: PACKAGE_VERSION },
    {
      instructions:
        "Hybrid on-demand access to Ambetter's official Centene machine-readable provider directory: " +
        "the official index is fetched and briefly cached, then searches download only the selected " +
        "shards into a temporary TTL cache. No bulk mirror is kept or refreshed. Every search reports " +
        "completeness (complete/partial/unavailable) and files checked. Plan participation comes from " +
        `each record's plans[] (bare HIOS IDs; target plan ${TARGET_HIOS_PLAN_ID}, year ${TARGET_YEAR}) ` +
        "and must be confirmed with the plan. The source contains no taxonomy codes, credentials, or " +
        "coordinates -- missing values are labeled as such.",
    },
  );
  registerEnsureGeographicCoverage(server, ds);
  registerRefreshData(server, ds);
  registerSearchProviders(server, ds);
  registerGetProvider(server, ds);
  registerSearchFacilities(server, ds);
  registerGetPlanInfo(server, ds);
  registerExportProviders(server, ds);
  return server;
}

export async function startServer(): Promise<void> {
  const config = loadConfig();
  const ds = new AmbetterDataSource(config);
  await ds.init();
  const server = createAmbetterServer(ds);
  await server.connect(new StdioServerTransport());
  console.error(
    `[ambetter-mcp] listening on stdio; node=${process.version} sqlite=${process.versions.sqlite ?? "n/a"}; ` +
      `data=${config.dataDir}; cache=${config.cacheDir}; index=${config.indexUrl} (fetched lazily on first use)`,
  );
}
