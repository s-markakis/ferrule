import { describe, it, expect } from "vitest";
import { parseMacroBody } from "./macros";

describe("parseMacroBody", () => {
  it("parses plain steps, one per line", () => {
    const steps = parseMacroBody("enable\nconf t\n");
    expect(steps).toEqual([{ send: "enable" }, { send: "conf t" }]);
  });

  it("splits a step and its expect on @@", () => {
    const steps = parseMacroBody("enable  @@ assword:\nshow run @@ #");
    expect(steps).toEqual([
      { send: "enable", expect: "assword:" },
      { send: "show run", expect: "#" },
    ]);
  });

  it("skips blank lines and keeps a bare @@ as no-expect", () => {
    const steps = parseMacroBody("\n  \nterm len 0\nwr @@\n");
    expect(steps).toEqual([{ send: "term len 0" }, { send: "wr" }]);
  });

  it("preserves regex metacharacters in the expect", () => {
    const steps = parseMacroBody("ping 1.1.1.1 @@ !{5}|Success");
    expect(steps[0].expect).toBe("!{5}|Success");
  });
});
