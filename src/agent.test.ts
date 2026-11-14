import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { nextMode, agentMode } from "./agent";

describe("agent access", () => {
  it("starts off", () => {
    expect(agentMode()).toBe("off");
  });

  it("cycles off → read-only → read+send → off, never skipping read-only", () => {
    expect(nextMode("off")).toBe("read");
    expect(nextMode("read")).toBe("send");
    expect(nextMode("send")).toBe("off");
  });
});
