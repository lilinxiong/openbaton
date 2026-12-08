import { defineConfig } from "vite";

export default defineConfig({
  root: "ui",
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    assetsDir: "assets",
  },
});
