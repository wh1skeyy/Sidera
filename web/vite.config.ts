import { defineConfig } from "vite";

// The site is deployed as a plain static bundle; relative base keeps it portable
// (GitHub Pages project sites, S3 prefixes, a local file server, ...).
export default defineConfig({
  base: "./",
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
});
