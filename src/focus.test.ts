import { describe, it, expect } from "vitest";
import { needsRefocus, latest } from "./focus";

describe("needsRefocus", () => {
  it("refocuses when nothing has focus and no modal is open", () => {
    expect(needsRefocus(0, null)).toBe(true);
    expect(needsRefocus(0, { isBody: true, visible: true })).toBe(true);
  });

  // Regression: closing the palette left focus on its hidden input, so typing
  // went nowhere until the terminal was clicked.
  it("refocuses when focus is stranded on a hidden element", () => {
    expect(needsRefocus(0, { isBody: false, visible: false })).toBe(true);
  });

  it("leaves focus alone while a modal is still open", () => {
    expect(needsRefocus(1, null)).toBe(false);
    expect(needsRefocus(2, { isBody: false, visible: false })).toBe(false);
  });

  it("leaves focus alone on a visible control (e.g. Connect SSH… focused the bar)", () => {
    expect(needsRefocus(0, { isBody: false, visible: true })).toBe(false);
  });
});

describe("latest", () => {
  it("only the most recent request is current", () => {
    const l = latest();
    const a = l.begin();
    const b = l.begin();
    expect(l.isCurrent(a)).toBe(false);
    expect(l.isCurrent(b)).toBe(true);
  });

  it("invalidate() drops an in-flight request (panel closed)", () => {
    const l = latest();
    const a = l.begin();
    l.invalidate();
    expect(l.isCurrent(a)).toBe(false);
  });

  it("separate trackers don't interfere", () => {
    const x = latest();
    const y = latest();
    const a = x.begin();
    y.begin();
    expect(x.isCurrent(a)).toBe(true);
  });
});
