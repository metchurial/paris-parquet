// paris-parquet left out of pre-bundling, so Vite follows its Worker and its SQL front end as the package names them.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: { exclude: ["paris-parquet"] },
  worker: { format: "es" },
  server: { port: 5174, strictPort: true },
  preview: { port: 4174, strictPort: true },
});
