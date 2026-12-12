import { defineConfig } from "vite";

// Bundles the MCP server into one self-contained Node file: dist-mcp/shadowstack-mcp.mjs
export default defineConfig({
  publicDir: false,
  build: {
    ssr: "mcp/server.ts",
    outDir: "dist-mcp",
    target: "node20",
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: "shadowstack-mcp.mjs", banner: "#!/usr/bin/env node" } },
  },
  ssr: { noExternal: true, target: "node" },
});
