import { describe, it, expect } from "vitest";
import { afterClose } from "./panes";

describe("afterClose", () => {
  it("closing a background tab leaves active and secondary alone", () => {
    expect(afterClose({ ids: ["a", "b", "c"], active: "a", secondary: "b", closed: "c" })).toEqual({
      active: "a",
      secondary: "b",
    });
  });

  it("closing the active tab activates the last remaining tab", () => {
    expect(afterClose({ ids: ["a", "b", "c"], active: "c", secondary: null, closed: "c" })).toEqual({
      active: "b",
      secondary: null,
    });
  });

  it("closing the secondary pane drops the split partner", () => {
    expect(afterClose({ ids: ["a", "b"], active: "a", secondary: "b", closed: "b" })).toEqual({
      active: "a",
      secondary: null,
    });
  });

  // Regression: the last remaining tab was the secondary, so activating it
  // swapped secondary := active and both panes showed the same tab.
  it("never leaves the same tab in both panes", () => {
    const r = afterClose({ ids: ["a", "b", "c"], active: "c", secondary: "b", closed: "c" });
    expect(r.secondary).not.toBe(r.active);
    expect(r).toEqual({ active: "a", secondary: "b" });
  });

  it("when only the secondary is left it becomes active and the split ends", () => {
    expect(afterClose({ ids: ["a", "b"], active: "a", secondary: "b", closed: "a" })).toEqual({
      active: "b",
      secondary: null,
    });
  });

  it("keeps the split when another tab can take the vacated pane", () => {
    const r = afterClose({ ids: ["a", "b", "c"], active: "c", secondary: "a", closed: "c" });
    expect(r).toEqual({ active: "b", secondary: "a" });
  });

  it("closing the only tab leaves nothing active", () => {
    expect(afterClose({ ids: ["a"], active: "a", secondary: null, closed: "a" })).toEqual({
      active: null,
      secondary: null,
    });
  });

  it("ignores an id that is not open", () => {
    expect(afterClose({ ids: ["a", "b"], active: "a", secondary: "b", closed: "zzz" })).toEqual({
      active: "a",
      secondary: "b",
    });
  });
});
