import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // let Vite follow paris-parquet's Worker as the package ships it
  optimizeDeps: { exclude: ["paris-parquet"] },
});
