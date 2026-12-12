import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Production CSP (as a <meta> tag, so it works on static hosts like GitHub Pages).
 * Lambda handlers are user code that may arrive via a shared link, so they run in
 * blob: module workers that inherit this policy: no network (connect-src 'none'),
 * no eval, and no loading of other scripts.
 */
const CSP =
  "default-src 'self'; script-src 'self' blob:; worker-src blob:; connect-src 'none'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'";

const cspMeta = (): Plugin => ({
  name: "shadowstack-csp",
  apply: "build",
  transformIndexHtml: (html) => html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
});

export default defineConfig({
  base: "./",
  plugins: [react(), cspMeta()],
  server: { host: "127.0.0.1", port: 5174 },
  preview: { host: "127.0.0.1", port: 4174 },
});
