import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

const repository = process.env.GITHUB_REPOSITORY ?? "";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve("electron/main.ts"),
      },
    },
    define: {
      __UPDATE_REPOSITORY__: JSON.stringify(repository),
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: resolve("electron/preload.ts"),
      },
    },
  },
  renderer: {
    root: resolve("."),
    resolve: {
      alias: {
        "@renderer": resolve("src"),
      },
    },
    build: {
      rollupOptions: {
        input: resolve("index.html"),
      },
    },
    plugins: [react()],
  },
});
