import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function inlineEntryCss() {
  return {
    name: "inline-entry-css",
    enforce: "post",
    transformIndexHtml(html, ctx) {
      if (!ctx?.bundle) return html;
      return html.replace(
        /<link rel="stylesheet" crossorigin href="\/(assets\/index-[^"]+\.css)">/g,
        (match, assetKey) => {
          const chunk = ctx.bundle[assetKey];
          if (
            !chunk ||
            chunk.type !== "asset" ||
            typeof chunk.source !== "string"
          ) {
            return match;
          }
          return `<style>${chunk.source}</style>`;
        },
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), inlineEntryCss()],
  build: {
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/")
          ) {
            return "vendor-react";
          }
          if (
            id.includes("node_modules/react-router") ||
            id.includes("node_modules/@remix-run/router")
          ) {
            return "vendor-router";
          }
        },
      },
    },
  },
  preview: {
    proxy: {
      "/api": { target: "http://localhost:3001", changeOrigin: false },
      "/rest/v1": { target: "http://localhost:3001", changeOrigin: false },
    },
  },
  server: {
    proxy: {
      "/api": { target: "http://localhost:3001", changeOrigin: false },
      "/rest/v1": { target: "http://localhost:3001", changeOrigin: false },
    },
  },
});
