import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "a2fada202ad351a6c55dc6ac3031b4b5",
  worker: {
    name: "documentary-mcp",
    entrypoint,
    compatibilityDate: "2026-12-24",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.01 }
    },
    env: {
      DB: bindings.d1({
        id: "fa0545d7-a4f5-47cf-8c64-cec8fe44348b",
        name: "documentary-mcp-db"
      }),
      ASSETS: bindings.r2({
        name: "documentary-mcp-assets"
      }),
      MCP_API_KEY: bindings.secret(),
      MCP_BASE_URL: bindings.text("https://documentary-mcp.152mkjishh.workers.dev")
    }
  }
});
