import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { triggerNotice } from "./triggers";

describe("triggerNotice", () => {
  it("alert: names the pattern and the tab", () => {
    expect(triggerNotice({ pattern: "LINK.*UP", action: "alert" }, "core-sw1", false)).toBe(
      "⚠ trigger /LINK.*UP/ @ core-sw1"
    );
  });

  it("stopcast that actually stopped a broadcast says so", () => {
    expect(triggerNotice({ pattern: "% Invalid", action: "stopcast" }, "r1", true)).toBe(
      "⚠ trigger /% Invalid/ @ r1 — broadcast stopped"
    );
  });

  // Regression: it claimed "broadcast stopped" even with no broadcast running.
  it("stopcast with no broadcast running doesn't claim to have stopped one", () => {
    expect(triggerNotice({ pattern: "% Invalid", action: "stopcast" }, "r1", false)).toBe(
      "⚠ trigger /% Invalid/ @ r1"
    );
  });
});
