import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { review, age, diffRows } from "./backup";
import type { Attempt } from "./backup";

const ok = (id: string, sha: string, stored = true): Attempt => ({ id, at: "2026-12-20T03:00:00Z", ok: true, sha, stored, error: "" });
const bad = (id: string, error: string): Attempt => ({ id, at: "2026-12-21T03:00:00Z", ok: false, sha: "", stored: false, error });

describe("backup review", () => {
  it("has nothing to say before the first backup", () => {
    expect(review([], undefined)).toEqual({ state: "never", latest: null, change: null, error: "" });
  });

  it("does not call the first config it sees drift", () => {
    const r = review([ok("1", "a")], undefined);
    expect(r.state).toBe("ok");
    expect(r.change).toBeNull();
  });

  it("flags a config that differs from the reviewed one, and compares with that one", () => {
    const r = review([ok("1", "a"), ok("2", "b"), ok("3", "c")], "a");
    expect(r.state).toBe("changed");
    expect(r.change).toEqual({ from: "1", to: "3" });
  });

  it("is quiet once reviewed, but the last change can still be shown", () => {
    const r = review([ok("1", "a"), ok("2", "b"), ok("3", "b")], "b");
    expect(r.state).toBe("ok");
    expect(r.change).toEqual({ from: "1", to: "3" });
  });

  it("sees a change that was put back as no drift", () => {
    expect(review([ok("1", "a"), ok("2", "b"), ok("3", "a")], "a").state).toBe("ok");
  });

  it("falls back to the previous config when the reviewed one was pruned", () => {
    const r = review([ok("1", "a", false), ok("2", "b"), ok("3", "c")], "a");
    expect(r).toMatchObject({ state: "changed", change: { from: "2", to: "3" } });
  });

  it("still says changed when there is nothing left to compare with", () => {
    expect(review([ok("1", "a", false), ok("2", "b")], "a")).toMatchObject({ state: "changed", change: null });
  });

  it("puts a failure first, without hiding drift from before it", () => {
    const r = review([ok("1", "a"), ok("2", "b"), bad("3", "timed out")], "a");
    expect(r).toMatchObject({ state: "failed", error: "timed out", change: { from: "1", to: "2" } });
  });
});

describe("age", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  it("reads naturally", () => {
    expect(age("2026-12-22T11:59:40Z", now)).toBe("just now");
    expect(age("2026-12-22T11:15:00Z", now)).toBe("45 min ago");
    expect(age("2026-12-22T03:00:00Z", now)).toBe("9 h ago");
    expect(age("2026-12-19T12:00:00Z", now)).toBe("3 days ago");
    expect(age("2026-12-21T11:00:00Z", now)).toBe("1 day ago");
  });
  it("copes with a clock ahead of ours and with nonsense", () => {
    expect(age("2026-12-22T12:05:00Z", now)).toBe("just now");
    expect(age("soon", now)).toBe("unknown");
  });
});

describe("rbo diff", () => {
  const diff = [
    "--- gw/1", "+++ gw/2", "@@ -1,3 +1,3 @@",
    "-# 2026-12-20 03:00:00 by RouterOS 7.16", "+# 2026-12-21 03:00:00 by RouterOS 7.16",
    " /ip address", "-add address=10.0.0.1/24", "+add address=10.0.0.2/24", "--- not a header", "@@ -40 +40 @@", "+/ip dns",
  ].join("\n");
  it("keeps real changes, drops file headers and timestamps", () => {
    expect(diffRows(diff)).toEqual([
      { tag: " ", text: "/ip address" },
      { tag: "-", text: "add address=10.0.0.1/24" },
      { tag: "+", text: "add address=10.0.0.2/24" },
      { tag: "-", text: "-- not a header" },
      { tag: "@", text: "⋯" },
      { tag: "+", text: "/ip dns" },
    ]);
  });
  it("is empty when nothing changed", () => {
    expect(diffRows("No differences between 1 and 2.\n")).toEqual([]);
    expect(diffRows("--- a\n+++ b\n@@ -1 +1 @@\n-# 2026-12-20 03:00:00 by RouterOS 7.16\n+# 2026-12-21 03:00:00 by RouterOS 7.16")).toEqual([]);
  });
});
