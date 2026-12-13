import { describe, expect, it } from "vitest";

import { createAmbetterServer } from "../src/server.js";
import { makeDataSource, makeMockFetch } from "./fixtures.js";

describe("MCP server registration", () => {
  it("registers exactly the six tools", async () => {
    const mock = makeMockFetch();
    const ds = await makeDataSource(mock.fetchFn);
    const server = createAmbetterServer(ds);
    const registered = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
    expect(Object.keys(registered).sort()).toEqual([
      "ensure_geographic_coverage",
      "export_providers",
      "get_plan_info",
      "get_provider",
      "refresh_data",
      "search_facilities",
      "search_providers",
    ]);
    // Creating the server must not download anything (lazy index fetch).
    expect(mock.calls).toHaveLength(0);
  });
});
