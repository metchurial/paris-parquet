// The example's build. paris-parquet starts its engine in a Worker (new URL("./worker/engine.worker.js",
// import.meta.url)) and fetches its SQL front end the same way, which Vite follows when the package is not
// pre-bundled; the sample data (the repository's data/) is served at /data.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: { exclude: ["paris-parquet"] },
  worker: { format: "es" },
  publicDir: "../../data",
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
