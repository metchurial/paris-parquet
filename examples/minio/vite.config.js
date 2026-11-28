import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sign = { "/sign": `http://127.0.0.1:${process.env.PORT || 8795}` };

export default defineConfig({
  plugins: [react()],
  // let Vite follow paris-parquet's Worker as the package ships it
  optimizeDeps: { exclude: ["paris-parquet"] },
  server: { proxy: sign },
  preview: { proxy: sign },
});
