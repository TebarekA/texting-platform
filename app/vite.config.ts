import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/web",
  plugins: [react()],
  build: { outDir: "../../dist/web", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3100",
      "/webhooks": "http://127.0.0.1:3100",
    },
  },
  test: {
    root: ".",
    include: ["test/**/*.test.ts"],
    // A describe's set-up sends real (simulated) texts through a fresh in-memory Postgres; slow machines and CI runners need room.
    hookTimeout: 180000,
    testTimeout: 60000,
    fileParallelism: false,
  },
});
