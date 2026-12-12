import { defineConfig } from "vite";

// Bundles the MCP server into one self-contained Node file: dist-mcp/dryrun-mcp.mjs
export default defineConfig({
  build: {
    ssr: "mcp/server.ts",
    outDir: "dist-mcp",
    target: "node20",
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: "dryrun-mcp.mjs", banner: "#!/usr/bin/env node" } },
  },
  ssr: { noExternal: true, target: "node" },
});
