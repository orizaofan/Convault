import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev server proxies API calls to the backend (default http://127.0.0.1:8000).
const backend = process.env.CONVAULT_BACKEND ?? "http://127.0.0.1:8000";

export default defineConfig({
  // "/" in production; "/design-preview/" for the temporary preview copy served behind it.
  base: process.env.CONVAULT_BASE ?? "/",
  plugins: [react()],
  server: {
    proxy: { "/api": backend, "/dl": backend, "/mcp": backend, "/healthz": backend },
  },
});
