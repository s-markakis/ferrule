import { defineConfig, configDefaults } from "vitest/config";

// The pure modules under test (types/detect/highlight) touch no DOM, Tauri or
// xterm, so a plain node environment is enough. Exclude macOS AppleDouble
// sidecars (`._*`) that appear on the exFAT volume, or esbuild chokes on them.
export default defineConfig({
  test: {
    environment: "node",
    css: true, // markup.test.ts reads styles.css; the default is an empty stub
    include: ["src/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "**/._*"],
  },
});
