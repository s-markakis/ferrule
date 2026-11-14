import { describe, it, expect } from "vitest";
import { groupSessions, sessionsUnder, mergeImported } from "./tree";
import type { SavedSession } from "./types";

const ssh = (name: string, folder?: string, host = name): SavedSession => ({ name, folder, kind: "ssh", host });

describe("groupSessions", () => {
  const saved = [ssh("loose"), ssh("core", "villa/core"), ssh("ap1", "villa/aps"), ssh("fw", "hotel")];

  it("orders ungrouped first and draws parent folders that hold only subfolders", () => {
    const g = groupSessions(saved);
    expect(g.map((x) => [x.folder, x.depth, x.items.length])).toEqual([
      ["", 0, 1],
      ["hotel", 0, 1],
      ["villa", 0, 0],
      ["villa/aps", 1, 1],
      ["villa/core", 1, 1],
    ]);
    expect(g[3].label).toBe("aps");
  });

  it("filters by name, host or folder and keeps the path to a match", () => {
    expect(groupSessions(saved, "AP1").map((x) => x.folder)).toEqual(["villa", "villa/aps"]);
    expect(groupSessions(saved, "hotel").flatMap((x) => x.items.map((i) => i.name))).toEqual(["fw"]);
    expect(groupSessions(saved, "zzz")).toEqual([]);
  });

  it("normalises sloppy folder paths", () => {
    expect(groupSessions([ssh("x", " villa / core /")]).map((g) => g.folder)).toEqual(["villa", "villa/core"]);
  });
});

describe("sessionsUnder", () => {
  it("includes subfolders but not lookalike siblings", () => {
    const saved = [ssh("a", "villa"), ssh("b", "villa/core"), ssh("c", "villa2"), ssh("d")];
    expect(sessionsUnder(saved, "villa").map((s) => s.name)).toEqual(["a", "b"]);
  });
});

describe("mergeImported", () => {
  it("adds only what is not already there", () => {
    const saved = [ssh("core", "ssh_config")];
    const n = mergeImported(saved, [ssh("core", "ssh_config"), ssh("edge", "ssh_config")]);
    expect(n).toBe(1);
    expect(saved.map((s) => s.name)).toEqual(["core", "edge"]);
  });
});
