import { describe, it, expect } from "vitest";

const sources = import.meta.glob("./*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("blob keys", () => {
  it("are all ones the backend accepts (valid_blob_key in main.rs)", () => {
    const keys = Object.entries(sources)
      .filter(([f]) => !f.endsWith(".test.ts"))
      .flatMap(([, s]) => [...s.matchAll(/"blob_(?:load|save)",\s*\{\s*key:\s*"([^"]*)"/g)].map((m) => m[1]));
    expect(keys.length).toBeGreaterThan(3);
    expect(keys.filter((k) => !/^[a-z_]+$/.test(k))).toEqual([]);
  });
});
