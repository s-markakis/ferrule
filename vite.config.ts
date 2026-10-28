import { defineConfig } from "vite";

// Vite is the dev server Tauri points its webview at (devUrl) and the bundler
// that produces ../dist for release.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    // Tauri targets a modern WKWebView; no legacy transpilation needed.
    target: "esnext",
  },
});
