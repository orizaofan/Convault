import { defineConfig } from "vite";
import { cpSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";

// Dev server proxies API calls to the backend (default http://127.0.0.1:8000).
const backend = process.env.CONVAULT_BACKEND ?? "http://127.0.0.1:8000";

export default defineConfig({
  // "/" in production; "/design-preview/" for the temporary preview copy served behind it.
  base: process.env.CONVAULT_BASE ?? "/",
  plugins: [react(), {
    // Excalidraw dynamically selects font subsets. Serve those on our own origin.
    name: "board-fonts",
    enforce: "pre",
    transform(code, id) {
      // 0.18.1 adds a public CDN even when EXCALIDRAW_ASSET_PATH is set.
      // Exclude that fallback from FontFace sources for offline deployments.
      if (!id.includes("/@excalidraw/excalidraw/") || !code.includes(".ASSETS_FALLBACK_URL")) return;
      return code.replace(/\b\w+\.push\(new URL\(\w+,\s*\w+\.ASSETS_FALLBACK_URL\)\)/g, "void 0");
    },
    writeBundle({ dir }) {
      if (dir) cpSync("node_modules/@excalidraw/excalidraw/dist/prod/fonts",
        resolve(dir, "board/fonts"), { recursive: true });
    },
  }],
  server: {
    proxy: { "/api": { target: backend, ws: true }, "/p/": backend, "/dl": backend, "/mcp": backend, "/healthz": backend },
  },
});
