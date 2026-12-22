import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// core:default only grants window getters; every window setter the frontend calls
// needs its own core:window:allow-<kebab> grant, or Tauri rejects the call at runtime
// (silently, from the user's view — setTitle went unnoticed this way).
const src = join(__dirname);
const caps = JSON.parse(
  readFileSync(join(__dirname, "../src-tauri/capabilities/default.json"), "utf8"),
) as { permissions: string[] };

function windowSetters(): string[] {
  const used = new Set<string>();
  for (const f of readdirSync(src)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
    const text = readFileSync(join(src, f), "utf8");
    for (const m of text.matchAll(/getCurrentWindow\(\)\s*\.\s*(set[A-Z]\w*)\(/g)) used.add(m[1]);
  }
  return [...used];
}

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

describe("tauri capabilities", () => {
  it("finds the window setters the frontend uses", () => {
    expect(windowSetters()).toContain("setTitle");
  });

  it("grants every window setter the frontend calls", () => {
    const missing = windowSetters()
      .map((m) => `core:window:allow-${kebab(m)}`)
      .filter((p) => !caps.permissions.includes(p));
    expect(missing).toEqual([]);
  });
});
