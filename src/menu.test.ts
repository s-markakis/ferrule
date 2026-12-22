import { describe, it, expect } from "vitest";
import { place, step } from "./menu";

const on = { label: "a", run: () => {} };
const off = { label: "b", run: () => {}, disabled: true };

describe("place — keep a menu inside the window", () => {
  const win = { w: 480, h: 320 };
  it("opens under its button when there is room", () => {
    expect(place({ x: 20, y: 40 }, { w: 200, h: 100 }, win)).toEqual({ x: 20, y: 40 });
  });
  it("shifts left / up at the right and bottom edges", () => {
    expect(place({ x: 470, y: 310 }, { w: 200, h: 100 }, win)).toEqual({ x: 272, y: 212 });
  });
  it("pins to the top-left when the menu is bigger than the window", () => {
    expect(place({ x: 100, y: 100 }, { w: 900, h: 900 }, win)).toEqual({ x: 8, y: 8 });
  });
});

describe("step — arrow keys", () => {
  it("skips separators and disabled entries, and wraps", () => {
    const items = [on, "-" as const, off, on];
    expect(step(items, 0, 1)).toBe(3);
    expect(step(items, 3, 1)).toBe(0);
    expect(step(items, 0, -1)).toBe(3);
  });
  it("starts at the first / last usable entry", () => {
    expect(step([off, on, on], -1, 1)).toBe(1);
    expect(step([on, on, off], -1, -1)).toBe(1);
  });
  it("returns -1 when nothing can be chosen", () => {
    expect(step([off, "-"], -1, 1)).toBe(-1);
    expect(step([], -1, 1)).toBe(-1);
  });
});
