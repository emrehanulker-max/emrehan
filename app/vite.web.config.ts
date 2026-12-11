import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function renameEntryHtmlPlugin(): Plugin {
  return {
    name: "kartpilot-rename-web-entry-html",
    enforce: "post",
    generateBundle(_options, bundle) {
      const htmlAsset = bundle["index.web.html"];
      if (htmlAsset) {
        htmlAsset.fileName = "index.html";
        delete bundle["index.web.html"];
        bundle["index.html"] = htmlAsset;
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), renameEntryHtmlPlugin()],
  define: {
    __DEV__: JSON.stringify(false),
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.EXPO_OS": JSON.stringify("web"),
  },
  resolve: {
    alias: {
      "react-native": "react-native-web",
    },
    extensions: [
      ".web.tsx",
      ".web.ts",
      ".web.jsx",
      ".web.js",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".mjs",
      ".json",
    ],
  },
  build: {
    outDir: "dist-web",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, "index.web.html"),
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
