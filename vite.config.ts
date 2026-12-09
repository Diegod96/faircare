import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "src/web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../../dist/web", emptyOutDir: true },
  // MapLibre v6 spawns its worker with { type: "module" }, so emit the worker bundle as ESM.
  worker: { format: "es" },
  server: { proxy: { "/api/": `http://localhost:${process.env.PORT ?? 8787}` } },
});
