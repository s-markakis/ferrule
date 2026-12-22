import { describe, it, expect } from "vitest";
import html from "../index.html?raw";
import css from "./styles.css?raw";

// The markup and the code meet only through ids; a typo there is a dead button
// at runtime, which neither tsc nor the unit tests would notice.
const sources = import.meta.glob<string>(["./*.ts", "!./*.test.ts"], { query: "?raw", import: "default", eager: true });
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

describe("index.html", () => {
  it("has no duplicate ids", () => {
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it("contains every element the code looks up", () => {
    const wanted = new Set<string>();
    for (const text of Object.values(sources)) {
      for (const m of text.matchAll(/(?:getElementById|\$|clickBtn|\bel)(?:<\w+>)?\("(\w+)"\)/g)) wanted.add(m[1]);
    }
    expect(wanted.size).toBeGreaterThan(50);
    expect([...wanted].filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("only uses icons the sprite defines", () => {
    const text = html + Object.values(sources).join("\n");
    const used = [...text.matchAll(/href="#(i-[\w-]+)"|\bicon\("([\w-]+)"/g)].map((m) => m[1] ?? "i-" + m[2]);
    expect(used.length).toBeGreaterThan(5);
    expect([...new Set(used)].filter((i) => !ids.includes(i))).toEqual([]);
  });

  it("names every button for screen readers and tooltips", () => {
    const bare = [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)]
      .filter((m) => !/(title|aria-label)=/.test(m[1]) && !m[2].replace(/<[^>]+>/g, "").trim())
      .map((m) => m[0]);
    expect(bare).toEqual([]);
  });
});

describe("styles.css", () => {
  it("sets fonts only through the two shared faces", () => {
    const decls = [...css.matchAll(/(?:^|[\s;{])(font(?:-family)?):\s*([^;]+);/g)].map((m) => m[2].trim());
    expect(decls.length).toBeGreaterThan(1);
    expect(decls.filter((d) => d !== "inherit" && !/var\(--(ui|mono)\)/.test(d))).toEqual([]);
  });
});

describe("terminal colours", () => {
  // xterm parses these itself and silently falls back on anything but plain hex:
  // a color-mix() here once made selected text and search hits invisible.
  it("are plain hex in both themes", () => {
    for (const name of ["bg", "fg", "sel"]) {
      const values = [...css.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, "g"))].map((m) => m[1]);
      expect(values.length).toBeGreaterThanOrEqual(2);
      for (const v of values) expect(v, `--${name}`).toMatch(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    }
  });
});
