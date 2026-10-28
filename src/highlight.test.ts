import { describe, it, expect } from "vitest";
import { highlight, toggleHighlight, isHighlight } from "./highlight";

describe("highlight", () => {
  it("colours severity keywords", () => {
    expect(highlight("link down")).toContain("\x1b[1;31mdown\x1b[39m");
    expect(highlight("state up")).toContain("\x1b[32mup\x1b[39m");
    expect(highlight("WARNING: retry")).toContain("\x1b[33mWARNING\x1b[39m");
  });

  it("matches a Cisco mnemonic after whitespace (the \\b-before-% bug fix)", () => {
    expect(highlight("%LINK-3-UPDOWN: Interface")).toContain(
      "\x1b[1;31m%LINK-3-UPDOWN\x1b[39m"
    );
  });

  it("leaves plain text untouched", () => {
    expect(highlight("nothing to see here")).toBe("nothing to see here");
  });
});

describe("highlight toggle", () => {
  it("flips the enabled flag", () => {
    const before = isHighlight();
    expect(toggleHighlight()).toBe(!before);
    expect(isHighlight()).toBe(!before);
    toggleHighlight(); // restore
    expect(isHighlight()).toBe(before);
  });
});
