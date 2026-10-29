import { describe, it, expect } from "vitest";
import { diffLines, diffStats } from "./diff";

describe("diffLines", () => {
  it("marks identical input as all context", () => {
    const d = diffLines(["a", "b"], ["a", "b"]);
    expect(d.every((l) => l.tag === " ")).toBe(true);
  });

  it("detects an added and a removed line, order preserved", () => {
    const d = diffLines(["a", "b", "c"], ["a", "x", "c"]);
    expect(d).toEqual([
      { tag: " ", text: "a" },
      { tag: "-", text: "b" },
      { tag: "+", text: "x" },
      { tag: " ", text: "c" },
    ]);
  });

  it("handles pure insertion at the end", () => {
    const d = diffLines(["a"], ["a", "b"]);
    expect(d).toEqual([
      { tag: " ", text: "a" },
      { tag: "+", text: "b" },
    ]);
  });

  it("counts added/removed in diffStats", () => {
    const s = diffStats("ip route 1\nhostname r1\n", "ip route 1\nhostname r2\nlogging on\n");
    expect(s.added).toBe(2); // hostname r2, logging on
    expect(s.removed).toBe(1); // hostname r1
  });
});
