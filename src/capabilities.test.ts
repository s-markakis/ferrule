import { describe, it, expect } from "vitest";
import caps from "../src-tauri/capabilities/default.json";

// core:default only grants window getters; every window setter the frontend calls
// needs its own core:window:allow-<kebab> grant, or Tauri rejects the call at runtime
// (silently, from the user's view — setTitle went unnoticed this way).
const sources = import.meta.glob<string>(["./*.ts", "!./*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

function windowSetters(): string[] {
  const used = new Set<string>();
  for (const text of Object.values(sources)) {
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
