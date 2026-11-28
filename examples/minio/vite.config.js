// The page at 5175 (dev) or 4175 (preview); /api goes to the app's server (server.mjs). paris-parquet left out of
// pre-bundling, so Vite follows its Worker and its SQL front end.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = { "/api": `http://127.0.0.1:${process.env.PORT || 8795}` };
export default defineConfig({
  plugins: [react()],
  optimizeDeps: { exclude: ["paris-parquet"] },
  worker: { format: "es" },
  server: { port: 5175, strictPort: true, proxy: api },
  preview: { port: 4175, strictPort: true, proxy: api },
});
