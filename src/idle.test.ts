import { describe, it, expect } from "vitest";
import { lockReason, IDLE_LOCK_MS, TICK_MS } from "./idle";

describe("lockReason", () => {
  const t0 = 1_000_000;
  it("stays unlocked while the operator is active", () => {
    expect(lockReason({ now: t0 + TICK_MS, lastActivity: t0, lastTick: t0 })).toBeNull();
    expect(lockReason({ now: t0 + IDLE_LOCK_MS - 1, lastActivity: t0, lastTick: t0 + IDLE_LOCK_MS - TICK_MS })).toBeNull();
  });
  it("locks after the idle limit", () => {
    expect(lockReason({ now: t0 + IDLE_LOCK_MS, lastActivity: t0, lastTick: t0 + IDLE_LOCK_MS - TICK_MS })).toBe("idle");
  });
  it("locks after a sleep, even if activity was recent before it", () => {
    expect(lockReason({ now: t0 + 10 * 60_000, lastActivity: t0, lastTick: t0 })).toBe("sleep");
  });
});
