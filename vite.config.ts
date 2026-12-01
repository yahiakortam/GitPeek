import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    port: 5179,
    strictPort: true,
    proxy: { "/api": { target: "http://127.0.0.1:5178", changeOrigin: false } },
  },
});
